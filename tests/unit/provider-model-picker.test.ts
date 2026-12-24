import assert from "node:assert/strict"
import { test } from "node:test"

interface ModelChoice {
  id: string
  name?: string
}

interface ProviderUtil {
  validateModelId: (raw: unknown, models: string[]) => { id: string } | { error: string }
  normalizeChoices: (raw: unknown) => ModelChoice[]
  mergeChoices: (primary: ModelChoice[], secondary: ModelChoice[], draftModels: string[]) => ModelChoice[]
  pickDefault: (models: string[], desired: string) => string
}

const { validateModelId, normalizeChoices, mergeChoices, pickDefault } = (await import(
  new URL("../../src/web/public/provider-util.js", import.meta.url).href
)) as ProviderUtil

test("validateModelId rejects empty, whitespace, null and oversized ids", () => {
  assert.deepEqual(validateModelId("", []), { error: "请输入模型 ID" })
  assert.deepEqual(validateModelId("   ", []), { error: "请输入模型 ID" })
  assert.deepEqual(validateModelId(null, []), { error: "请输入模型 ID" })
  assert.deepEqual(validateModelId("a".repeat(201), []), { error: "模型 ID 不能超过 200 个字符" })
  assert.deepEqual(validateModelId("模".repeat(201), []), { error: "模型 ID 不能超过 200 个字符" })
})

test("validateModelId accepts boundary length, slash ids and Chinese ids", () => {
  const max = "a".repeat(200)
  const maxChinese = "模".repeat(200)
  assert.deepEqual(validateModelId(max, []), { id: max })
  assert.deepEqual(validateModelId(maxChinese, []), { id: maxChinese })
  assert.deepEqual(validateModelId("vendor/model", []), { id: "vendor/model" })
  assert.deepEqual(validateModelId("  供应商/模型  ", []), { id: "供应商/模型" })
  assert.deepEqual(validateModelId("model_1-a", []), { id: "model_1-a" })
})

test("validateModelId rejects spaces, line breaks, tabs and duplicates", () => {
  for (const raw of ["bad id", "bad\nid", "bad\rid", "bad\tid"]) {
    assert.deepEqual(validateModelId(raw, []), { error: "模型 ID 不能包含空白或换行" })
  }
  assert.deepEqual(validateModelId("vendor/model", ["vendor/model"]), { error: "模型 vendor/model 已在列表中" })
  assert.deepEqual(validateModelId(" vendor/model ", ["vendor/model"]), { error: "模型 vendor/model 已在列表中" })
})

test("normalizeChoices reads strings and objects with trimmed identifiers", () => {
  assert.deepEqual(normalizeChoices([" alpha ", { id: " beta ", name: " Beta Model " }]), [
    { id: "alpha" },
    { id: "beta", name: "Beta Model" },
  ])
  assert.deepEqual(normalizeChoices([{ id: "same", name: "same" }]), [{ id: "same" }])
  assert.deepEqual(normalizeChoices([{ id: "only", name: "   " }]), [{ id: "only" }])
})

test("normalizeChoices drops empty and duplicate choices and tolerates invalid input", () => {
  assert.deepEqual(normalizeChoices([]), [])
  assert.deepEqual(normalizeChoices(null), [])
  assert.deepEqual(normalizeChoices([{ id: "   " }, { name: "no-id" }, 7, null]), [])
  assert.deepEqual(normalizeChoices(["dup", { id: "dup", name: "Later" }, { id: "next", name: "Next" }]), [
    { id: "dup" },
    { id: "next", name: "Next" },
  ])
  const choice = normalizeChoices([{ id: "same", name: "same" }])[0]
  assert.equal(Object.hasOwn(choice, "name"), false)
})

test("mergeChoices keeps order and deduplicates fetched, existing and draft models", () => {
  const merged = mergeChoices(
    [{ id: "a", name: "Alpha" }, { id: "b" }],
    [{ id: "b", name: "Beta" }, { id: "c", name: "Gamma" }],
    ["b", "d"],
  )
  assert.deepEqual(merged, [
    { id: "a", name: "Alpha" },
    { id: "b" },
    { id: "c", name: "Gamma" },
    { id: "d" },
  ])
})

test("mergeChoices keeps custom draft models and omits names equal to ids", () => {
  const merged = mergeChoices(
    [{ id: "fetched/one", name: "Fetched One" }],
    [{ id: "keep/one", name: "keep/one" }],
    ["custom/model", " fetched/one ", "keep/one", "  "],
  )
  assert.deepEqual(merged, [
    { id: "fetched/one", name: "Fetched One" },
    { id: "keep/one" },
    { id: "custom/model" },
  ])
})

test("pickDefault prefers a desired model that exists and falls back to the first", () => {
  assert.equal(pickDefault(["a", "b"], "b"), "b")
  assert.equal(pickDefault(["a", "b"], "missing"), "a")
  assert.equal(pickDefault(["a", "b"], ""), "a")
})

test("pickDefault returns an empty string for an empty model list", () => {
  assert.equal(pickDefault([], "a"), "")
  assert.equal(pickDefault([], ""), "")
})
