export interface OverlayPage {
  devtools: {
    send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
  }
  sessionId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export async function waitRailState(page: OverlayPage, open: boolean): Promise<void> {
  await page.waitFor(`document.documentElement.getAttribute('data-rail-open') === '${open ? "true" : "false"}'`)
  await sleep(340)
}

export async function expandRail(page: OverlayPage): Promise<void> {
  await page.evaluate(`(() => { document.getElementById('rail-expand').click(); return true })()`)
  await waitRailState(page, true)
}

export async function collapseRail(page: OverlayPage): Promise<void> {
  await page.evaluate(`(() => { document.getElementById('rail-collapse').click(); return true })()`)
  await waitRailState(page, false)
}

export async function sampleOverlayFrames(page: OverlayPage, action: "open" | "close"): Promise<Array<Record<string, any>>> {
  return await page.evaluate<Array<Record<string, any>>>(`new Promise((resolve) => {
    const aside = document.getElementById('aside')
    const work = document.getElementById('work')
    const pageEl = document.getElementById('page')
    const frames = []
    const start = performance.now()
    const take = () => {
      const a = aside.getBoundingClientRect()
      const w = work.getBoundingClientRect()
      frames.push({
        t: Math.round(performance.now() - start),
        asideW: Math.round(a.width * 10) / 10,
        asideX: Math.round(a.x),
        workW: Math.round(w.width * 10) / 10,
        workX: Math.round(w.x),
        cols: getComputedStyle(pageEl).gridTemplateColumns,
        open: document.documentElement.getAttribute('data-rail-open'),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      })
    }
    take()
    document.getElementById(${JSON.stringify(action === "open" ? "rail-expand" : "rail-collapse")}).click()
    const tick = () => {
      take()
      if (performance.now() - start < 700) requestAnimationFrame(tick)
      else resolve(frames)
    }
    requestAnimationFrame(tick)
  })`)
}

export async function pressKey(page: OverlayPage, key: string, code: string, virtualKeyCode: number): Promise<void> {
  const base = { key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode }
  await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyDown" }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, page.sessionId)
  await sleep(120)
}

export async function clickAt(page: OverlayPage, x: number, y: number): Promise<void> {
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }, page.sessionId)
  await sleep(120)
}
