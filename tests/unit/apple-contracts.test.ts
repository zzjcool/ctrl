import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import contract from "../../apple/Contracts/api-contract.json" with { type: "json" }
import { API_ROOT, API_VERSION, SUPPORTED_API_VERSIONS, unversion, versionedPath } from "../../src/shared/protocol.ts"
import { BUS_TOPICS, SSE_HEARTBEAT_MS, SSE_PATH, SSE_RETRY_MS } from "../../src/server/event-bus.ts"
import { TIME_PATH } from "../../src/server/time-route.ts"
import { FILE_MAX_BYTES } from "../../src/media/files.ts"
import { IMAGE_EXTENSIONS, VIDEO_EXTENSIONS } from "../../src/media/extensions.ts"
import { MAX_IMAGE_BYTES } from "../../src/media/images.ts"
import { VIDEO_MAX_BYTES } from "../../src/media/video.ts"
import { MEDIA_PREFIX } from "../../src/server/media-routes.ts"
import { SETTINGS_PATH } from "../../src/settings/settings.ts"
import { PAIR_API_PATH, SESSION_COOKIE } from "../../src/server/auth.ts"
import { ONBOARDING_PATH } from "../../src/server/onboarding.ts"
import { MAX_EVENTS_PER_CALL } from "../../src/server/route-shared.ts"

interface Endpoint {
  id: string
  method: string
  path: string
  sourcePath?: string
  auth: string
  requestFields: string[]
  responseFields: string[]
  statusCodes: number[]
  notes: string
  queryParams?: string[]
  requestHeaders?: string[]
  responseHeaders?: string[]
  itemFields?: string[]
  eventFields?: string[]
  turnFields?: string[]
  agentFields?: string[]
  settingFields?: string[]
  signalsFields?: string[]
  focusMessageFields?: string[]
}

interface Contract {
  version: number
  apiVersion: string
  supportedApiVersions: string[]
  apiRoot: string
  authNotes: {
    sessionCookie: string
    meEndpoint: string | null
    identityProbe: string
    note: string
  }
  endpoints: Endpoint[]
  sse: {
    transport: string
    method: string
    path: string
    sourcePath: string
    pathNote: string
    headers: Record<string, string>
    events: string[]
    topics: string[]
    envelope: {
      fields: string[]
      frame: string
    }
    helloFields: string[]
    snapshotFields: string[]
    toolTiming: {
      source: string
      spread: boolean
      fields: string[]
      note: string
    }
    retryMs: number
    heartbeatMs: number
    retryFrame: string
    heartbeatFrame: string
    reconnect: {
      retryMs: number
      heartbeatMs: number
      retryFrame: string
      heartbeatFrame: string
      lastEventIdHeader: string
      lastEventIdQuery: string
    }
    focusStream: {
      path: string
      sourcePath: string
      transport: string
      events: string[]
      heartbeatMs: number
      heartbeatFrame: string
      retryFrame: null
    }
  }
  mediaRange: {
    path: string
    methods: string[]
    partialStatus: number
    invalidRangeStatus: number
    notModifiedStatus: number
    rangeStatusCodes: number[]
    statusCodes: number[]
    acceptRanges: string
    videoExtensions: string[]
    imageExtensions: string[]
    uploadLimitsBytes: Record<string, number>
    uploadMaxBytes: Record<string, number>
  }
}

const apiContract = contract as unknown as Contract
const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../apple/Contracts/fixtures")

function endpointById(id: string): Endpoint {
  const found = apiContract.endpoints.find((entry) => entry.id === id)
  assert.ok(found, `missing contract endpoint ${id}`)
  return found
}

function fieldName(field: string): string {
  return field.endsWith("?") ? field.slice(0, -1) : field
}

function fieldNames(fields: string[]): string[] {
  return fields.map(fieldName)
}

function requiredFields(fields: string[]): string[] {
  return fields.filter((field) => !field.endsWith("?")).map(fieldName)
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`)
  return value as Record<string, unknown>
}

function asArray(value: unknown, label: string): unknown[] {
  assert.ok(Array.isArray(value), `${label} must be an array`)
  return value as unknown[]
}

function assertFieldsMatch(value: Record<string, unknown>, fields: string[], label: string): void {
  const allowed = new Set(fieldNames(fields))
  for (const key of Object.keys(value)) {
    assert.ok(allowed.has(key), `${label} has unexpected field ${key}`)
  }
  for (const key of requiredFields(fields)) {
    assert.ok(Object.hasOwn(value, key), `${label} is missing required field ${key}`)
  }
}

function readFixture(name: string): string {
  return readFileSync(path.join(fixturesDir, name), "utf8")
}

function readJsonFixture(name: string): unknown {
  return JSON.parse(readFixture(name))
}

function assertNoSecretKeys(value: unknown, label: string): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoSecretKeys(entry, `${label}[${index}]`))
    return
  }
  if (value === null || typeof value !== "object") return
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    assert.doesNotMatch(key, /(?:^|[-_])(token|authorization|cookie)(?:$|[-_])/i, `${label} has secret-like key ${key}`)
    assertNoSecretKeys(entry, `${label}.${key}`)
  }
}

interface ParsedFrame {
  event: string
  id?: string
  data: Record<string, unknown>
}

function parseSseFrames(text: string): { frames: ParsedFrame[]; retry?: string; heartbeat: boolean } {
  const frames: ParsedFrame[] = []
  let retry: string | undefined
  let heartbeat = false
  for (const chunk of text.replace(/\r\n/g, "\n").split("\n\n")) {
    if (chunk.trim() === "") continue
    let event = "message"
    let id: string | undefined
    const dataLines: string[] = []
    for (const line of chunk.split("\n")) {
      if (line.startsWith("retry: ")) retry = line
      else if (line.startsWith("event: ")) event = line.slice("event: ".length)
      else if (line.startsWith("id: ")) id = line.slice("id: ".length)
      else if (line.startsWith("data: ")) dataLines.push(line.slice("data: ".length))
      else if (line === ": heartbeat") heartbeat = true
    }
    if (dataLines.length > 0) {
      frames.push({ event, ...(id === undefined ? {} : { id }), data: asRecord(JSON.parse(dataLines.join("\n")), `${event} data`) })
    }
  }
  return { frames, ...(retry === undefined ? {} : { retry }), heartbeat }
}

test("contract pins the protocol root, version and supported versions", () => {
  assert.equal(apiContract.version, 1)
  assert.equal(apiContract.apiVersion, API_VERSION)
  assert.equal(apiContract.apiRoot, API_ROOT)
  assert.deepEqual(apiContract.supportedApiVersions, [...SUPPORTED_API_VERSIONS])
  assert.equal(API_ROOT, `/api/${API_VERSION}`)
  assert.equal(versionedPath(""), API_ROOT)
  assert.equal(apiContract.authNotes.sessionCookie, SESSION_COOKIE)
  assert.equal(apiContract.authNotes.identityProbe, "authStatus")
  assert.equal(apiContract.authNotes.meEndpoint, null)
  assert.match(apiContract.authNotes.note, /\/auth\/me/)
  assert.match(endpointById("authStatus").notes, /\/auth\/me/)
})

test("all required endpoint ids are declared exactly once", () => {
  const requiredIds = [
    "authStatus",
    "authLogin",
    "time",
    "stream",
    "agentEvents",
    "agentMessages",
    "agents",
    "focusList",
    "focusDetail",
    "focusStream",
    "settings",
    "uploadFile",
    "uploadImage",
    "mediaServe",
    "authLogout",
    "authPairRegister",
    "authPairPoll",
    "onboarding",
    "agentDetail",
    "focusEvents",
    "machinesSshConfig",
    "machinesSshConfigParse",
  ]
  const actualIds = apiContract.endpoints.map((entry) => entry.id)
  assert.equal(new Set(actualIds).size, actualIds.length)
  for (const id of requiredIds) assert.ok(actualIds.includes(id), `missing endpoint id ${id}`)
  assert.deepEqual([...actualIds].sort(), [...requiredIds].sort())
})

test("endpoint paths match server constants and unversioned source route aliases", () => {
  const authStatus = endpointById("authStatus")
  assert.equal(authStatus.path, "/api/v1/auth/status")
  assert.equal(authStatus.sourcePath, "/api/auth/status")
  assert.equal(unversion(authStatus.path).pathname, authStatus.sourcePath)
  assert.equal(authStatus.auth, "public")

  const authLogin = endpointById("authLogin")
  assert.equal(authLogin.path, "/api/v1/auth/login")
  assert.equal(authLogin.sourcePath, "/api/auth/login")
  assert.equal(unversion(authLogin.path).pathname, authLogin.sourcePath)
  assert.equal(authLogin.auth, "public")
  assert.match(authLogin.notes, /ctrl_session/)

  const time = endpointById("time")
  assert.equal(time.path, "/api/v1/time")
  assert.equal(time.sourcePath, TIME_PATH)
  assert.equal(time.sourcePath, "/api/time")
  assert.equal(unversion(time.path).pathname, TIME_PATH)

  const stream = endpointById("stream")
  assert.equal(stream.path, "/api/v1/stream")
  assert.equal(stream.sourcePath, SSE_PATH)
  assert.equal(stream.path, versionedPath(SSE_PATH.slice("/api".length)))
  assert.equal(unversion(stream.path).pathname, SSE_PATH)
  assert.equal(unversion(SSE_PATH).pathname, SSE_PATH)
  assert.equal(unversion(SSE_PATH).version, undefined)
  assert.equal(stream.path, "/api/v1/stream")

  const settings = endpointById("settings")
  assert.equal(settings.path, "/api/v1/settings")
  assert.equal(settings.sourcePath, SETTINGS_PATH)
  assert.equal(unversion(settings.path).pathname, SETTINGS_PATH)

  assert.equal(endpointById("agents").path, "/api/v1/agents")
  assert.equal(endpointById("agents").sourcePath, "/api/agents")
  assert.equal(endpointById("agentEvents").path, "/api/v1/agent/events")
  assert.equal(endpointById("agentMessages").path, "/api/v1/agent/messages")
  assert.equal(endpointById("agentMessages").sourcePath, "/api/agent/messages")
  assert.equal(endpointById("uploadFile").path, "/api/v1/agent/files")
  assert.equal(endpointById("uploadFile").sourcePath, "/api/agent/files")
  assert.equal(endpointById("uploadImage").path, "/api/v1/agent/images")
  assert.equal(endpointById("uploadImage").sourcePath, "/api/agent/images")
  assert.equal(endpointById("focusList").path, "/api/v1/focus")
  assert.equal(endpointById("focusList").sourcePath, "/api/focus")
  assert.equal(endpointById("focusDetail").path, "/api/v1/focus/:id")
  assert.equal(endpointById("focusDetail").sourcePath, "/api/focus/:id")
  assert.equal(endpointById("focusStream").path, "/api/v1/focus/:id/stream")
  assert.equal(endpointById("focusStream").sourcePath, "/api/focus/:id/stream")
  assert.equal(endpointById("focusEvents").path, "/api/v1/focus/:id/events")
  assert.equal(endpointById("focusEvents").sourcePath, "/api/focus/:id/events")
  assert.equal(endpointById("focusEvents").method, "GET")
  assert.deepEqual(endpointById("focusEvents").queryParams, ["limit?"])
  assert.equal(endpointById("authLogout").path, "/api/v1/auth/logout")
  assert.equal(endpointById("authLogout").sourcePath, "/api/auth/logout")
  assert.equal(endpointById("authPairRegister").path, PAIR_API_PATH)
  assert.equal(endpointById("authPairRegister").sourcePath, "/api/auth/pair")
  assert.equal(unversion(endpointById("authPairRegister").path).pathname, endpointById("authPairRegister").sourcePath)
  assert.equal(endpointById("authPairPoll").path, "/api/v1/auth/pair/:code")
  assert.equal(endpointById("authPairPoll").sourcePath, "/api/auth/pair/:code")
  assert.equal(endpointById("onboarding").path, versionedPath(ONBOARDING_PATH.slice("/api".length)))
  assert.equal(endpointById("onboarding").sourcePath, ONBOARDING_PATH)
  assert.equal(endpointById("onboarding").method, "GET|PUT")
  assert.equal(endpointById("agentDetail").path, "/api/v1/agent")
  assert.equal(endpointById("agentDetail").sourcePath, "/api/agent")

  const media = endpointById("mediaServe")
  assert.equal(media.path, "/media/{name}")
  assert.equal(media.sourcePath, "/media/{name}")
  assert.ok(media.path.startsWith(MEDIA_PREFIX))
  assert.ok(media.sourcePath?.startsWith(MEDIA_PREFIX))
  assert.equal(media.method, "GET|HEAD")

  for (const entry of apiContract.endpoints) {
    if (entry.id === "mediaServe") continue
    assert.equal(entry.path, versionedPath(entry.sourcePath!.slice("/api".length)), `${entry.id} path mismatch`)
    assert.equal(unversion(entry.path).pathname, entry.sourcePath, `${entry.id} unversion mismatch`)
  }
})

test("SSE contract matches event-bus constants, topic list, frames and reconnect values", () => {
  const sse = apiContract.sse
  assert.equal(sse.transport, "text/event-stream; charset=utf-8")
  assert.equal(sse.method, "GET")
  assert.equal(sse.path, endpointById("stream").path)
  assert.equal(sse.sourcePath, SSE_PATH)
  assert.equal(sse.path, "/api/v1/stream")
  assert.equal(unversion(sse.path).pathname, SSE_PATH)
  assert.match(sse.pathNote, /\/api\/v1\/stream/)
  assert.match(sse.pathNote, /\/api\/stream/)
  assert.equal(sse.headers["content-type"], "text/event-stream; charset=utf-8")
  assert.deepEqual(sse.topics, [...BUS_TOPICS])
  assert.deepEqual(sse.events, ["hello", "snapshot", ...BUS_TOPICS])
  assert.deepEqual(sse.envelope.fields, ["topic", "at", "data"])
  assert.equal(sse.envelope.frame, "event: <topic>\ndata: <JSON envelope>\n\n")
  assert.deepEqual(sse.helloFields, ["ok", "at", "heartbeatMs", "topics", "logId"])
  assert.deepEqual(sse.snapshotFields, ["turn", "speed", "readingPosition", "jobs", "now", "toolExecutions", "toolStreams"])
  assert.equal(sse.toolTiming.source, "toolTimingSnapshot")
  assert.equal(sse.toolTiming.spread, true)
  assert.deepEqual(sse.toolTiming.fields, ["now", "toolExecutions", "toolStreams"])
  assert.equal(sse.retryMs, SSE_RETRY_MS)
  assert.equal(sse.heartbeatMs, SSE_HEARTBEAT_MS)
  assert.equal(sse.retryMs, 3000)
  assert.equal(sse.heartbeatMs, 25000)
  assert.equal(sse.retryFrame, `retry: ${SSE_RETRY_MS}\n\n`)
  assert.equal(sse.heartbeatFrame, ": heartbeat\n\n")
  assert.equal(sse.reconnect.retryMs, SSE_RETRY_MS)
  assert.equal(sse.reconnect.heartbeatMs, SSE_HEARTBEAT_MS)
  assert.equal(sse.reconnect.retryFrame, sse.retryFrame)
  assert.equal(sse.reconnect.heartbeatFrame, sse.heartbeatFrame)
  assert.equal(sse.reconnect.lastEventIdHeader, "Last-Event-ID")
  assert.equal(sse.reconnect.lastEventIdQuery, "lastEventId")
  assert.equal(sse.focusStream.path, endpointById("focusStream").path)
  assert.equal(sse.focusStream.sourcePath, endpointById("focusStream").sourcePath)
  assert.equal(sse.focusStream.transport, "text/event-stream; charset=utf-8")
  assert.deepEqual(sse.focusStream.events, ["focus.update", "focus.actor.event"])
  assert.equal(sse.focusStream.heartbeatMs, SSE_HEARTBEAT_MS)
  assert.equal(sse.focusStream.heartbeatFrame, ": heartbeat\n\n")
  assert.equal(sse.focusStream.retryFrame, null)
})

test("agent event and message contract pins query, fields and event shape", () => {
  const events = endpointById("agentEvents")
  assert.match(events.notes, /not SSE/i)
  assert.match(events.notes, new RegExp(String(MAX_EVENTS_PER_CALL)))
  assert.deepEqual(events.eventFields, ["id", "seq", "ts", "type", "v", "data"])
  assert.deepEqual(requiredFields(events.responseFields), ["events", "total", "since", "turn", "read", "media", "mediaNames"])
  const message = endpointById("agentMessages")
  assert.equal(message.method, "POST")
  assert.deepEqual(message.requestFields, ["text", "idempotencyKey?"])
  assert.deepEqual(requiredFields(message.responseFields), ["accepted", "seq", "pending", "running", "deduped"])
  assert.ok(message.statusCodes.includes(202))
  assert.ok(message.statusCodes.includes(400))
  assert.ok(message.statusCodes.includes(429))
  const agents = endpointById("agents")
  assert.deepEqual(agents.agentFields, ["name", "model", "running", "lastActiveAt?"])
})

test("upload and media contract pins headers, limits and range status codes", () => {
  const media = endpointById("mediaServe")
  assert.equal(media.method, "GET|HEAD")
  assert.ok(media.statusCodes.includes(200))
  assert.ok(media.statusCodes.includes(206))
  assert.ok(media.statusCodes.includes(304))
  assert.ok(media.statusCodes.includes(416))
  const range = apiContract.mediaRange
  assert.equal(range.path, "/media/{name}")
  assert.deepEqual(range.methods, ["GET", "HEAD"])
  assert.equal(range.partialStatus, 206)
  assert.equal(range.invalidRangeStatus, 416)
  assert.equal(range.notModifiedStatus, 304)
  assert.deepEqual(range.rangeStatusCodes, [206, 416, 304])
  for (const code of [200, 206, 304, 416]) assert.ok(range.statusCodes.includes(code))
  assert.equal(range.acceptRanges, "bytes")
  assert.deepEqual(range.videoExtensions, [...VIDEO_EXTENSIONS])
  assert.deepEqual(range.imageExtensions, [...IMAGE_EXTENSIONS])
  assert.equal(range.videoExtensions.join(","), "mp4,m4v,mov,webm,3gp,ogv")
  assert.equal(range.imageExtensions.join(","), "png,jpg,jpeg,webp")
  assert.equal(range.uploadLimitsBytes.text, FILE_MAX_BYTES)
  assert.equal(range.uploadLimitsBytes.binary, FILE_MAX_BYTES)
  assert.equal(range.uploadLimitsBytes.image, MAX_IMAGE_BYTES)
  assert.equal(range.uploadLimitsBytes.video, VIDEO_MAX_BYTES)
  assert.equal(range.uploadMaxBytes.file, FILE_MAX_BYTES)
  assert.equal(range.uploadMaxBytes.image, MAX_IMAGE_BYTES)
  assert.equal(range.uploadMaxBytes.video, VIDEO_MAX_BYTES)
  assert.equal(FILE_MAX_BYTES, 26214400)
  assert.equal(MAX_IMAGE_BYTES, 5242880)
  const uploadFile = endpointById("uploadFile")
  assert.equal(uploadFile.method, "POST")
  assert.deepEqual(uploadFile.requestFields, ["body", "Content-Type", "X-File-Name"])
  assert.deepEqual(requiredFields(uploadFile.responseFields), ["id", "path", "bytes", "kind", "originalName", "displayName"])
  assert.ok(fieldNames(uploadFile.responseFields).includes("width"))
  assert.ok(fieldNames(uploadFile.responseFields).includes("height"))
  assert.ok(uploadFile.statusCodes.includes(413))
  assert.ok(uploadFile.statusCodes.includes(415))
  const uploadImage = endpointById("uploadImage")
  assert.equal(uploadImage.method, "POST")
  assert.deepEqual(requiredFields(uploadImage.responseFields), ["id", "path", "bytes", "originalName", "displayName"])
  assert.equal(requiredFields(uploadImage.responseFields).includes("kind"), false)
  assert.match(uploadImage.notes, /does not include a kind field/)
  assert.ok(uploadImage.statusCodes.includes(415))
})

test("fixtures are valid JSON and match contract required fields", () => {
  const authStatus = endpointById("authStatus")
  const authFixture = asRecord(readJsonFixture("auth-status.json"), "auth-status")
  assertFieldsMatch(authFixture, authStatus.responseFields, "auth-status")
  assert.equal(typeof authFixture.required, "boolean")
  assert.equal(typeof authFixture.authenticated, "boolean")

  const time = endpointById("time")
  const timeFixture = asRecord(readJsonFixture("time.json"), "time")
  assertFieldsMatch(timeFixture, time.responseFields, "time")
  assert.equal(new Date(String(timeFixture.serverNow)).getTime(), timeFixture.nowMs)

  const agentEvents = endpointById("agentEvents")
  const eventsFixture = asRecord(readJsonFixture("agent-events.json"), "agent-events")
  assertFieldsMatch(eventsFixture, agentEvents.responseFields, "agent-events")
  const eventList = asArray(eventsFixture.events, "agent-events.events")
  assert.ok(eventList.length > 0)
  for (const rawEvent of eventList) {
    const event = asRecord(rawEvent, "agent event")
    assertFieldsMatch(event, agentEvents.eventFields!, "agent event")
    assert.equal(typeof event.id, "string")
    assert.equal(typeof event.seq, "number")
    assert.equal(typeof event.ts, "string")
    assert.equal(typeof event.type, "string")
    assert.equal(typeof event.v, "number")
    assert.equal(typeof event.data, "object")
  }
  assertFieldsMatch(asRecord(eventsFixture.turn, "agent-events.turn"), agentEvents.turnFields!, "agent-events.turn")
  assert.ok(["hit", "full", "incr", "window"].includes(String(eventsFixture.read)))
  assert.equal(typeof eventsFixture.total, "number")
  assert.equal(typeof eventsFixture.since, "number")
  assert.equal(typeof eventsFixture.media, "object")

  const focusList = endpointById("focusList")
  const focusFixture = asRecord(readJsonFixture("focus-panel.json"), "focus-panel")
  assertFieldsMatch(focusFixture, focusList.responseFields, "focus-panel")
  const items = asArray(focusFixture.items, "focus-panel.items")
  assert.ok(items.length > 0)
  for (const rawItem of items) {
    const item = asRecord(rawItem, "focus item")
    assertFieldsMatch(item, focusList.itemFields!, "focus item")
    assert.equal(typeof item.id, "string")
    assert.equal(typeof item.text, "string")
    assert.equal(typeof item.title, "string")
    assert.equal(typeof item.state, "string")
    assert.equal(typeof item.updatedAt, "string")
    assert.equal(typeof item.unread, "boolean")
    assert.ok(Array.isArray(item.children))
    assert.ok(Array.isArray(item.blockedBy))
    assert.ok(Array.isArray(item.jobs))
    assert.ok(Array.isArray(item.proposals))
  }

  const settings = endpointById("settings")
  const settingsFixture = asRecord(readJsonFixture("settings.json"), "settings")
  assertFieldsMatch(settingsFixture, settings.responseFields, "settings")
  const settingList = asArray(settingsFixture.settings, "settings.settings")
  assert.ok(settingList.length > 0)
  for (const rawSetting of settingList) {
    const setting = asRecord(rawSetting, "setting")
    assertFieldsMatch(setting, settings.settingFields!, "setting")
    assert.equal(typeof setting.key, "string")
    assert.equal(typeof setting.group, "string")
    assert.equal(typeof setting.block, "string")
    assert.equal(typeof setting.tier, "string")
    assert.equal(typeof setting.kind, "string")
    assert.equal(typeof setting.label, "string")
    assert.equal(typeof setting.notes, "string")
    assert.equal(typeof setting.overridden, "boolean")
  }

  const machinesSshConfig = endpointById("machinesSshConfig")
  const sshConfigFixture = asRecord(readJsonFixture("machines-ssh-config.json"), "machines-ssh-config")
  assertFieldsMatch(sshConfigFixture, machinesSshConfig.responseFields, "machines-ssh-config")
  assert.equal(typeof sshConfigFixture.source, "object")
  assert.equal(asRecord(sshConfigFixture.source, "machines-ssh-config.source").kind, "server")
  assert.ok(Array.isArray(sshConfigFixture.candidates) && Array.isArray(sshConfigFixture.warnings))
})

test("machines ssh-config parse fixture matches contract fields and client-only metadata", () => {
  const machinesSshConfigParse = endpointById("machinesSshConfigParse")
  assert.equal(machinesSshConfigParse.method, "POST")
  assert.deepEqual(machinesSshConfigParse.requestFields, ["text", "origin"])
  assert.deepEqual(machinesSshConfigParse.statusCodes, [200, 400, 401, 403, 405, 413, 415])
  const sshConfigParseFixture = asRecord(readJsonFixture("machines-ssh-config-parse.json"), "machines-ssh-config-parse")
  assertFieldsMatch(sshConfigParseFixture, machinesSshConfigParse.responseFields, "machines-ssh-config-parse")
  const parseSource = asRecord(sshConfigParseFixture.source, "machines-ssh-config-parse.source")
  assert.ok(["file", "paste"].includes(String(parseSource.kind)))
  assert.equal(parseSource.path, "")
  assert.equal(parseSource.displayPath, "")
  const parseCandidates = asArray(sshConfigParseFixture.candidates, "machines-ssh-config-parse.candidates")
  assert.ok(parseCandidates.length > 0)
  const parseCandidate = asRecord(parseCandidates[0], "machines-ssh-config-parse.candidate")
  assert.equal(parseCandidate.clientOnly, true)
  assert.match(String(parseCandidate.id), /^sshcfg-local-[0-9a-f]{16}$/u)
  const parseIdentity = asRecord(asArray(parseCandidate.identityFiles, "machines-ssh-config-parse.identityFiles")[0], "machines-ssh-config-parse.identityFile")
  assert.equal(parseIdentity.clientOnly, true)
  assert.equal(parseIdentity.path, "")
  assert.ok(Array.isArray(sshConfigParseFixture.warnings))
})

test("phase 1 fixtures are valid JSON and match contract required fields", () => {
  const onboarding = endpointById("onboarding")
  const onboardingFixture = asRecord(readJsonFixture("onboarding.json"), "onboarding")
  assertFieldsMatch(onboardingFixture, onboarding.responseFields, "onboarding")
  assertFieldsMatch(asRecord(onboardingFixture.signals, "onboarding.signals"), onboarding.signalsFields!, "onboarding.signals")
  assert.equal(onboardingFixture.needsOnboarding, true)
  assert.equal(onboardingFixture.status, "pending")

  const pairRegister = endpointById("authPairRegister")
  const pairFixture = asRecord(readJsonFixture("pair-register.json"), "pair-register")
  assertFieldsMatch(pairFixture, pairRegister.responseFields, "pair-register")
  assert.equal(pairFixture.status, "pending")
  assert.match(String(pairFixture.code), /^[0-9A-HJKMNP-TV-Z]{8}$/)

  const agentDetail = endpointById("agentDetail")
  const detailFixture = asRecord(readJsonFixture("agent-detail.json"), "agent-detail")
  assertFieldsMatch(detailFixture, agentDetail.responseFields, "agent-detail")
  assert.equal(detailFixture.agent, "main")

  const focusEvents = endpointById("focusEvents")
  const focusEventsFixture = asRecord(readJsonFixture("focus-events.json"), "focus-events")
  assertFieldsMatch(focusEventsFixture, focusEvents.responseFields, "focus-events")
  const focusMessageList = asArray(focusEventsFixture.messages, "focus-events.messages")
  assert.ok(focusMessageList.length > 0)
  for (const rawMessage of focusMessageList) {
    assertFieldsMatch(asRecord(rawMessage, "focus message"), focusEvents.focusMessageFields!, "focus message")
  }

  const upload = endpointById("uploadFile")
  const uploadFixture = asRecord(readJsonFixture("upload.json"), "upload")
  assertFieldsMatch(uploadFixture, upload.responseFields, "upload")
  assert.equal(typeof uploadFixture.id, "string")
  assert.equal(typeof uploadFixture.path, "string")
  assert.equal(typeof uploadFixture.bytes, "number")
  assert.equal(typeof uploadFixture.kind, "string")
})

test("SSE fixture frames are valid and match contract hello, snapshot and bus envelope fields", () => {
  const sse = apiContract.sse
  const text = readFixture("sse-frames.txt")
  const parsed = parseSseFrames(text)
  assert.equal(parsed.retry, `retry: ${SSE_RETRY_MS}`)
  assert.equal(parsed.heartbeat, true)
  assert.match(text, /: heartbeat\n/)
  const hello = parsed.frames.find((frame) => frame.event === "hello")
  assert.ok(hello)
  assertFieldsMatch(hello.data, sse.helloFields, "hello")
  assert.deepEqual(hello.data.topics, [...BUS_TOPICS])
  assert.equal(hello.data.heartbeatMs, SSE_HEARTBEAT_MS)
  assert.equal(hello.data.ok, true)
  const snapshot = parsed.frames.find((frame) => frame.event === "snapshot")
  assert.ok(snapshot)
  assertFieldsMatch(snapshot.data, sse.snapshotFields, "snapshot")
  assertFieldsMatch(asRecord(snapshot.data.turn, "snapshot.turn"), endpointById("agentEvents").turnFields!, "snapshot.turn")
  assert.ok(Array.isArray(snapshot.data.jobs))
  assert.ok(Array.isArray(snapshot.data.toolExecutions))
  assert.ok(Array.isArray(snapshot.data.toolStreams))
  assert.equal(typeof snapshot.data.now, "string")
  const busFrames = parsed.frames.filter((frame) => frame.event !== "hello" && frame.event !== "snapshot")
  assert.ok(busFrames.length > 0)
  for (const frame of busFrames) {
    assert.ok((BUS_TOPICS as readonly string[]).includes(frame.event), `unexpected bus frame topic ${frame.event}`)
    assertFieldsMatch(frame.data, sse.envelope.fields, `${frame.event} envelope`)
    assert.equal(frame.data.topic, frame.event)
    assert.equal(typeof frame.data.at, "string")
    assert.ok(Object.hasOwn(frame.data, "data"))
    if (frame.event === "reading.position") assert.equal(typeof frame.id, "string")
  }
  assert.ok(text.includes('"logId":"fixture"'))
})

test("fixtures contain no secret-like keys and no token or cookie headers", () => {
  for (const name of ["auth-status.json", "time.json", "agent-events.json", "focus-panel.json", "settings.json", "upload.json", "onboarding.json", "pair-register.json", "agent-detail.json", "focus-events.json", "machines-ssh-config.json", "machines-ssh-config-parse.json", "error-invalid-token.json"]) {
    assertNoSecretKeys(readJsonFixture(name), name)
  }
  const sseText = readFixture("sse-frames.txt")
  assert.doesNotMatch(sseText, /"(?:token|authorization|cookie|set-cookie)"\s*:/i)
  const parsed = parseSseFrames(sseText)
  assertNoSecretKeys(parsed.frames, "sse-frames")
  for (const frame of parsed.frames) assertNoSecretKeys(frame.data, `sse-frames.${frame.event}`)
  const focusFixture = asRecord(readJsonFixture("focus-panel.json"), "focus-panel")
  const firstItem = asRecord(asArray(focusFixture.items, "focus-panel.items")[0], "focus item")
  assert.equal(firstItem.id, "foc-fixture-0001")
  assert.equal(firstItem.text, "fixture focus")
})
