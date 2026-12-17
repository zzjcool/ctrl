function hostFixedRange(rangeKey) {
  return rangeKey === "today" || rangeKey === "7d" || rangeKey === "30d"
}

function hostPointOf(view) {
  return {
    at: view === null ? null : view.at,
    cpu: view === null ? null : view.cpuPercent,
    memoryUsed: view === null ? null : view.memoryUsed,
    memoryTotal: view === null ? null : view.memoryTotal,
    rx: view === null ? null : view.rx,
    tx: view === null ? null : view.tx,
  }
}

function pointMs(point) {
  if (point === null || point === undefined) return Number.NaN
  return Date.parse(String(point.at ?? ""))
}

function calendarBucketMs(trend) {
  if (!hostFixedRange(trend.range)) return null
  if (trend.window === null || trend.window === undefined || trend.windowRange !== trend.range) return null
  const bucketMs = Number(trend.bucketMs)
  return Number.isFinite(bucketMs) && bucketMs > 0 ? bucketMs : null
}

function updateCalendarPoint(trend, point, capacity) {
  const bucketMs = calendarBucketMs(trend)
  if (bucketMs === null) return false
  if (point.at === null) {
    const last = trend.points[trend.points.length - 1]
    if (last === undefined || last === null) return true
    trend.points[trend.points.length - 1] = { at: last.at, cpu: null, memoryUsed: null, memoryTotal: null, rx: null, tx: null }
    return true
  }
  const atMs = Date.parse(String(point.at))
  if (!Number.isFinite(atMs)) return true
  const bucketTs = trend.window.from + Math.floor((atMs - trend.window.from) / bucketMs) * bucketMs
  if (bucketTs < trend.window.from || bucketTs >= trend.window.to) return true
  const last = trend.points[trend.points.length - 1]
  const lastMs = pointMs(last)
  if (lastMs === bucketTs) {
    trend.points[trend.points.length - 1] = { ...last, at: new Date(bucketTs).toISOString(), cpu: point.cpu, memoryUsed: point.memoryUsed, memoryTotal: point.memoryTotal, rx: point.rx, tx: point.tx }
    return true
  }
  if (!Number.isFinite(lastMs) || bucketTs > lastMs) {
    trend.points.push({ ...point, at: new Date(bucketTs).toISOString() })
    while (trend.points.length > capacity) trend.points.shift()
  }
  return true
}

function pushHostPointInto(trend, view, capacity) {
  const point = hostPointOf(view)
  if (updateCalendarPoint(trend, point, capacity)) return trend.points
  if (point.at !== null) {
    for (const existing of trend.points) {
      if (existing !== null && existing !== undefined && existing.at === point.at) return trend.points
    }
  }
  trend.points.push(point)
  while (trend.points.length > capacity) trend.points.shift()
  return trend.points
}

function mergeHostPointsInto(trend, points, capacity) {
  const seen = new Set()
  const merged = []
  for (const point of [...trend.points, ...points]) {
    const key = point.at === null ? null : point.at
    if (key !== null && seen.has(key)) continue
    if (key !== null) seen.add(key)
    merged.push(point)
  }
  merged.sort((left, right) => {
    if (left.at === null) return 1
    if (right.at === null) return -1
    if (left.at === right.at) return 0
    return left.at < right.at ? -1 : 1
  })
  trend.points = merged.slice(-capacity)
  return trend.points
}

export {
  hostFixedRange,
  hostPointOf,
  pushHostPointInto,
  mergeHostPointsInto,
}
