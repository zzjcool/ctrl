import {
  attrValue,
  clearChildren,
  findScrollParent,
  getStyleValue,
  insertNode,
  isAttached,
  isListTag,
  listTagFor,
  measureGap,
  measureHeight,
  measureRect,
  nodeContains,
  orderDesired,
  px,
  removeAttr,
  removeNode,
  sameNodes,
  setAttr,
  setStyle,
  toggleClass,
  appendNode,
} from "./virtual-dom.js"
import { buildLayout, clamp, DEFAULT_ESTIMATE, DEFAULT_OVERSCAN, finite, indexAt, rangeFor, resolveOverscan } from "./virtual-geometry.js"

const DEFAULT_THRESHOLD = 40
const MAX_PASSES = 4
const EPSILON = 0.5
const MIN_HEIGHT = 1

export { buildLayout, rangeFor, findScrollParent, DEFAULT_THRESHOLD, DEFAULT_OVERSCAN, DEFAULT_ESTIMATE }

function isSpacerNode(node) {
  if (!node) return false
  if (node.dataset && node.dataset.virtualListSpacer === "1") return true
  return typeof node.className === "string" && node.className.split(/\s+/).includes("virtual-list-spacer")
}

export class VirtualList {
  constructor(options) {
    const opts = options && typeof options === "object" ? options : {}
    this.doc = opts.doc || (typeof document !== "undefined" ? document : null)
    this.win = opts.win || (this.doc && this.doc.defaultView) || (typeof window !== "undefined" ? window : null)
    this.host = opts.host || null
    this.scrollerOption = opts.scroller || null
    this.threshold = Math.max(1, Math.floor(finite(opts.threshold, DEFAULT_THRESHOLD)))
    this.overscan = opts.overscan === undefined ? DEFAULT_OVERSCAN : opts.overscan
    this.estimateHeight = opts.estimateHeight === undefined ? DEFAULT_ESTIMATE : opts.estimateHeight
    this.keyOf = typeof opts.keyOf === "function" ? opts.keyOf : (item, index) => String(index)
    this.renderItem = typeof opts.renderItem === "function" ? opts.renderItem : () => null
    this.updateItem = typeof opts.updateItem === "function" ? opts.updateItem : null
    this.keepMounted = typeof opts.keepMounted === "function" ? opts.keepMounted : null
    this.gapOverride = null
    if (Number.isFinite(opts.gap)) this.gapOverride = opts.gap
    this.getActive = typeof opts.activeElement === "function" ? opts.activeElement : () => (this.doc ? this.doc.activeElement : null)
    this.ResizeObserverCtor = opts.ResizeObserver || (this.win && this.win.ResizeObserver) || (typeof ResizeObserver !== "undefined" ? ResizeObserver : null)
    this.aria = opts.aria !== false
    this.role = typeof opts.role === "string" ? opts.role : ""
    this.isActive = typeof opts.isActive === "function" ? opts.isActive : null
    this.items = []
    this.keys = []
    this.indexByKey = new Map()
    this.heights = []
    this.estimates = new Map()
    this.heightCache = new Map()
    this.layout = buildLayout([], 0)
    this.rendered = new Map()
    this.spacers = []
    this.anchor = null
    this.direction = 0
    this.lastScrollTop = 0
    this.itemEpoch = 0
    this.plainEpoch = -1
    this.virtualized = false
    this.plain = true
    this.painted = false
    this.destroyed = false
    this.frame = 0
    this.scroller = null
    this.gap = 0
    this.widthDirty = false
    this.lastWidth = 0
    this.hostVisible = null
    this.lastHostHeight = null
    this.scrollDirty = false
    this.stickBottom = false
    this.pendingReset = false
    this.pendingGeometry = false
    this.anchorCaptured = false
    this.observer = null
    this.scrollHandler = () => this.onScroll()
    this.windowHandler = () => this.onWindowResize()
    this.resizeHandler = (entries) => this.onResize(entries)
    this.visualHandler = () => this.onWindowResize()
    this.ensureObserver()
    this.attachWindow()
    this.bindScroller()
  }

  attachWindow() {
    if (this.win && typeof this.win.addEventListener === "function") {
      this.win.addEventListener("resize", this.windowHandler, { passive: true })
    }
    const viewport = this.win && this.win.visualViewport
    if (viewport && typeof viewport.addEventListener === "function") {
      viewport.addEventListener("resize", this.visualHandler, { passive: true })
    }
  }

  ensureObserver() {
    if (this.observer !== null || !this.ResizeObserverCtor) return
    try {
      this.observer = new this.ResizeObserverCtor((entries) => this.resizeHandler(entries))
    } catch {
      this.observer = null
    }
  }

  observe(target) {
    if (!this.observer || !target) return
    try {
      this.observer.observe(target)
    } catch {}
  }

  unobserve(target) {
    if (!this.observer || !target) return
    try {
      this.observer.unobserve(target)
    } catch {}
  }

  resolveScroller() {
    if (typeof this.scrollerOption === "function") {
      try {
        return this.scrollerOption(this.host) || null
      } catch {
        return null
      }
    }
    if (this.scrollerOption) return this.scrollerOption
    return findScrollParent(this.host, this.win)
  }

  bindScroller() {
    const next = this.resolveScroller()
    if (next === this.scroller) return
    if (this.scroller && typeof this.scroller.removeEventListener === "function") {
      this.scroller.removeEventListener("scroll", this.scrollHandler)
      this.unobserve(this.scroller)
    }
    this.scroller = next
    if (next && typeof next.addEventListener === "function") {
      next.addEventListener("scroll", this.scrollHandler, { passive: true })
      this.observe(next)
    }
  }

  estimateOf(item, index, key) {
    const cached = this.estimates.get(key)
    if (cached !== undefined) return cached
    const raw = typeof this.estimateHeight === "function" ? this.estimateHeight(item, index) : this.estimateHeight
    const height = Math.max(MIN_HEIGHT, finite(raw, DEFAULT_ESTIMATE))
    this.estimates.set(key, height)
    return height
  }

  rebuildHeights() {
    this.heights = this.keys.map((key, index) => {
      const measured = this.heightCache.get(key)
      return measured !== undefined ? measured : this.estimateOf(this.items[index], index, key)
    })
    this.layout = buildLayout(this.heights, this.gap)
  }

  setItems(items, reset) {
    const next = Array.isArray(items) ? items : []
    if (reset) {
      this.heightCache.clear()
      this.estimates.clear()
      this.anchor = null
    }
    const keys = []
    const seen = new Map()
    for (let index = 0; index < next.length; index += 1) {
      let key = String(this.keyOf(next[index], index) ?? index)
      const repeats = seen.get(key) || 0
      seen.set(key, repeats + 1)
      if (repeats > 0) key = `${key}#${index}`
      keys.push(key)
    }
    const active = new Set(keys)
    for (const key of Array.from(this.heightCache.keys())) if (!active.has(key)) this.heightCache.delete(key)
    for (const key of Array.from(this.estimates.keys())) if (!active.has(key)) this.estimates.delete(key)
    this.items = next
    this.keys = keys
    this.indexByKey = new Map(keys.map((key, index) => [key, index]))
    this.itemEpoch += 1
    this.pendingGeometry = !reset
    this.rebuildHeights()
  }

  sync(items, options) {
    if (this.destroyed) return
    const opts = options && typeof options === "object" ? options : {}
    if (this.virtualized) {
      this.anchor = this.currentAnchor()
      this.anchorCaptured = true
    }
    const reset = opts.reset === true
    if (reset) {
      this.pendingReset = true
      this.anchor = null
      this.anchorCaptured = false
    }
    this.setItems(items, reset)
    if (opts.immediate === true || this.painted !== true) this.flush()
    else this.schedule()
  }

  reset(items) {
    this.sync(items, { reset: true, immediate: true })
  }

  append(items, options) {
    this.sync(this.items.concat(Array.isArray(items) ? items : []), options)
  }

  refresh(options) {
    if (this.destroyed) return
    const opts = options && typeof options === "object" ? options : {}
    if (opts.immediate === true) this.flush()
    else this.schedule()
  }

  schedule() {
    if (this.destroyed || this.frame) return
    const raf = this.win && typeof this.win.requestAnimationFrame === "function" ? this.win.requestAnimationFrame.bind(this.win) : null
    if (raf === null) {
      this.frame = -1
      return
    }
    this.frame = raf(() => {
      this.frame = 0
      this.flush()
    })
  }

  cancelFrame() {
    if (this.frame > 0 && this.win && typeof this.win.cancelAnimationFrame === "function") {
      this.win.cancelAnimationFrame(this.frame)
    }
    this.frame = 0
  }

  onScroll() {
    if (this.destroyed || !this.scroller) return
    const top = finite(this.scroller.scrollTop, 0)
    if (top === this.lastScrollTop && !this.scrollDirty) return
    const delta = top - this.lastScrollTop
    if (delta !== 0) this.direction = delta > 0 ? 1 : -1
    this.lastScrollTop = top
    this.scrollDirty = true
    this.anchorCaptured = false
    this.schedule()
  }

  onWindowResize() {
    if (this.destroyed) return
    this.widthDirty = true
    this.schedule()
  }

  syncWidth() {
    if (!this.scroller) return false
    const rect = measureRect(this.scroller)
    const width = finite(this.scroller.clientWidth, 0) || rect.width
    if (width <= 0) return false
    this.widthDirty = false
    if (this.lastWidth > 0 && Math.abs(width - this.lastWidth) > 1) {
      this.lastWidth = width
      this.heightCache.clear()
      this.estimates.clear()
      this.rebuildHeights()
      return true
    }
    this.lastWidth = width
    return false
  }

  onResize(entries) {
    if (this.destroyed) return
    const list = Array.isArray(entries) ? entries : []
    let need = false
    let geometry = false
    for (const entry of list) {
      const target = entry && entry.target
      if (!target) continue
      if (target === this.scroller) {
        const width = finite(this.scroller.clientWidth, 0) || measureRect(target).width
        if (this.lastWidth > 0 && width > 0 && Math.abs(width - this.lastWidth) > 1) this.widthDirty = true
        need = true
        continue
      }
      if (target === this.host) {
        const rect = measureRect(target)
        const height = finite(target.clientHeight, 0) || rect.height
        if (height > 0 && this.hostVisible === false) need = true
        if (height <= 0 && this.hostVisible === true) need = true
        if (this.lastHostHeight === 0 && height > 0) need = true
        this.hostVisible = height > 0
        this.lastHostHeight = height
        continue
      }
      const found = this.findRenderedNode(target)
      if (!found) continue
      const height = measureHeight(target)
      if (height > 0 && Math.abs(height - finite(this.heights[found.index], height)) > EPSILON) {
        this.heightCache.set(found.key, height)
        this.heights[found.index] = height
        geometry = true
        need = true
        this.pendingGeometry = true
      }
    }
    if (geometry) this.layout = buildLayout(this.heights, this.gap)
    if (need) this.schedule()
  }

  findRenderedNode(node) {
    for (const [key, entry] of this.rendered) if (entry.node === node) return { key, ...entry }
    for (const [key, entry] of this.rendered) if (nodeContains(entry.node, node)) return { key, ...entry }
    return null
  }

  canVirtualize() {
    if (!this.host || this.items.length <= this.threshold) return false
    if (typeof this.host.getBoundingClientRect !== "function") return false
    const scroller = this.scroller
    if (!scroller) return false
    const rect = measureRect(scroller)
    const height = finite(scroller.clientHeight, 0) || rect.height
    const width = finite(scroller.clientWidth, 0) || rect.width
    if (height <= 0 && width <= 0) return false
    return typeof scroller.scrollTop === "number"
  }

  enterVirtual() {
    if (this.virtualized) return
    this.virtualized = true
    this.plain = false
    this.gap = this.gapOverride !== null ? this.gapOverride : measureGap(this.win, this.host, null)
    this.savedGap = getStyleValue(this.host, "gap")
    this.savedOverflowAnchor = getStyleValue(this.host, "overflow-anchor")
    toggleClass(this.host, "is-virtualized", true)
    setStyle(this.host, "gap", "0")
    setStyle(this.host, "overflow-anchor", "none")
    if (this.role && attrValue(this.host, "role") === null) {
      setAttr(this.host, "role", this.role)
      this.roleAdded = true
    }
    this.rendered.clear()
    this.spacers = []
    this.plainEpoch = -1
    this.observe(this.host)
    this.rebuildHeights()
  }

  leaveVirtual(removeSpacers) {
    if (!this.virtualized) return
    this.virtualized = false
    this.unobserve(this.host)
    if (this.scroller) this.unobserve(this.scroller)
    for (const entry of this.rendered.values()) {
      this.unobserve(entry.node)
      if (entry.ariaSet) {
        removeAttr(entry.node, "aria-posinset")
        removeAttr(entry.node, "aria-setsize")
      }
    }
    this.rendered.clear()
    for (const spacer of this.spacers) this.unobserve(spacer)
    if (removeSpacers !== false) {
      for (const spacer of this.spacers) removeNode(spacer)
    }
    this.spacers = []
    toggleClass(this.host, "is-virtualized", false)
    setStyle(this.host, "gap", this.savedGap || "")
    setStyle(this.host, "overflow-anchor", this.savedOverflowAnchor || "")
    if (this.roleAdded) {
      removeAttr(this.host, "role")
      this.roleAdded = false
    }
  }

  renderPlain() {
    const changed = this.plain !== true || this.plainEpoch !== this.itemEpoch
    this.leaveVirtual(true)
    this.plain = true
    this.observe(this.scroller)
    this.observe(this.host)
    if (!changed) return
    clearChildren(this.host)
    for (let index = 0; index < this.items.length; index += 1) {
      const node = this.renderItem(this.items[index], index, this.keys[index])
      if (node) appendNode(this.host, node)
    }
    this.plainEpoch = this.itemEpoch
    this.painted = true
  }

  viewport() {
    const scroller = this.scroller
    const scrollTop = finite(scroller && scroller.scrollTop, 0)
    const srect = measureRect(scroller)
    const hrect = measureRect(this.host)
    const hostTop = hrect.top - srect.top + scrollTop
    const clientHeight = finite(scroller && scroller.clientHeight, 0) || srect.height
    const startPx = scrollTop - hostTop
    return { scrollTop, hostTop, clientHeight, startPx, endPx: startPx + clientHeight }
  }

  currentAnchor() {
    if (!this.keys.length) return null
    const view = this.viewport()
    const index = indexAt(this.layout.offsets, view.startPx, this.keys.length)
    return { key: this.keys[index], index, delta: view.startPx - this.layout.offsets[index] }
  }

  averageHeight() {
    if (!this.heights.length) return DEFAULT_ESTIMATE
    let sum = 0
    for (const height of this.heights) sum += finite(height, DEFAULT_ESTIMATE)
    return sum / this.heights.length + this.gap
  }

  protectedIndices() {
    const active = this.getActive()
    const out = new Set()
    for (const entry of this.rendered.values()) {
      const index = this.indexByKey.get(entry.key)
      if (index === undefined) continue
      if (active && nodeContains(entry.node, active)) out.add(index)
      else if (this.keepMounted && this.keepMounted(this.items[index], index, entry.key)) out.add(index)
    }
    return out
  }

  desiredIndices(view) {
    const count = this.items.length
    const base = rangeFor(this.layout.offsets, view.startPx, view.endPx)
    const info = {
      viewportHeight: view.clientHeight,
      averageHeight: this.averageHeight(),
      start: base.start,
      end: base.end,
      startIndex: base.start,
      endIndex: base.end,
      direction: this.direction,
      scrollTop: view.scrollTop,
    }
    const range = resolveOverscan(this.overscan, info, count)
    const set = new Set()
    for (let index = range.start; index < range.end; index += 1) set.add(index)
    for (const index of this.protectedIndices()) if (index >= 0 && index < count) set.add(index)
    return Array.from(set).sort((left, right) => left - right)
  }

  itemNodeFor(index, key) {
    const item = this.items[index]
    const existing = this.rendered.get(key)
    if (existing && existing.node && existing.itemEpoch === this.itemEpoch && existing.item === item && existing.index === index) return existing
    if (existing && existing.node && this.updateItem) {
      this.updateItem(existing.node, item, index, key)
      return { key, index, item, itemEpoch: this.itemEpoch, node: existing.node, ariaSet: existing.ariaSet }
    }
    return { key, index, item, itemEpoch: this.itemEpoch, node: this.renderItem(item, index, key), ariaSet: false }
  }

  makeSpacer(tag, height, reusable) {
    let spacer = reusable || null
    if (!spacer && this.doc && typeof this.doc.createElement === "function") spacer = this.doc.createElement(tag)
    if (!spacer) return null
    if (typeof spacer.className === "string" || spacer.className === "") spacer.className = "virtual-list-spacer"
    else toggleClass(spacer, "virtual-list-spacer", true)
    setAttr(spacer, "aria-hidden", "true")
    setAttr(spacer, "role", "presentation")
    if (spacer.dataset) spacer.dataset.virtualListSpacer = "1"
    setStyle(spacer, "height", px(height))
    return spacer
  }

  buildSequence(indices) {
    const sequence = []
    const offsets = this.layout.offsets
    const heights = this.heights
    let previous = -1
    for (const index of indices) {
      const start = offsets[index]
      const prevEnd = previous < 0 ? 0 : offsets[previous] + finite(heights[previous], 0)
      const gap = start - prevEnd
      if (gap > EPSILON) sequence.push({ spacer: true, height: gap })
      sequence.push({ spacer: false, entry: this.itemNodeFor(index, this.keys[index]) })
      previous = index
    }
    const end = previous < 0 ? 0 : offsets[previous] + finite(heights[previous], 0)
    const tail = this.layout.total - end
    if (tail > EPSILON || sequence.length === 0) sequence.push({ spacer: true, height: Math.max(0, tail) })
    return sequence
  }

  reconcile(indices) {
    const active = this.getActive()
    const beforeChildren = Array.from(this.host.children || [])
    const oldSpacers = beforeChildren.filter(isSpacerNode)
    const beforeHeights = new Map(oldSpacers.map((spacer) => [spacer, getStyleValue(spacer, "height")]))
    const pool = oldSpacers.slice()
    const sequence = this.buildSequence(indices)
    const tag = listTagFor(this.host)
    const desired = []
    const newSpacers = []
    const protectedNodes = new Set()
    for (const part of sequence) {
      if (part.spacer) {
        const spacer = this.makeSpacer(tag, part.height, pool.shift())
        if (spacer) {
          desired.push(spacer)
          newSpacers.push(spacer)
        }
        continue
      }
      const entry = part.entry
      if (!entry || !entry.node) continue
      if (isAttached(entry.node, this.host) && active && nodeContains(entry.node, active)) protectedNodes.add(entry.node)
      if (this.aria && isListTag(this.host) && !entry.ariaSet) {
        setAttr(entry.node, "aria-posinset", entry.index + 1)
        setAttr(entry.node, "aria-setsize", this.items.length)
        entry.ariaSet = true
      }
      desired.push(entry.node)
    }
    for (const spacer of pool) removeNode(spacer)
    const keep = new Set(desired)
    for (const child of beforeChildren) if (!keep.has(child) && !protectedNodes.has(child)) removeNode(child)
    orderDesired(this.host, desired, protectedNodes)
    const nextRendered = new Map()
    for (const part of sequence) {
      if (!part.spacer && part.entry && part.entry.node && part.entry.itemEpoch === this.itemEpoch) nextRendered.set(part.entry.key, part.entry)
    }
    for (const entry of this.rendered.values()) if (!nextRendered.has(entry.key)) this.unobserve(entry.node)
    for (const entry of nextRendered.values()) this.observe(entry.node)
    this.rendered = nextRendered
    const newSpacerSet = new Set(newSpacers)
    for (const spacer of oldSpacers) if (!newSpacerSet.has(spacer)) this.unobserve(spacer)
    for (const spacer of newSpacers) this.observe(spacer)
    this.spacers = newSpacers
    const afterChildren = Array.from(this.host.children || [])
    if (!sameNodes(beforeChildren, afterChildren)) return true
    for (const [spacer, height] of beforeHeights) if (getStyleValue(spacer, "height") !== height) return true
    return false
  }

  measureRendered() {
    let changed = false
    for (const entry of this.rendered.values()) {
      const height = measureHeight(entry.node)
      if (height <= 0) continue
      const current = finite(this.heights[entry.index], 0)
      if (Math.abs(height - current) <= EPSILON) continue
      this.heights[entry.index] = height
      this.heightCache.set(entry.key, height)
      changed = true
    }
    if (changed) this.layout = buildLayout(this.heights, this.gap)
    return changed
  }

  applyAnchor() {
    if (!this.anchor || !this.scroller) return false
    const index = this.indexByKey.get(this.anchor.key)
    if (index === undefined) {
      this.anchor = this.currentAnchor()
      return false
    }
    const view = this.viewport()
    const change = this.layout.offsets[index] + this.anchor.delta - view.startPx
    if (Math.abs(change) <= EPSILON) return false
    this.scroller.scrollTop = Math.max(0, view.scrollTop + change)
    return true
  }

  atBottom() {
    const scroller = this.scroller
    if (!scroller) return false
    const height = finite(scroller.scrollHeight, 0)
    const client = finite(scroller.clientHeight, 0)
    if (height <= client + 1) return false
    return height - client - finite(scroller.scrollTop, 0) <= 2
  }

  virtualPass() {
    const view = this.viewport()
    const indices = this.desiredIndices(view)
    const beforeTop = finite(this.scroller.scrollTop, 0)
    const domChanged = this.reconcile(indices)
    const measured = this.measureRendered()
    const geometryChanged = measured || this.pendingGeometry
    this.pendingGeometry = false
    if (geometryChanged) {
      if (this.stickBottom) this.scroller.scrollTop = Math.max(0, finite(this.scroller.scrollHeight, 0) - finite(this.scroller.clientHeight, 0))
      else this.applyAnchor()
    }
    const after = finite(this.scroller.scrollTop, 0)
    return domChanged || geometryChanged || Math.abs(after - beforeTop) > EPSILON
  }

  flush() {
    if (this.destroyed || !this.host) return
    if (this.painted && this.host.isConnected === false) {
      this.destroy()
      return
    }
    if (this.isActive && !this.isActive()) {
      this.destroy()
      return
    }
    this.cancelFrame()
    this.bindScroller()
    if (!this.canVirtualize()) {
      this.renderPlain()
      this.painted = true
      return
    }
    const wasReset = this.pendingReset
    this.enterVirtual()
    if (this.syncWidth()) this.rebuildHeights()
    this.observe(this.scroller)
    this.stickBottom = !wasReset && this.atBottom()
    if (!this.anchorCaptured && (this.scrollDirty || wasReset || !this.anchor)) this.anchor = this.currentAnchor()
    this.anchorCaptured = false
    this.scrollDirty = false
    this.pendingReset = false
    let passes = 0
    let changed = true
    while (changed && passes < MAX_PASSES) {
      passes += 1
      changed = this.virtualPass()
    }
    this.anchor = this.currentAnchor()
    this.lastScrollTop = finite(this.scroller.scrollTop, 0)
    this.painted = true
  }

  scrollToIndex(index, align) {
    if (this.destroyed || !this.host) return
    const target = clamp(Math.floor(finite(index, 0)), 0, Math.max(0, this.items.length - 1))
    this.flush()
    if (!this.virtualized) {
      const node = this.host.children ? this.host.children[target] : null
      if (node && typeof node.scrollIntoView === "function") {
        try {
          node.scrollIntoView({ block: align === "center" ? "center" : align === "end" ? "end" : "start" })
        } catch {}
      }
      return
    }
    const mode = align === "center" || align === "end" || align === "auto" ? align : "start"
    for (let pass = 0; pass < 2; pass += 1) {
      const view = this.viewport()
      const height = finite(this.heights[target], DEFAULT_ESTIMATE)
      let top = this.layout.offsets[target]
      if (mode === "center") top += (height - view.clientHeight) / 2
      else if (mode === "end") top += height - view.clientHeight
      else if (mode === "auto") top = top < view.startPx ? top : top + height - view.clientHeight
      this.scroller.scrollTop = Math.max(0, view.scrollTop + top - view.startPx)
      this.anchor = null
      this.flush()
      const entry = this.rendered.get(this.keys[target])
      if (!entry || !entry.node) break
      const rect = measureRect(entry.node)
      const srect = measureRect(this.scroller)
      let diff = rect.top - srect.top
      if (mode === "center") diff = rect.top + rect.height / 2 - (srect.top + srect.height / 2)
      else if (mode === "end") diff = rect.top + rect.height - (srect.top + srect.height)
      else if (mode === "auto") diff = 0
      if (Math.abs(diff) <= EPSILON) break
      this.scroller.scrollTop = Math.max(0, finite(this.scroller.scrollTop, 0) + diff)
      this.anchor = null
      this.flush()
      break
    }
  }

  scrollToKey(key, align) {
    const index = this.indexByKey.get(String(key))
    if (index === undefined) return false
    this.scrollToIndex(index, align)
    return true
  }

  scrollToTop() {
    if (this.destroyed || !this.scroller) return
    this.anchor = null
    this.stickBottom = false
    this.scroller.scrollTop = 0
    this.lastScrollTop = 0
    this.scrollDirty = false
    this.flush()
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.cancelFrame()
    if (this.win && typeof this.win.removeEventListener === "function") {
      this.win.removeEventListener("resize", this.windowHandler)
    }
    const viewport = this.win && this.win.visualViewport
    if (viewport && typeof viewport.removeEventListener === "function") viewport.removeEventListener("resize", this.visualHandler)
    if (this.scroller && typeof this.scroller.removeEventListener === "function") {
      this.scroller.removeEventListener("scroll", this.scrollHandler)
    }
    if (this.observer && typeof this.observer.disconnect === "function") {
      try {
        this.observer.disconnect()
      } catch {}
    }
    this.observer = null
    this.leaveVirtual(true)
    for (const spacer of this.spacers) removeNode(spacer)
    this.spacers = []
    this.rendered.clear()
    this.items = []
    this.keys = []
    this.heightCache.clear()
    this.estimates.clear()
    this.scroller = null
  }

  stats() {
    let first = -1
    let last = -1
    for (const entry of this.rendered.values()) {
      if (first < 0 || entry.index < first) first = entry.index
      if (last < 0 || entry.index > last) last = entry.index
    }
    return {
      virtualized: this.virtualized,
      plain: this.plain,
      count: this.items.length,
      rendered: this.rendered.size,
      first,
      last,
      domNodes: this.host && this.host.children ? this.host.children.length : 0,
      totalHeight: this.layout.total,
      anchorKey: this.anchor ? this.anchor.key : null,
    }
  }
}

export function createVirtualList(options) {
  return new VirtualList(options)
}
