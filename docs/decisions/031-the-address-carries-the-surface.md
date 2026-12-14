# 031 — The address carries the surface

刷新后回到菜单，是这一栏最常被抱怨的一件事：打开 focus 详情，按 F5，详情没了，列表也没了。
不是渲染丢了状态，而是这份状态从来没有第二个存放的地方——`work.js` 的 `shownWork`、
`detailName` 是模块变量，页面与详情只是 DOM 上的 `hidden`；重载一次，两者一起归零。

能同时满足「刷新后留在原处」「前进/后退可用」「把链接发给另一个标签页」的只有一个位置：
地址栏。`sessionStorage` 能把前两条里的第一条做到，但发不出去；`history.state` 能撑住刷新
与前进后退，却仍然没有可分享的地址。所以「加 URL 路由」这个判断是对的，需要修正的只是
**哪一种 URL**。

## 为什么是 hash，而不是路径

路径路由在 ctrl 里要同时改三处服务端行为，而每一处都有自己的理由：

1. 静态服务是纯文件系统映射，未知路径就是 404，没有 SPA fallback
   （`src/server/http.ts:321` 只把 `/` 映射到 `index.html`；`:345-347` 不是文件就
   `sendText(404, "not found")`）。
2. 这个 404 被两条测试双向钉住（`tests/unit/static-errno.test.ts:85-92`、
   `tests/unit/static-symlink.test.ts:91-96`），而它存在的理由是真实的：一次把
   EACCES/ELOOP 说成「路径敲错了」的教训之后，errno 才被分开处理。
3. 更硬的一处是门禁：`PUBLIC_PATHS` 之外的一切都要 token，锁定时回的是 JSON 401 而不是页面
   （`src/server/server.ts:1498-1505`，`src/server/auth.ts:236-247`）。路径深链在锁定时根本
   到不了应用，而 `/` 是白名单里的，并且已经会渲染解锁层。

hash 把请求留在 `/` 上，于是深链天然拿到应用、拿到解锁层，解锁后的整页 reload 也不改变
地址——「解锁后丢失目标」这一类 bug 在这个形状里不存在，不需要额外的续跑代码。

## 一个形状，一个面

`#/<page>` 与 `#/<page>/<id>`，五个页面共用同一套形状。手机与 PC 用的是同一个地址：390 宽
落到上拉抽屉里逐级进入，1280 宽落到侧栏 + 中栏。路由只驱动本来就唯一的那套导航
（`work.js` 的 `openWork`/`openDetail`），没有新增浮层，`#focus-note` / `#worker-note` 是页面
内的一行 `role="status"`，不是弹窗。

## 一次移动只写一条历史

详情切页面时，`openWork` 会先关掉旧详情——如果每一步都写地址，一次点击就变成两条历史。
所以写地址的动作被 `holdAddress()` 罩住（`src/web/public/work.js:79`）：内部关闭不写，外层移动
结束才写一次，且只有读者自己的移动是 `pushState`（`work.js:102`）。URL 回放一律
`replaceState`（`src/web/public/router.js:58`），所以后退/前进只会重放，不会长出新的条目。
回放时同样不重复弹旧地址：`hashchange` 与 `popstate` 走同一个 `applyAddress`。

## 找不到的 id

一个不在列表里的 id 不是错误页，而是一个明确降级：回到列表，并在页面上留一行话
（`router.js:95`）。只有列表确实读到过、且这个 id 不在其中时才降级；如果这次的 focus 读
取本身失败了，地址原样留着，下次刷新还有机会回去。深链回放排在解锁判断之后
（`src/web/public/app.js:856`、`:877`），锁定时既不回放、也不改写地址。

## 没有跟着改的

展开的组（`state.focusCollapsed`、`expandedFocusJobs`）和列表滚动位置仍然不跨刷新保存——
它们今天也不保存，这次只是把「面」和「详情」补上，所以刷新后的处境只会更好、不会更差。
把这两项塞进地址会让 URL 变成长串状态、且不能再手写，属于另一个决定。

工作头标题仍打印详情 id（`openDetail` 一直把 id 当标题传入），这次没有改动。
