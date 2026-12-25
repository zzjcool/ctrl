import assert from "node:assert/strict"
import { test } from "node:test"

function makeDoc(options: { links?: string[]; build?: string } = {}) {
  const head = {
    children: [] as any[],
    appendChild(node: any) {
      node.parentNode = head
      head.children.push(node)
      return node
    },
    removeChild(node: any) {
      const at = head.children.indexOf(node)
      if (at >= 0) head.children.splice(at, 1)
      node.parentNode = null
      return node
    },
  }
  const created: any[] = []
  const doc = {
    head,
    querySelectorAll() {
      return (options.links ?? []).map((href) => ({ getAttribute: (name: string) => (name === "href" ? href : null) }))
    },
    querySelector(selector: string) {
      if (selector !== 'meta[name="ctrl-build"]' || options.build === undefined) return null
      return { getAttribute: (name: string) => (name === "content" ? options.build : null) }
    },
    createElement(tag: string) {
      const listeners = new Map<string, Array<(event: unknown) => void>>()
      const node: any = {
        tagName: tag.toUpperCase(),
        attributes: new Map<string, string>(),
        rel: "",
        href: "",
        parentNode: null,
        onload: null,
        onerror: null,
        setAttribute(name: string, value: string) {
          node.attributes.set(name, value)
        },
        getAttribute(name: string) {
          return node.attributes.get(name) ?? null
        },
        addEventListener(type: string, handler: (event: unknown) => void) {
          const list = listeners.get(type) ?? []
          list.push(handler)
          listeners.set(type, list)
        },
        removeEventListener(type: string, handler: (event: unknown) => void) {
          listeners.set(type, (listeners.get(type) ?? []).filter((entry) => entry !== handler))
        },
        remove() {
          if (node.parentNode) node.parentNode.removeChild(node)
        },
        fire(type: string) {
          if (typeof node[type] === "function") node[type]({ target: node, type })
          for (const handler of [...(listeners.get(type) ?? [])]) handler({ target: node, type })
        },
      }
      created.push(node)
      return node
    },
  }
  return { doc, head, created }
}

async function freshModule(tag: string) {
  const url = new URL(`../../src/web/public/view-css.js?${tag}`, import.meta.url).href
  return (await import(url)) as { ensureViewCss: (name: string) => Promise<void> }
}

function installDoc(doc: unknown) {
  ;(globalThis as Record<string, unknown>).document = doc
}

test("a source page that already links every view sheet needs no extra request", async () => {
  const { doc, created } = makeDoc({
    links: ["/styles.css", "/work.css", "/memory.css", "/settings.css", "/model-providers.css", "/triggers.css"],
  })
  installDoc(doc)
  try {
    const { ensureViewCss } = await freshModule("source")
    const first = ensureViewCss("work")
    assert.equal(ensureViewCss("work"), first, "the resolved promise is cached per view")
    await first
    assert.equal(created.length, 0, "no link is injected when the source stylesheets are already present")
  } finally {
    delete (globalThis as Record<string, unknown>).document
  }
})

test("a view sheet is injected once, carries the build version, and resolves on load", async () => {
  const { doc, head, created } = makeDoc({ build: "abc123" })
  installDoc(doc)
  try {
    const { ensureViewCss } = await freshModule("insert")
    const first = ensureViewCss("focus")
    const second = ensureViewCss("focus")
    assert.equal(second, first, "a second request shares the in-flight promise")
    assert.equal(created.length, 1, "only one link is created for the view")
    const link = created[0]
    assert.equal(head.children.length, 1)
    assert.equal(link.getAttribute("rel"), "stylesheet")
    assert.equal(link.getAttribute("href"), "/view-focus.css?v=abc123")
    assert.equal(link.getAttribute("data-view-css"), "focus")
    link.fire("load")
    await first
    assert.equal(ensureViewCss("focus"), first, "the loaded promise stays cached")
    assert.equal(created.length, 1, "a loaded view never inserts another link")
  } finally {
    delete (globalThis as Record<string, unknown>).document
  }
})

test("a failed view sheet rejects, removes its link and can be retried", async () => {
  const { doc, head, created } = makeDoc()
  installDoc(doc)
  try {
    const { ensureViewCss } = await freshModule("retry")
    const failed = ensureViewCss("observe")
    assert.equal(created[0].getAttribute("href"), "/view-observe.css")
    created[0].fire("error")
    await assert.rejects(failed, /view-observe\.css/)
    assert.equal(head.children.length, 0, "the failed link leaves the head")
    const retried = ensureViewCss("observe")
    assert.notEqual(retried, failed, "a failed promise is not cached")
    assert.equal(created.length, 2, "the retry creates a fresh link")
    created[1].fire("load")
    await retried
    assert.equal(head.children.length, 1)
  } finally {
    delete (globalThis as Record<string, unknown>).document
  }
})

test("an unknown view name rejects without touching the document", async () => {
  const { doc, created } = makeDoc()
  installDoc(doc)
  try {
    const { ensureViewCss } = await freshModule("unknown")
    await assert.rejects(ensureViewCss("nothing"), /unknown view stylesheet/)
    assert.equal(created.length, 0)
  } finally {
    delete (globalThis as Record<string, unknown>).document
  }
})
