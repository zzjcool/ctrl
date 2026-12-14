# 026 — 机器曲线由服务端采，不由画它的页面采

观测页的三条线（CPU / 内存 / 网络）原来是页面打开的瞬间才开始每秒拉一次 `/api/host`，
历史只活在那一个标签页的数组里（`observe-host.js` 的 `hostTrend`，60 个点）。三处后果
都是从截图里读出来的，不是猜的：

- 打开时只有一个点，要等 60 秒才满；用户看到的「CPU 突然抬升」其实是页面打开的时刻，
  机器并没在那时开始忙。
- 切页、点同一条菜单、标签页隐藏再回来都会清空数组，历史全丢。
- 三个标签页各采各的，同一台机器能看到三条不同的线。

所以采样搬到服务端：`startBackgroundLoops` 在服务起监听之后调 `startHostSampling()`
（`background-loops.ts`），停止时 `stopHostSampler()` 一并清空。采样器每秒往
`createHostRing(3600)` 里压一个点——1 小时 × 1 秒，内存里，不写库不写文件。页面打开先
`GET /api/host/history`，把已有历史铺满 60 点的窗口，再接着每秒追加 `?since=<它手上最新的
at>` 补齐断档（`observe-host.js` 的 `loadHostHistory` / `mergeHostPoints`）。

几条边界是刻意的：

- **重启即清空**：`stopHostSampler()` 清 ring，新进程从开机那一个点开始。页面显示的是空
  曲线（`没有采样` / 短线段），不是错误——ring 空和读不到是两件事。
- **窗口仍是 60 点**：ring 存一小时是为了重连时补断档和未来的缩放，不是把 3600 个点塞进
  72px 的图里。标题里的「近 60 秒」没有被改口径。
- **失败仍是断点**：读失败压 `at: null` 的占位，`spanGaps: false` 画出断开，绝不画 0。
- **一个坑**：`mergeHostPoints` 收的是 point（键 `cpu`），不是 view（键 `cpuPercent`）。
  第一次实现把 view 直接塞进 `hostTrend.points`，内存和网络因为键名碰巧相同照常出线，
  只有 CPU 整条空——正是「打开即满屏」的截图把它照出来的。单测补了三个键的断言。
