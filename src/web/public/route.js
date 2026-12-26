const ROUTE_PAGES = ["focus", "job", "memory", "observe", "roles", "machines", "capabilities", "triggers", "settings"]
const HASH_ROOT = "#/"
const FOCUS_AGENT_SUB = "agent"
const LEGACY_HASH_PAGES = { agent: "focus", worker: "focus" }

export function routePages() {
  return ROUTE_PAGES.slice()
}

export function pageKnown(page) {
  return typeof page === "string" && ROUTE_PAGES.includes(page)
}

function hashBody(hash) {
  const raw = typeof hash === "string" ? hash.trim() : ""
  const body = raw.startsWith("#") ? raw.slice(1) : raw
  return body.replace(/^\/+/, "").replace(/\/+$/, "")
}

function decodePart(text) {
  try {
    return decodeURIComponent(text)
  } catch {
    return null
  }
}

export function legacyHash(hash) {
  const trimmed = hashBody(hash)
  if (trimmed === "") return ""
  const parts = trimmed.split("/")
  const target = LEGACY_HASH_PAGES[parts[0]]
  if (target === undefined) return ""
  return HASH_ROOT + target
}

export function parseHash(hash) {
  const trimmed = hashBody(hash)
  if (trimmed === "") return { page: null, id: null, ok: true }
  const parts = trimmed.split("/")
  const page = parts[0]
  if (!ROUTE_PAGES.includes(page)) return { page: null, id: null, ok: false }
  if (parts.length === 1) return { page, id: null, ok: true }
  if (parts.length > 3) return { page, id: null, ok: false }
  const agent = parts.length === 3
  if (agent && (page !== "focus" || parts[2] !== FOCUS_AGENT_SUB)) return { page, id: null, ok: false }
  const decoded = decodePart(parts[1])
  if (decoded === null) return { page, id: null, ok: false }
  const id = decoded.trim()
  if (id === "") return { page, id: null, ok: false }
  return agent ? { page, id, sub: FOCUS_AGENT_SUB, ok: true } : { page, id, ok: true }
}

export function formatHash(page, id, sub) {
  if (!pageKnown(page)) return ""
  const key = typeof id === "string" ? id.trim() : ""
  if (key === "") return HASH_ROOT + page
  const tail = page === "focus" && sub === FOCUS_AGENT_SUB ? "/" + FOCUS_AGENT_SUB : ""
  return HASH_ROOT + page + "/" + encodeURIComponent(key) + tail
}

export function sameRoute(left, right) {
  const one = left && typeof left === "object" ? left : {}
  const two = right && typeof right === "object" ? right : {}
  return (
    (one.page ?? null) === (two.page ?? null) &&
    (one.id ?? null) === (two.id ?? null) &&
    (one.sub ?? null) === (two.sub ?? null)
  )
}
