import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession, closeStore } from "../../src/engine/log.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { createAttachmentLlm, expandAttachmentText, readTextPart, saveFile } from "../../src/media/files.ts"
import { createViewImageTool } from "../../src/media/tool.ts"
import { annotateAttachmentMentions, attachmentReferenceName, listMediaMeta, namedContentDisposition, readMediaMeta, sanitizeOriginalName } from "../../src/media/names.ts"
import { receiptImagePath } from "../../src/shared/media-markers.ts"
import { __resetAgentSessionCacheForTests, agentEvents } from "../../src/server/agent-routes.ts"
import { contentDisposition } from "../../src/server/media-routes.ts"
import { saveUploadedFile } from "../../src/server/file-upload.ts"
import { Readable } from "node:stream"
import type { IncomingMessage } from "node:http"
import { rmTreeSync } from "../support/scratch.ts"

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n")
const JS_BODY = "console.log('hivemq')\n"
const PY_BODY = "print('repro')\n"

const homes: string[] = []

after(() => {
  closeStore()
  for (const home of homes) rmTreeSync(home)
})

function workspace(): string {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-upload-names-"))
  homes.push(home)
  return home
}

function uploadRequest(bytes: Buffer, headers: Record<string, string> = {}): IncomingMessage {
  const stream = Readable.from([bytes]) as unknown as IncomingMessage
  stream.headers = headers
  return stream
}

function headerFilename(header: string): string {
  const encoded = header.split("filename*=UTF-8''")[1] ?? ""
  return decodeURIComponent(encoded)
}

test("sanitized original names stay readable while dropping paths, controls and excess length", () => {
  assert.equal(sanitizeOriginalName('企业微信 "报告" (终版).pdf'), '企业微信 "报告" (终版).pdf')
  assert.equal(sanitizeOriginalName("../etc/passwd.txt"), "passwd.txt")
  const sanitized = sanitizeOriginalName("..\\..\\a\u0000b\r\nc.txt")
  assert.equal(/[\\/\u0000-\u001f]/.test(sanitized), false)
  assert.equal(sanitized.endsWith("c.txt"), true)
  assert.equal(sanitizeOriginalName("   "), "attachment")
  assert.equal(sanitizeOriginalName("", "image.png"), "image.png")
  assert.equal(sanitizeOriginalName(".hidden"), "hidden")
  const long = sanitizeOriginalName(`${"长".repeat(300)}.tar.gz`)
  assert.equal([...long].length, 120)
  assert.equal(long.endsWith(".gz"), true)
})

test("uploaded js and py attachments keep original names in metadata, model parts and download headers", async () => {
  const home = workspace()
  const js = saveFile({ agentHome: home, name: "hivemq_probe_jjs.js", bytes: Buffer.from(JS_BODY) })
  const py = saveFile({ agentHome: home, name: "probe_repro5_803.py", bytes: Buffer.from(PY_BODY) })
  assert.match(path.basename(js.path), /^\d{8}T\d{6}Z-[0-9a-f]{6}\.bin$/)
  assert.equal(path.basename(py.path).endsWith(".py"), true)
  assert.equal(js.originalName, "hivemq_probe_jjs.js")
  assert.equal(py.originalName, "probe_repro5_803.py")
  assert.equal(js.displayName, "hivemq_probe_jjs.js")
  assert.equal(py.displayName, "probe_repro5_803.py")
  assert.equal(readMediaMeta(home, path.basename(js.path))?.originalName, "hivemq_probe_jjs.js")
  assert.equal(readFileSync(path.join(home, "media", path.basename(js.path)), "utf8"), JS_BODY)
  assert.deepEqual(readTextPart(js.path), { type: "text", text: `--- hivemq_probe_jjs.js ---\npath: ${js.path}\n${JS_BODY}` })
  assert.deepEqual(readTextPart(py.path), { type: "text", text: `--- probe_repro5_803.py ---\npath: ${py.path}\n${PY_BODY}` })
  const expanded = expandAttachmentText(`inspect [file:${js.path}] and [file:${py.path}]`)
  assert.equal(JSON.stringify(expanded).includes("hivemq_probe_jjs.js"), true)
  assert.equal(JSON.stringify(expanded).includes("probe_repro5_803.py"), true)
  const requests: LlmCompleteRequest[] = []
  const reply: LlmResponse = { text: "ok", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: "stop" }
  const base: LlmClient = { model: "fake", complete: async (request) => { requests.push(request); return reply } }
  await createAttachmentLlm(base).complete({ messages: [{ role: "user", content: `[file:${js.path}] [file:${py.path}]` }] })
  const payload = JSON.stringify(requests[0]?.messages)
  assert.equal(payload.includes("hivemq_probe_jjs.js"), true)
  assert.equal(payload.includes("probe_repro5_803.py"), true)
  assert.equal(payload.includes(`path: ${js.path}`), true)
  assert.equal(payload.includes(`path: ${py.path}`), true)
  assert.equal(headerFilename(contentDisposition(js.path)), "hivemq_probe_jjs.js")
  assert.equal(headerFilename(contentDisposition(py.path)), "probe_repro5_803.py")
})

test("download headers encode unicode, spaces and quotes and stay free of injection", () => {
  const home = workspace()
  const saved = saveFile({ agentHome: home, name: '企业 报告 "终版".txt', bytes: Buffer.from("hello\n") })
  const header = contentDisposition(saved.path)
  assert.equal(header.startsWith('attachment; filename="'), true)
  assert.equal(headerFilename(header), '企业 报告 "终版".txt')
  assert.equal(/[\r\n]/.test(header), false)
  const fallback = /filename="([^"]*)"/.exec(header)?.[1] ?? ""
  assert.equal(fallback.endsWith(".txt"), true)
  const script = saveFile({ agentHome: home, name: "<script>alert(1).txt", bytes: Buffer.from("x\n") })
  assert.equal(script.originalName, "<script>alert(1).txt")
  assert.equal(headerFilename(contentDisposition(script.path)), "<script>alert(1).txt")
  assert.equal(contentDisposition(script.path).includes("<script>"), false)
  const hostile = namedContentDisposition("attachment", 'evil"\r\nX: 1.txt')
  assert.equal(/[\r\n]/.test(hostile), false)
  assert.equal(hostile.includes('""'), false)
})

test("duplicate uploads keep originalName and dedupe displayName without overwriting stored files", () => {
  const home = workspace()
  const first = saveFile({ agentHome: home, name: "report.pdf", bytes: Buffer.concat([PDF, Buffer.from("first")]) })
  const second = saveFile({ agentHome: home, name: "report.pdf", bytes: Buffer.concat([PDF, Buffer.from("second")]) })
  const third = saveFile({ agentHome: home, name: "report.pdf", bytes: Buffer.concat([PDF, Buffer.from("third")]) })
  assert.notEqual(first.path, second.path)
  assert.notEqual(second.path, third.path)
  assert.equal(first.originalName, "report.pdf")
  assert.equal(second.originalName, "report.pdf")
  assert.equal(third.originalName, "report.pdf")
  assert.equal(first.displayName, "report.pdf")
  assert.equal(second.displayName, "report (2).pdf")
  assert.equal(third.displayName, "report (3).pdf")
  assert.equal(readFileSync(first.path).toString("utf8").endsWith("first"), true)
  assert.equal(readFileSync(second.path).toString("utf8").endsWith("second"), true)
  assert.equal(headerFilename(contentDisposition(second.path)), "report (2).pdf")
  assert.equal(listMediaMeta(home).length, 3)
})

test("hostile names stay inside media and empty names get a readable sniffed fallback", async () => {
  const home = workspace()
  const hostile = saveFile({ agentHome: home, name: "../../etc/threat\u0000.txt", bytes: Buffer.from("x\n") })
  assert.equal(path.dirname(hostile.path), path.join(home, "media"))
  assert.equal(hostile.originalName.includes(".."), false)
  assert.equal(hostile.originalName.includes("/"), false)
  assert.equal(/[\u0000-\u001f]/.test(hostile.originalName), false)
  assert.equal(hostile.originalName.endsWith(".txt"), true)
  const png = await saveUploadedFile(uploadRequest(PNG_1X1, { "content-type": "" }), { agentHome: home, name: "" })
  assert.equal(png.kind, "image")
  assert.equal(path.extname(png.path), ".png")
  assert.equal(png.originalName, "image.png")
  const pdf = await saveUploadedFile(uploadRequest(PDF, { "content-type": "application/octet-stream" }), { agentHome: home, name: "" })
  assert.equal(pdf.kind, "binary")
  assert.equal(path.extname(pdf.path), ".pdf")
  assert.equal(pdf.originalName, "document.pdf")
})

test("legacy media falls back to its stored name and legacy metadata fields migrate on read", () => {
  const home = workspace()
  const media = path.join(home, "media")
  mkdirSync(media, { recursive: true })
  const storedName = "20260101T000000Z-abcdef.txt"
  const oldFile = path.join(media, storedName)
  writeFileSync(oldFile, "old text\n")
  assert.deepEqual(readTextPart(oldFile), { type: "text", text: `--- ${storedName} ---\nold text\n` })
  assert.equal(contentDisposition(oldFile), `attachment; filename="${storedName}"`)
  const metaDir = path.join(home, "media-meta")
  mkdirSync(metaDir, { recursive: true })
  writeFileSync(path.join(metaDir, `${storedName}.json`), JSON.stringify({ name: "旧名字.txt" }))
  const migrated = readMediaMeta(home, storedName)
  assert.equal(migrated?.version, 1)
  assert.equal(migrated?.originalName, "旧名字.txt")
  assert.equal(migrated?.displayName, "旧名字.txt")
  assert.equal(headerFilename(contentDisposition(oldFile)), "旧名字.txt")
})

test("events expose original names for stored file markers and fall back for legacy media", () => {
  const home = workspace()
  const js = saveFile({ agentHome: home, name: "hivemq_probe_jjs.js", bytes: Buffer.from(JS_BODY) })
  const media = path.join(home, "media")
  const legacyName = "20260101T000000Z-abcdef.pdf"
  const legacy = path.join(media, legacyName)
  writeFileSync(legacy, PDF)
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "m/one" })
  session.appendUserMessage(`files [file:${js.path}] and [file:${legacy}] and [image:/tmp/outside.png]`)
  __resetAgentSessionCacheForTests()
  const events = agentEvents(home, new URL("http://127.0.0.1/api/agent/events?since=0"))
  assert.deepEqual(events.mediaNames[js.path], { originalName: "hivemq_probe_jjs.js", displayName: "hivemq_probe_jjs.js" })
  assert.deepEqual(events.mediaNames[legacy], { originalName: legacyName, displayName: legacyName })
  assert.equal(events.mediaNames["/tmp/outside.png"], undefined)
})

test("attachment markers passed to focus and worker prompts gain the original name", () => {
  const home = workspace()
  const js = saveFile({ agentHome: home, name: "hivemq_probe_jjs.js", bytes: Buffer.from(JS_BODY) })
  const meta = readMediaMeta(home, path.basename(js.path))
  assert.ok(meta !== undefined)
  assert.equal(attachmentReferenceName(meta), "hivemq_probe_jjs.js")
  const prompt = annotateAttachmentMentions(`please inspect [file:${js.path}] now`, home)
  assert.equal(prompt.includes("hivemq_probe_jjs.js"), true)
  assert.equal(prompt.includes(`[file:${js.path}]`), true)
  assert.equal(annotateAttachmentMentions(prompt, home), prompt)
  const legacy = path.join(home, "legacy.md")
  writeFileSync(legacy, "x")
  assert.equal(annotateAttachmentMentions(`[file:${legacy}]`, home), `[file:${legacy}]`)
})

test("view_image receipts keep their path while noting the original name", async () => {
  const home = workspace()
  const saved = saveFile({ agentHome: home, name: '截图 "一".png', bytes: PNG_1X1 })
  const queued: string[] = []
  const tool = createViewImageTool({
    agentHome: home,
    sessionId: "main",
    attachments: { queue: (_session: string, file: string) => { queued.push(file) } } as never,
  })
  const result = await tool.execute({ path: saved.path }, {} as never)
  assert.equal(result.ok, true)
  const output = String(result.output)
  assert.equal(output, `attached ${saved.path} — you will see it on the next step (截图 "一".png)`)
  assert.equal(receiptImagePath(output), saved.path)
  assert.deepEqual(queued, [saved.path])
  assert.equal(existsSync(saved.path), true)
})
