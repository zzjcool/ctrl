# Ctrl

<p align="center"><img src="src/web/public/social-preview.png" alt="ctrl — 线在这里，活干在别处。" width="640"></p>

> 写这个项目的时候，我键盘上的 Ctrl 键坏了。
> 所以我做了一个不用一直按着它的东西：**线在这里，活干在别处。**

一个持久的对话 agent：给它起个名字，它就一直活着，记得你们说过的所有事。
**它自己不下场干活**——需要翻代码、跑测试、改文件时，它派一个进程内的 `pi` worker
回来，再把结果讲给你。

```text
浏览器                 ctrl（本地，focus daemon 进程内）
┌──────────┐   HTTP   ┌──────────────────────────────────────────┐
│ 一个时间线 │ ───────► │ 官方 pi SDK + focus / in-process worker  │
│ 一直往下  │ ◄─────── │  append-only 日志 + 记忆 + job 输出落盘   │
└──────────┘          └──────────────────────────────────────────┘
```

## 安装

macOS 或 Linux，复制这一条。不需要 sudo。数据根默认是 `~/.ctrl`（可用 `CTRL_DATA_DIR` 改），命令是 `~/.local/bin/ctrl`，对话和记忆留在 `agents/`。再跑一次是升级，不会清掉已有的 agent。

```bash
curl -fsSL https://raw.githubusercontent.com/zzjcool/ctrl/main/scripts/install.sh | sh
```

本机没有 Node 22.19 或更新的，脚本会自己装一份到数据根下的 `node`（默认 `~/.ctrl/node`）。页面要给别的机器开，安装时带上那个地址（不带则只听 `127.0.0.1`）：

```bash
curl -fsSL https://raw.githubusercontent.com/zzjcool/ctrl/main/scripts/install.sh | CTRL_HOST=100.64.0.7 sh
```

装好之后侧栏会显示当前版本。全新安装首次打开页面会进入首次安装引导：确认数据目录与持久化提示、配置模型并测试连接、发送第一条消息；老用户（已有数据或模型配置）不会被引导打扰，也可以在 设置 → 重新查看引导 手动重看。有新版本时可以在侧栏直接安装，也可以 `ctrl update --yes`。`ctrl update` 不带 `--yes` 只提示，不下载。

更新装好之后 ctrl 会自己重启：macOS 走 launchd，Linux 走 `systemctl --user restart ctrl.service`。**换成别的部署方式**（裸 supervisor、docker、runit……）时，用 `CTRL_SERVICE_RESTART` 告诉它怎么重启，命令会经 `sh -c` 执行：

```bash
CTRL_SERVICE_RESTART='ctrl-serve respawn' ctrl update --yes
```

没设这个变量、launchd 和 systemd 也都不在的时候，更新不会假称重启过——命令会直说 `service was not restarted; set CTRL_SERVICE_RESTART …`，面板也会提示手动重启。

## 数据目录与持久化

数据根由 `CTRL_DATA_DIR` 指定，未设置时依次回退到 `CTRL_ROOT`、`CTRL_HOME`、`~/.ctrl`；命令行 `--root` 优先级最高。已有 `~/.ctrl` 布局保持兼容，从 7333 升级不需要搬数据。

持久化布局（`<root>` 默认为 `~/.ctrl`）：

- **必须持久化**：`agents/`、`config.json`、`providers.json`、`auth-token`、`pi-agent/`、`secrets/`、`capabilities/`、`backups/`、`preview/`、`trash/`，以及已安装发布版的 `versions/` 与 `current` 软链。
- **`cache/`**：可重建缓存（媒体缩略图在 `cache/media-thumbs/<agent>`），可用 `CTRL_CACHE_DIR` 改位置。
- **`logs/`**：ctrl 自己的日志（focus daemon 日志在 `logs/<agent>-focus-daemon.log`），可用 `CTRL_LOG_DIR` 改位置。
- **`tmp`**：临时 staging / worktree / bash 输出，默认系统临时目录，可用 `CTRL_TMP_DIR` 改位置，不要当持久数据。

容器部署只挂一个卷在数据根上；`cache/` 可随时清空，`tmp` 用临时目录，`logs/` 可选（建议把 `CTRL_LOG` 指向卷内 `logs/` 以便保留日志）。`secrets/`、`pi-agent/`、`auth-token` 等敏感目录/文件保持 `0700`/`0600` 权限，不要提交进 git，也不要打印到日志或终端。

升级或改布局前用 `ctrl data status [--root <dir>] [--json]` 查看根解析、各目录与旧布局残留；`ctrl data migrate [--root <dir>] [--dry-run] [--json]` 会把旧的 `agents/<agent>/media-thumbs` 等迁到 `cache/` / `logs/`，发现活跃 agent 锁会拒绝执行（先停服务）。备份用 `ctrl backup` 生成 agent 归档到 `backups/`（只含 agent home 内的持久条目，不含全局配置/密钥），完整备份请直接快照整个数据卷；恢复时保持目录结构与权限。

## 容器（Docker / GHCR）

镜像由 `.github/workflows/ghcr.yml` 构建并推送到 `ghcr.io/zzjcool/ctrl`，支持 `linux/amd64` 和 `linux/arm64`，提供 `latest`、版本 tag（`vX.Y.Z` 及对应的 semver 数字 tag）与 `sha-*` tag；首次发布后请在 GitHub package 设置里确认可见性为 Public，随后即可匿名拉取运行。

```bash
docker pull ghcr.io/zzjcool/ctrl:latest
docker run -d --name ctrl \
  -p 7333:7333 \
  -v ctrl-data:/data \
  ghcr.io/zzjcool/ctrl:latest
```

也可以直接用仓库根目录的 `docker-compose.yml`：

```bash
docker compose up -d
```

- **数据**：单卷 `/data` 保存全部持久状态，目录布局见上一节（`agents/`、`config.json`、`providers.json`、`auth-token`、`pi-agent/`、`secrets/`、`capabilities/`、`backups/`、`preview/`、`trash/` 等）；`cache/` 可随时清空，`tmp` 用临时目录，`logs/` 可选。首次启动会初始化统一目录布局并写入 marker，已有卷不会被重置；同一个数据卷同时只运行一个 ctrl 容器。`secrets/`、`auth-token` 等包含凭据，注意备份与权限。
- **环境变量**：默认监听 `0.0.0.0:7333`，`CTRL_PORT` 可改端口；`CTRL_HOST` 可设外部访问域名以放行 Host 白名单；`CTRL_AGENT` 默认 `main`；`CTRL_WORKSPACE` 默认 `/workspace`（挂载项目目录用 `-v "$PWD:/workspace"`，容器内为非 root 的 uid 1000，写权限按需 `chown`）；`TZ` 默认 `Asia/Shanghai`，可覆盖；`CTRL_DATA_DIR` 默认 `/data`；`CTRL_AUTH_TOKEN` 可选预置认证 token，未设置时首次启动会自动生成到卷内 `/data/auth-token`（权限 `0600`，不打印到日志）。
- **首次使用**：浏览器打开 `http://localhost:7333`。非 loopback 监听默认强制认证，查看 token 用 `docker exec ctrl cat /data/auth-token`（不要贴到公开地方），或在启动时传 `CTRL_AUTH_TOKEN`。`docker exec -it ctrl ctrl auth login` 可生成配对链接。空卷首次启动会自动完成数据目录初始化，随后打开页面会进入首次安装引导：确认数据卷位置、配置模型（支持 OpenAI 兼容/中转、Anthropic、Gemini 等）、测试连接并发送第一条消息；已有数据或配置的老用户不会看到引导，也可以在 设置 → 重新查看引导 手动打开。升级或重建容器时继续挂同一个卷（`-v ctrl-data:/data`）即可保留对话、记忆与配置。
- **升级**：只换镜像 tag 并复用同一个 `ctrl-data` 卷（重新 `docker run`，或改 compose 里的 tag 后 `docker compose up -d`）。容器内代码在 `/app`，不会把发布版写进卷里的 `versions/`；不要运行 `install.sh`，也不建议在容器内自更新。

- **备份**：直接快照数据卷即可，例如：

  ```bash
  docker run --rm -v ctrl-data:/data -v "$PWD":/backup alpine tar czf /backup/ctrl-data.tar.gz -C /data .
  ```

- **镜像内容**：内置 git、bash、rg、fd 等常用工具；不包含 ffmpeg 与 Chromium，缩略图生成和 self-edit 的浏览器验证会相应降级。

## 它解决什么

- **记忆不丢**：对话写在本地的 append-only 日志里，进程崩了、标签页关了，回来接着说。
- **脑子和手分开**：ctrl 只负责理解你、记住上下文、把活派出去；脏活累活是 pi 的。
- **派活是异步的**：`dispatch_subagent` / `dispatch_workers` 立刻返回 job id，worker 在进程内后台跑，`job_status` 随时看进度。
- **能看见**：时间线上每张卡片就是一次派活——任务、状态、耗时、输出都在那里。

## 一个 agent = 一个目录

```
<data root>/agents/builder/          # 默认 ~/.ctrl/agents/builder/
  agent.json                  名字、模型、出生时间
  memory.db                   它自己的记忆与事件索引（SQLite + FTS5）
  sessions/main/events.jsonl  它的一生
  jobs/<id>/                  每次派出去的活：task、输出、worker 自己的 pi 会话
```

删掉目录它就不存在了（`ctrl agent rm` 会先移进 `trash/`）；换个名字就是一个
新的、什么都不记得的 agent。没有"会话"，没有"新对话"，没有侧栏。

## 现状

**v4**：会说话、会派活、会记事。

- **记忆**：全部事件增量镜像进 `<agent>/memory.db`（SQLite + FTS5），记忆自己也是一张表；
  每条记忆有 `state`（raw/live/merged/superseded/retired/deleted），同一句话只留一条。
  对话窗口只留最近约 4 万字符，更早的压成摘要；翻原文用 `search_context`（事件），
  翻记忆用 `recall`（`ls` 列目录 / `grep` 找字 / `read` 读全文），不再每轮自动往 prompt 里塞记忆。
  **压缩**：agent 空闲满 `dreamIdleMinutes` 时后台自动压一轮；raw 积压超过 max(3 小时, 2 × 空闲窗口) 时跳过空闲闸，
  每轮跑完自动路径冷却 15 分钟才会再起（`dreamIdleMinutes=0` 只关自动，手动入口照旧）——raw 变 live、
  重复的合并、淘汰要证据；`ctrl compaction [--force] [--json]` 与 `POST /api/compaction` 手动触发，
  压错了用 `memory_rollback`（按 runId 或 opId）逆序回滚（人工批准的 op 它撤销不了），
  连续失败按 5m/30m/2h 退避并在观测面板告警。
  **分层**：压缩器直接写 `profile.md`（≤ 8192 字节，注入上限同一口径；超预算时追加被拒、缩小的 replace 放行，
  一步至少要缩 256 字节或 1% 才作数，staged 原子替换 + 保留 30 份
  `profile.history` + 缩水守卫，promote op 可回滚，审计行只留最近 500 条），`AGENTS.md` 永远只写提案（由人自己粘贴），
  SOP 只从 `kind=lesson` 且 `state=live`、importance ≥ 0.85 的记忆派生（`memory_keep` 之后才够格，源 lesson 全 retire 后下次派生即删除）。
- **面板**：右侧 focus（doing/open/blocked；doing 是 agent 自己在做的，pump 不会把它再派给 worker）、运行中的 worker；
  「记忆」抽屉可搜索、可删除、可标记为重要（供压缩时参考）；观测面板显示上一轮压缩的结果、连续失败数与 raw 积压。
- **工具**：`dispatch_subagent` / `dispatch_workers` / `subagent_wait` / `job_status` / `job_stop` / `search_context` / `recall` / `remember` / `memory_pin` / `memory_rollback`
- **worker**：进程内 pi 会话，每个 job 独立 worktree/会话目录，输出落盘，默认最多 6 个并行
- **模型**：默认 `workbuddy/deepseek-v4.1-flash`（reasoning `max`）

## 和兄弟项目的关系

| 项目 | 是什么 | ctrl 怎么用它 |
| --- | --- | --- |
| [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable) | 可重放的会话存储与 agent 循环 | 对话引擎，没有开关也没有回退：`src/engine/durable/` |
| [pi-coding-agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) | 工具声明与只读工具辅助 | `src/tools/pi-readonly.ts` |
| pi | 真正会读代码、改文件、跑命令的 agent | 每次派活在 focus daemon 进程内起一个 pi 会话 |
| herdr / kraal | 机器与终端 | 无关（v1 之后再说） |

## 约定

沿用 pi-durable / pi-async / pi-legion 的家规：TypeScript strict、ESM、无构建步骤
（开发时 `node --experimental-strip-types` 直接跑 `.ts`）、相对 import 带 `.ts` 后缀、
测试用 `node:test`、运行时依赖只有官方 pi SDK。发布前跑一次 `npm run build` 产出 `dist`，
安装脚本起的是 `dist` 里编译后的 JS，所以用户机器上不需要 `--experimental-strip-types`。

### 响应头安全基线

所有响应——`/`、静态资源、`/media/*`、`/api/*`、404/500——都走 `handleRequest` 这一个出口，
它第一行调 `applySecurityHeaders`（`src/server/http.ts`），所以三个头没有漏网的路径：

| 头 | 值 | 防什么 |
| --- | --- | --- |
| `X-Content-Type-Options` | `nosniff` | 内容嗅探把资源当别的类型执行。MIME 表对 `js`/`mjs`/`css`/`svg`/`woff2` 全映射，mermaid 的分片不受影响 |
| `X-Frame-Options` | `DENY` | 点击劫持。仓内没有 iframe 用法 |
| `Referrer-Policy` | `no-referrer` | 外链与外部图片取不到来源页 |

暂不加 CSP：障碍是 mermaid 往页面注入内联 `<style>`，收紧 `style-src` 就渲染不出来。
下一步是 Report-Only 先观测。`frame-ancestors` 在 Report-Only 下不生效，所以防点击劫持
只能靠 `X-Frame-Options`。

判据在 `tests/unit/security-headers.test.ts`：四条路径都必须带这三个头，且
`vendor/mermaid` 的 `.mjs` 必须是 JS 类型。

### Host 白名单（DNS Rebinding 防护）

`src/server/http.ts` 的 `hostnameAllowed` 是唯一判据，`Host` 和 `Origin` 都过它。默认放行：

| 放行 | 说明 |
| --- | --- |
| IP 字面量 | `127.0.0.1`、`100.115.91.57`、`[::1]` |
| `localhost` / `*.localhost` | 本机回环名 |
| 本机自己的名字 | `os.hostname()` 的短名与 `.local` 名：`zzjs-macbook-pro`、`zzjs-macbook-pro.local` |
| 本机自己的 MagicDNS 名 | `<短名>.<tailnet>.ts.net`，第一段必须等于本机短名 |
| `CTRL_HOST` | 用户显式配置的额外名字（或直接写进 `hostNamesAllowed` 的参数） |

其余一律 403：`/api/*` 回 `{error, host, hint}`，页面回纯文本，直接说清被拒的主机名和
可以用的名字——之前只回一句 `host not allowed`，用户看不出该怎么修。

`.ts.net` 之所以能按短名匹配：这个域由 Tailscale 托管，解析结果只会是 tailnet 节点的地址，
任何外部人无法让 `<短名>.<任意 tailnet>.ts.net` 解析到对方回环，所以它不是 rebinding 通道；
反过来，为 MagicDNS 名再要求用户设一次 `CTRL_HOST`，等于把防护的代价推给使用者。

判据在 `tests/unit/csrf-rebind.test.ts`：本机名（短名、`.local`、`<短名>.<tailnet>.ts.net`）
放行，`evil.example`、`<短名>.evil.example`、`evil-<短名>.<tailnet>.ts.net` 仍拒。

## 运行

安装脚本会写好用户级服务并拉起来：macOS 是 `~/Library/LaunchAgents/dev.ctrl.serve.plist`，Linux 是 `systemctl --user` 的 `ctrl.service`。它调 `~/.local/bin/ctrl-supervise.sh`，日志在 `~/Library/Logs/ctrl-serve.log`（Linux 是 `~/.local/state/ctrl-serve.log`）。

```bash
launchctl kickstart -k gui/$(id -u)/dev.ctrl.serve   # 重启
launchctl bootout   gui/$(id -u)/dev.ctrl.serve      # 停
```

## 启动自检

`node scripts/verify-boot.mjs` 是晋升门禁：只有它全绿，才允许把当前 HEAD 晋升成
`<data root>/known-good`（默认 `~/.ctrl/known-good`）。只读，不写任何服务端状态。六项按序跑，任一项失败立即停：

| 检查 | 打哪个接口 | 判据 |
| --- | --- | --- |
| health | `GET /api/health` | `status === "ok"` |
| agent | `GET /api/agent` | 有 `turn` 字段 |
| memories.lesson | `GET /api/memories?kind=lesson` | `memories` 长度 > 0 |
| focus | `GET /api/focus` | 合法 JSON |
| page | `GET /` | HTML 里有时间线容器 |
| experience | `scripts/experience.mjs` | `0 failing` 且 exit 0 |

实测返回形状（host 由 `CTRL_HOST` 决定，port 由 `CTRL_PORT` 决定，默认 `127.0.0.1:7333`）：

| 接口 | 形状 |
| --- | --- |
| `GET /api/health` | `{"status":"ok","agent":"scout"}` |
| `GET /api/agent` | `{agent, session{…}, resumePoint{…}, turn{…}, memory{…}, context{…}}` |
| `GET /api/memories?kind=lesson` | `{"memories":[{id,kind,text,tags,importance,state,pinned,createdAt,updatedAt,intoId?,reason?,sourceFrom?,sourceTo?}],"count":N}` |
| `PATCH /api/memories/:id` | `{"memory":{…同上}}` 或 400 `{"error":"pinned must be a boolean"}` |
| `GET /api/focus` | `{"items":[{id,text,state,updatedAt,seq,accept,…}]}` |
| `GET /api/host/history?since=<iso>` | `{generatedAt,intervalMs:1000,capacity:3600,points:[{at,cpu,memory,network}]}`，服务端开机就采，`since` 只回它之后的点（读不懂的时间 400） |
| `GET /` | HTML，时间线是 `<main class="timeline" id="timeline">` |
| `scripts/experience.mjs` | 首行 `experience <url> — N widths, M failing` |

`PATCH /api/memories/:id` **只**改 `pinned`：body 必须是 `{"pinned": true}` 或 `{"pinned": false}`。
带 `text` / `tags` / `importance` / `kind` 的 body 直接 400 `pinned must be a boolean`，
不是静默丢掉这些字段——要改正文就 `DELETE` 后重新 `remember`。

两个坑：`turn` 是对象不是数字——`{running,startedAt?,partial?,thinking?}`
（`src/server/turns.ts` 的 `TurnRegistry.state()`）；`memories` 挂在 `memories` 字段里，
不是裸数组。`experience.mjs` **必须**同时带 `--url` 和 `--out`，缺了直接抛参数错误。

输出契约（supervisor 就 grep 这两行）：全绿最后一行 `verify-boot: PASS`、exit 0；
失败最后一行 `verify-boot: FAIL at step N (<name>)`、exit 1（参数错是 `step 0 (args)`）。
中途每步一行 `verify-boot: N/6 <name> ok|FAIL (elapsed) [detail]`。

参数：`--base`（默认从 `CTRL_HOST` / `CTRL_PORT` 派生，两者都没设就是 `http://127.0.0.1:7333`；
也可用 `CTRL_VERIFY_BASE`；优先级 `--base` > `CTRL_VERIFY_BASE` > 派生默认）、
`--skip-experience`（跳过第 6 项，第 5 项后直接 PASS）、`--timeout`（单次请求毫秒，
默认 2500）、`--verbose`（把每步响应体前 200 字符打到 stdout）。

跨机器验证就把同一个 host 传下去，比如 ctrl 跑在 Tailscale 上：
`CTRL_HOST=100.64.0.7 ctrl serve --port 7333` 起服务，验证时
`CTRL_HOST=100.64.0.7 node scripts/verify-boot.mjs`（或直接
`node scripts/verify-boot.mjs --base http://100.64.0.7:7333`）。

传输层失败（超时 / ECONNREFUSED / DNS）会重试一次再判 FAIL：线上进程有 2-3 秒的
事件循环停顿尖峰（`/` 见过 3.2s），一次慢响应不等于启动失败。HTTP 状态码不重试，
直接判 FAIL。

## 手工合并的主题格式

保护路径（tier 2）的合并在外层手工做，属于 git 操作，不经过提案闸门。合并命令固定为
`git merge --no-ff <branch> -m "self-edit: merge <branch>"`：`src/jobs/repo-ledger.ts` 的
`isSelfEditMerge` 只认「两个 parent 且主题以 `self-edit: merge ` 开头」的 commit，主题换了
这次合并就不再算自编辑合入，会留在 job 收尾的「主仓库被写脏」清单里。

合完照常跑四项门禁（`npm run typecheck && npm test && npm run test:contract && npm run test:e2e`），
全绿再 `git push`。

## 已知概率性测试

**「重跑一次就绿」不是答案，是症状。** 闸门确实有重跑兜底，但兜底是静默的：
`src/selfedit/gate.ts` 的 `verifyOne` 第一次红就原样再跑一次，返回**第二次**的结果；
而测试结果的记录结构里没有「第一次红过」这个概念，重跑后失败痕迹不落盘。于是一次 flake
在 commit、在数据库、在任何报表里都不留痕——只有这张表记着它。

环境事实：Node `--test` 默认并发 = `availableParallelism() - 1`（本机 10 核 → **9 路并行**），
全仓没有一处传 `--test-concurrency`。机器一忙，9 个测试文件就在互相拉长对方的等待时间，
这是明确的负载放大因素，不是玄学。

闸门四项的重跑策略（`VERIFY_SLOTS = ["typecheck", "unit", "e2e", "contract"]`）：

| slot | 命令 | 失败后是否重跑 |
| --- | --- | --- |
| `typecheck` | `npm run typecheck` | **否**（`retry = name !== "typecheck"`）——它不该是概率性的，红就是真红了 |
| `unit` | `npm test` | 是，原样再跑一次 |
| `e2e` | `npm run test:e2e` | 是，原样再跑一次 |
| `contract` | `npm run test:contract` | 是，原样再跑一次 |

已知条目（频率全部是实测：`/tmp` 里 63 份 contract 运行日志中的计数，2026-11-25）：

| 文件 | 测试名 | 触发条件 | 实测频率 | 状态 |
| --- | --- | --- | --- | --- |
| `tests/contract/api.test.ts:925` | `GET /api/events/stats reports the read counters and refuses a write, so the polls that run no sql stay visible` | 旧写法下：`got full`——同进程里别的会话开新 store 把模块级 store epoch 推了一下，这次请求没能走快照或增量读，于是整表重放 | 历史 **2 次 / 共 63 次 contract 运行**（都不是 flake：`nocache.log` 是一次故意的 `CTRL_AGENT_SESSION_CACHE=0` 跑，`reverse-contract.log` 是上一轮反向验证时人为改坏实现造成的） | **已修（2026-11-25）**。判定标准（用户原话）：「一个断言如果只能靠『运气好没有并发写者』成立，那它测的不是系统行为，是测试环境的安静程度。」修法：测试自己 `mkdtemp` 出独立 home，建自己的 `events.jsonl` + 自己的 db，只由自己写入，结束时 `rm -rf`；事件轮询不再走 HTTP，直接调 `agentEvents()`（`sendAgentEvents` 就是包了它）；冷读允许一次 `full`/`window`，之后两次轮询必须 `hit`/`incr`，自己追加一行后也必须 `incr`（不然就是整表重放），再轮询必须 `hit`（零 sql）。**`got full` 现在只可能由实现退化引起**：把 `liveEventsCache`/`growEventsCache` 堵死后（等于退化成整表重放）这条立刻红在 `got full`。复测：单文件 5/5 绿 + `test:contract` 53/53。剩余风险：`readStats` 计数器本身仍是**模块级**（`src/engine/log.ts`），所以这条只断言**单次请求的 `read` 种类**，不断言计数器绝对值。**这条测试从未红在「计数器绝对值」上**：那个「期望 2、实际 3」属于 `tests/unit/scheduler-readiness.test.ts` 的「a held dispatcher speaks on a new reason and again after ten quiet minutes」，两回事 |
| `tests/contract/api.test.ts:881` | `event paging caps at 200, since returns the first seq and before outranks tail` | 断言「两次读之间 total 不变」（`tests/contract/api.test.ts:908` 的 `assert.equal(fromSeq.total, total)`）；后台还在追加事件时就红 | **4/63**（`c-after-full-5.log` `213 !== 210`、`v-c-3.log` `212 !== 210`、`pre-c-8.log` `214 !== 213`、`pre-c-10.log` seq 数组整体偏移：期望 `[207,208,209]` vs 实际 `[210,211,212]`，这是 `?tail=3` 的三元数组）；本轮 8 次复跑 0 次 | **未修**，断言仍在。最值得先处理：四次都是「读之间日志又长了」 |
| `tests/contract/api.test.ts:565` | `GET /api/usage answers a zeroed window on a fresh ledger` | 机器繁忙/并行时「空账本」不再是空的：实际拿到 `calls: 1, promptTokens: 1, completionTokens: 1` | **1/63**（`c1.log` 13:10）；同一分钟后的 `c2.log`（13:11）和 `v-c.log`（13:42，908 行）都 53/53 全绿 | **未修** |
| `tests/unit/proposal-lifecycle.test.ts` | `a worker that changes nothing records a failed proposal instead of an open one` | 机器有负载时（闸门验证与其它 worker job 抢 CPU） | **2 次失败 / 该轮 unit 运行 1 次**：某轮 unit 跑出 `# pass 1275 # fail 2`，随后重跑全绿 | **未修** |
| `tests/e2e/agent.test.ts`、`tests/e2e/settings-ui.test.ts` | **未定位到具体用例** | 负载（`npm test` 在跑 + 2 个 worker 在编译） | **1 次**：单次 **27 pass / 1 fail**；空闲复跑 28/28 | **未定位**：当时只留了计数、没留失败用例名，事后无法反推 |

判定方法：先看 `uptime`，load average 接近 10 时任何红都先按可疑处理；然后在**一个空闲
窗口重跑同一条命令 4 次以上**——全绿判 flake，仍红判真故障，正常修，别当成「又一次飘」。
（`GET /api/events/stats …` 不适用这条：它已改为独立 store，红了就是实现红了，不要重跑抹掉。）
重跑的是同一条命令（比如只跑 `npm run test:contract`），不是整套 `test:all`：整套负载更高，
只会把信号搅浑。跑红的命令把完整输出落盘（`2>&1 | tee /tmp/xxx.log`），`grep "^not ok"`
那一行就是登记原料。

维护约定：新增一条要四件事——文件（带行号）+ 测试名 + 触发条件 + 实测频率，频率写
「N 次 / 共 M 次运行」，不写「偶尔」（那种词三个月后等于没写）。**修好后不删记录**，改成
「已修 + 修复方式 + 复测次数」，另外写清还剩哪些情况会红。

`GET /api/events/stats …` 那条已按这个规矩改成「已修」：它断言的是单次请求的读取种类（响应里的
`read` 字段），且改用**独立 store 实例**、不再受外部写者影响——**它不再是 flake**，别再拿「先看
uptime 再重跑」把它抹过去。下次谁再动计数器语义或分页语义，它**仍然第一个红**，但那是「测试在
正常工作」，不是「已知会红」；若这里出现 `full`，说明实现退化成了整表重放。

处理顺序（结论先说：**让验证在安静环境跑，比让测试容忍噪音简单得多**）：跑前看负载 →
给 script 加 `--test-concurrency=1`（要改 `package.json` 的 `scripts`，属保护路径，需人工
合并）→ 修掉断言里的共享状态。测试里加 sleep、加重试、放宽断言，等于把噪声换成假绿。

## 三条规矩

1. **代码是唯一的事实**。文档只在施工期存在，实现完成即删除；设计决定留在
   commit message 和测试里，不留 spec 文档。
2. **不写注释**。意图靠命名、拆小函数和测试表达；一个坑值得记住，就写一个测试，
   而不是写一行注释。
3. **文档会过时，用测试和代码表达**。仓库只留这份 README 里的运行与交互说明；
   设计文档、接口文档、架构说明一律不写，行为由 `tests/` 固定——想知道某个接口
   怎么工作，就看对应测试。

