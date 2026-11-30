import assert from "node:assert/strict"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  EMBEDDING_KEY_ENV,
  EMBEDDING_MODEL_ENV,
  EMBEDDING_URL_ENV,
  blobToFloat32,
  cosineSimilarity,
  createHttpEmbedder,
  detectEmbeddingBackend,
  embedSafely,
  embeddingConfig,
  embeddingEndpoint,
  float32ToBlob,
  indexMemoryEmbeddings,
  loadEmbeddings,
  parseEmbeddingResponse,
  rrfScore,
  saveEmbedding,
  type Embedder,
} from "../../src/memory/embeddings.ts"
import { addMemory, searchMemoriesScored } from "../../src/memory/memories.ts"
import { SETTING_KEYS } from "../../src/settings/registry.ts"

const NOW = new Date("2026-11-20T09:00:00.000Z")

function env(values: Record<string, string>): NodeJS.ProcessEnv {
  return { ...values } as NodeJS.ProcessEnv
}

test("cosine similarity is a real angle, and a zero vector never divides by zero", () => {
  assert.ok(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-12)
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0)
  assert.ok(Math.abs(cosineSimilarity([1, 2], [2, 4]) - 1) < 1e-12)
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0)
  assert.equal(cosineSimilarity([], [1]), 0)
})

test("a float32 vector round-trips through a blob at float32 precision", () => {
  const vector = [0.5, -1.25, 3.75]
  const blob = float32ToBlob(vector)
  assert.equal(blob.length, vector.length * 4)
  const back = blobToFloat32(blob)
  assert.equal(back.length, 3)
  for (let index = 0; index < vector.length; index += 1) {
    assert.ok(Math.abs((back[index] ?? 0) - (vector[index] ?? 0)) < 1e-6)
  }
  assert.deepEqual(blobToFloat32(new Uint8Array(new Uint8Array(blob).buffer)), back, "a copied buffer decodes the same")
})

test("reciprocal rank fusion is 1/(60+rank) for each leg", () => {
  assert.equal(rrfScore(1, 1), 2 / 61)
  assert.ok(Math.abs(rrfScore(1, 10) - (1 / 61 + 1 / 70)) < 1e-12)
  assert.ok(rrfScore(1, 10) > rrfScore(5, 10), "the better lexical rank must help")
  assert.ok(rrfScore(1, 1) > rrfScore(1, 2))
})

test("the embedding configuration comes from the environment only, never from settings", () => {
  assert.equal(embeddingConfig(env({})), undefined, "unconfigured is the normal case")
  assert.equal(SETTING_KEYS.some((key) => /embedding/i.test(key)), false, "no embedding key is added to the settings registry")
  assert.equal(EMBEDDING_URL_ENV, "CTRL_EMBEDDING_URL")
  assert.equal(EMBEDDING_MODEL_ENV, "CTRL_EMBEDDING_MODEL")
  assert.equal(EMBEDDING_KEY_ENV, "CTRL_EMBEDDING_API_KEY")

  const openai = embeddingConfig(env({ CTRL_EMBEDDING_URL: "https://api.example.com/v1", CTRL_EMBEDDING_API_KEY: "sk-test" }))
  assert.equal(openai?.backend, "openai")
  assert.equal(openai?.model, "text-embedding-3-small")
  assert.equal(embeddingEndpoint(openai!), "https://api.example.com/v1/embeddings")
  assert.equal(openai?.apiKey, "sk-test")

  const ollama = embeddingConfig(env({ CTRL_EMBEDDING_URL: "http://127.0.0.1:11434" }))
  assert.equal(ollama?.backend, "ollama")
  assert.equal(ollama?.model, "nomic-embed-text")
  assert.equal(embeddingEndpoint(ollama!), "http://127.0.0.1:11434/api/embed")
  assert.equal(ollama?.apiKey, undefined)

  assert.equal(detectEmbeddingBackend("http://box:11434/v1/embeddings"), "ollama")
  assert.equal(detectEmbeddingBackend("https://api.example.com/v1"), "openai")
})

test("an openai-compatible response and an ollama response both parse", () => {
  assert.deepEqual(parseEmbeddingResponse("openai", { data: [{ embedding: [1, 2] }, { embedding: [3, 4] }] }), [
    [1, 2],
    [3, 4],
  ])
  assert.deepEqual(parseEmbeddingResponse("ollama", { embedding: [1, 2] }), [[1, 2]])
  assert.deepEqual(parseEmbeddingResponse("ollama", { embeddings: [[1], [2]] }), [[1], [2]])
  assert.equal(parseEmbeddingResponse("openai", { data: [{ nope: true }] }), undefined)
  assert.equal(parseEmbeddingResponse("openai", {}), undefined)
})

test("the http embedder batches, sends the bearer token and never leaks the key in the body", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init })
    const body = JSON.parse(String(init.body)) as { input: string[] }
    return new Response(JSON.stringify({ data: body.input.map((text) => ({ embedding: [text.length, 1] })) }), {
      status: 200,
    })
  }) as unknown as typeof fetch
  const config = embeddingConfig(env({ CTRL_EMBEDDING_URL: "https://api.example.com/v1", CTRL_EMBEDDING_API_KEY: "sk-secret" }))
  const embedder = createHttpEmbedder(config!, fakeFetch)
  const vectors = await embedder(["ab", "abcd"])
  assert.deepEqual(vectors, [
    [2, 1],
    [4, 1],
  ])
  assert.equal(calls[0]?.url, "https://api.example.com/v1/embeddings")
  const headers = calls[0]?.init.headers as Record<string, string>
  assert.equal(headers.authorization, "Bearer sk-secret")
  assert.equal(String(calls[0]?.init.body).includes("sk-secret"), false, "the key is a header, never a body field")
})

test("a failing embedder degrades to bm25 instead of blocking the search", async () => {
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: "缓存要查实例生命周期", importance: 0.5, now: NOW })
    const boom: Embedder = async () => {
      throw new Error("network down")
    }
    assert.equal(await embedSafely(boom, ["x"]), undefined, "a failed call is swallowed")
    const hits = searchMemoriesScored(db, "缓存", {
      limit: 5,
      now: NOW,
      embedder: () => {
        throw new Error("sync explosion")
      },
    })
    assert.equal(hits.length, 1, "a throwing sync embedder still answers from bm25")
    const plain = searchMemoriesScored(db, "缓存", { limit: 5, now: NOW })
    assert.equal(hits[0]?.score, plain[0]?.score, "fusion is skipped, so the score is untouched")
  } finally {
    db.close()
  }
})

test("rrf fusion moves a row's score with the query vector", () => {
  const db = openMemoryDb(":memory:")
  try {
    const left = addMemory(db, { text: "缓存命中率低甲", importance: 0.5, now: NOW }).memory
    const right = addMemory(db, { text: "缓存命中率低乙", importance: 0.5, now: NOW }).memory
    const plain = searchMemoriesScored(db, "缓存命中率低", { limit: 5, now: NOW })
    assert.equal(plain.length, 2, "both rows cover the query")
    assert.equal(plain[0]?.score, plain[1]?.score, "equal coverage, length and weight, so bm25 alone cannot separate them")
    const base = new Map(plain.map((entry) => [entry.row.id, entry.score]))

    assert.equal(saveEmbedding(db, left.id, "test-model", [1, 0], NOW), true)
    assert.equal(saveEmbedding(db, right.id, "test-model", [0, 1], NOW), true)

    const towardsLeft = new Map(
      searchMemoriesScored(db, "缓存命中率低", { limit: 5, now: NOW, embedder: () => [1, 0] }).map((entry) => [
        entry.row.id,
        entry.score,
      ]),
    )
    const towardsRight = new Map(
      searchMemoriesScored(db, "缓存命中率低", { limit: 5, now: NOW, embedder: () => [0, 1] }).map((entry) => [
        entry.row.id,
        entry.score,
      ]),
    )
    assert.ok((towardsLeft.get(left.id) ?? 0) > (base.get(left.id) ?? 0), "the vector leg adds to the fused score")
    assert.ok((towardsLeft.get(left.id) ?? 0) > (towardsRight.get(left.id) ?? 0), "a query pointing at the row scores it higher")
    assert.ok((towardsRight.get(right.id) ?? 0) > (base.get(right.id) ?? 0))
    assert.ok((towardsRight.get(right.id) ?? 0) > (towardsLeft.get(right.id) ?? 0))
    assert.equal(loadEmbeddings(db, [left.id]).get(left.id)?.length, 2)
    assert.equal(loadEmbeddings(db).size, 2)
  } finally {
    db.close()
  }
})

test("a stored vector can surface a memory bm25 never found", () => {
  const db = openMemoryDb(":memory:")
  try {
    const lexical = addMemory(db, { text: "alpha build cache", importance: 0.5, now: NOW }).memory
    const semantic = addMemory(db, { text: "unrelated words entirely", importance: 0.5, now: NOW }).memory
    saveEmbedding(db, lexical.id, "test-model", [0, 1], NOW)
    saveEmbedding(db, semantic.id, "test-model", [1, 0], NOW)
    const lexicalOnly = searchMemoriesScored(db, "alpha", { limit: 5, now: NOW })
    assert.deepEqual(lexicalOnly.map((entry) => entry.row.id), [lexical.id], "without an embedder only the lexical row is found")
    const hybrid = searchMemoriesScored(db, "alpha", { limit: 5, now: NOW, embedder: () => [1, 0] })
    assert.ok(
      hybrid.some((entry) => entry.row.id === semantic.id),
      `the top-k vector scan adds the row bm25 cannot see: ${JSON.stringify(hybrid.map((entry) => entry.row.id))}`,
    )
  } finally {
    db.close()
  }
})

test("indexing embeddings skips rows that already have one for the model", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const one = addMemory(db, { text: "缓存要查实例生命周期", now: NOW }).memory
    const two = addMemory(db, { text: "部署走 herdr", now: NOW }).memory
    const calls: string[][] = []
    const embedder: Embedder = async (texts) => {
      calls.push(texts)
      return texts.map(() => [1, 0, 0])
    }
    assert.equal(await indexMemoryEmbeddings(db, [{ id: one.id, text: one.text }, { id: two.id, text: two.text }], {
      embedder,
      model: "test-model",
      now: NOW,
    }), 2)
    assert.equal(calls.length, 1)
    assert.equal(await indexMemoryEmbeddings(db, [{ id: one.id, text: one.text }, { id: two.id, text: two.text }], {
      embedder,
      model: "test-model",
      now: NOW,
    }), 0, "the second pass has nothing to do")
    assert.equal(calls.length, 1, "no second network call")
    assert.equal(loadEmbeddings(db, [one.id]).size, 1)
  } finally {
    db.close()
  }
})
