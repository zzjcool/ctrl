# 028 — A line outlives the card that shows it, and one point says so

The observe page sometimes showed the three machine readings with their values, their
unit and the 收/发 legend, but no grid and no line at all — not a line that is hard to
see, an empty plot. Reproduced in a real browser, not read off the code.

## The state, measured

With the page loaded and 观测 opened for the first time, this sequence is enough:
`/api/v1/observe` answers before the first `/api/v1/host`. Delaying the first host
response by 900 ms (a fetch wrapper in the page, nothing else changed) gives, six
seconds later, on all three metric cards:

- `Chart.getChart(canvas) === null` — no chart was ever constructed;
- canvas bitmap `300×150` (the canvas default; Chart.js never sized it), CSS box
  `363×64` — so the width was measurable and not zero;
- `getImageData` alpha bytes all zero, `ink = 0` — no grid either, because the grid is
  a Chart.js plugin and needs an instance;
- the values are live (`CPU 14.1`, history `60` points in `hostTrend`), and the page
  reported no JS error. Not an empty history, not a thrown-and-swallowed exception.

The mutation log of `#observe-host-machine` from the same run names the window:

1. `8273 ms` — three `.observe-metric` nodes added (startHostLive → mountHostMetrics);
   in the same tick they are removed and one `.skeleton-lines` is added
   (`renderObserveLoading` → `fillObserveSkeleton`);
2. `~8340 ms` — `/api/v1/observe` lands, `renderObserve` runs `flushCharts()` while the
   card still holds the skeleton;
3. `9171 ms` — the delayed `/api/v1/host` lands, `mountHostMetrics` puts the same three
   nodes back: values appear, the canvases stay blank. A theme change (which calls
   `retint`, i.e. the full `chartHosts` enumeration) redraws the two observe charts and
   none of the three host lines, proving their entries were deleted, not merely unpainted.

## The trigger, machine-checkable

The page is opened on 观测 (or reloaded there) and, when `flushCharts()` runs, the host
card is detached:

```js
document.querySelectorAll("#observe-host-machine .observe-metric").length === 0 &&
document.querySelectorAll("#observe-host-machine .skeleton-lines").length > 0
```

Equivalently: the first `/api/v1/observe` response of the page precedes the first
`/api/v1/host` response. `/api/v1/host` is normally the cheaper call (4 ms vs 36 ms in
the healthy run), so this is a race: it is won by the skeleton on a cold first host read
or a fast observe read, which is why the page was broken only "sometimes".

## Why the line was lost, and what now holds

`flushCharts()` treated "not in the document right now" as "gone": it deleted the host
lines' `chartHosts` entries (`if (connected(host)) continue; chartHosts.delete(host)`).
The re-mount then re-appended nodes no entry pointed at, and `refreshChart` returned on
a missing entry forever. Three rules now say otherwise:

- The loading skeleton never covers the live host card. It is not part of the observe
  snapshot and already renders its own dashes; `OBSERVE_SKELETON_ROWS` no longer lists
  `observeHostMachine`.
- A line is owned by its block, not by its momentary place in the document. Trend lines
  are `persistent`: `dropChart` may destroy the canvas, but the entry stays, and
  `refreshChart` queues a redraw once the block is connected again and the library is
  ready. Blocks that are genuinely replaced (a re-rendered observe chart) are still
  collected.
- Fewer than two readings is a stated state, not an empty box. `0` readings is `empty`
  (`没有采样`, plot hidden); exactly `1` is `thin` — the point is drawn as a dot
  (`pointRadius: 2`) and one sentence says `只有一个采样点，曲线要两个点才成形`. The plot is
  hidden only for `empty`, so the thin state still shows the grid and the dot.

`chartLibrary()` now remembers the tuned `Chart` class (`chartReady`); a chart that
never obtained an instance redraws on the next tick only when the library exists, so a
missing library stays `missing` and is not re-queued every second. When it is the
library that failed, `markMissing` overwrites a trend's `thin`/`empty` sentence with
the library message instead of leaving two notes to disagree.

## Verification

The race above, reproduced with a 900 ms host delay, after the change: 5 chart
constructions (3 host lines + 2 observe charts), each metric canvas `363×64`, ink
2426/2245/3815, `state=drawn`, `Chart.getChart` an instance. Server restart and open
within 300 ms: `没有采样` immediately, then a filled 60-point window within a second; a
delayed history read leaves the `thin` dot + sentence until the second point. Leaving
for focus and coming back, and hiding/returning a tab (`visibilitychange`), both keep
the lines (`points=60`, ink non-zero, instances present). Empty → data recovers from
`display:none` back to a sized, drawn canvas.
