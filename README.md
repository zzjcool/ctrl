# Ctrl

> 写这个项目的时候，我键盘上的 Ctrl 键坏了。
> 所以我做了一个不用一直按着它的东西：**线在这里，活干在别处。**

一个持久的对话 agent：给它起个名字，它就一直活着，记得你们说过的所有事。
**它自己不下场干活**——需要翻代码、跑测试、改文件时，它去调一个 `pi` worker
回来，再把结果讲给你。

```text
浏览器                 ctrl（本地）                         pi worker
┌──────────┐   HTTP   ┌─────────────────────────┐  spawn   ┌──────────────────┐
│ 一个时间线 │ ───────► │ 官方 pi SDK             │ ───────► │ pi -p "<task>"   │
│ 一直往下  │ ◄─────── │  append-only 日志 + 记忆 │ ◄─────── │ 读/改/跑，随便它  │
└──────────┘          │ delegate / job_status    │  输出落盘 └──────────────────┘
                      └─────────────────────────┘
```

## 它解决什么

- **记忆不丢**：对话写在本地的 append-only 日志里，进程崩了、标签页关了，回来接着说。
- **脑子和手分开**：ctrl 只负责理解你、记住上下文、把活派出去；脏活累活是 pi 的。
- **派活是异步的**：`delegate` 立刻返回 job id，worker 在后台跑，`job_status` 随时看进度。
- **能看见**：时间线上每张卡片就是一次派活——任务、状态、耗时、输出都在那里。

## 一个 agent = 一个目录

```
~/.ctrl/agents/builder/
  agent.json                  名字、模型、出生时间
  memory/index.jsonl          它自己的记忆
  sessions/main/events.jsonl  它的一生
  jobs/<id>/                  每次派出去的活：task、输出、worker 自己的 pi 会话
```

删掉目录它就不存在了（`ctrl agent rm` 会先移进 `trash/`）；换个名字就是一个
新的、什么都不记得的 agent。没有"会话"，没有"新对话"，没有侧栏。

## 现状

**v4**：会说话、会派活、会记事。

- **记忆**：全部事件增量镜像进 `<agent>/memory.db`（SQLite + FTS5）；
  对话窗口只留最近约 4 万字符，更早的压成摘要，原文靠 `search_context` 翻。
- **做梦**：空闲 10 分钟或手动 `POST /api/dream`，抽事实、去重、矛盾 supersede、
  整理 focus、必要时重写 `profile.md`；每次都有 `dream_runs` 记录。
- **面板**：右侧 focus（doing/open/blocked）、运行中的 worker、上次做梦时间；
  「记忆」抽屉可搜索、可删除。
- **工具**：`delegate` / `job_status` / `job_stop` / `search_context` / `focus_set` / `remember` / `recall`
- **worker**：`pi -p`，每个 job 独立会话目录，输出落盘，最多 3 个并行
- **模型**：默认 `workbuddy/deepseek-v4.1-flash`（reasoning `max`）

## 和兄弟项目的关系

| 项目 | 是什么 | ctrl 怎么用它 |
| --- | --- | --- |
| [pi-coding-agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) | 会话、上下文、压缩、agent 循环 | 引擎，唯一出口是 `src/engine/durable.ts` |
| pi | 真正会读代码、改文件、跑命令的 agent | 每次派活起一个 `pi -p` 子进程 |
| herdr / kraal | 机器与终端 | 无关（v1 之后再说） |

## 约定

沿用 pi-durable / pi-async / pi-legion 的家规：TypeScript strict、ESM、无构建步骤
（`node --experimental-strip-types` 直接跑 `.ts`）、相对 import 带 `.ts` 后缀、
测试用 `node:test`、运行时依赖只有官方 pi SDK。

## 运行

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.ctrl.serve.plist   # 起
launchctl kickstart -k gui/$(id -u)/dev.ctrl.serve                              # 重启
launchctl bootout   gui/$(id -u)/dev.ctrl.serve                                 # 停
```

launchd 调的是 `~/.local/bin/ctrl-supervise.sh`（不在仓库里）：起服务、20 秒内
`/api/health` 不通就丢掉未提交改动重试，还不行回滚到 `~/.ctrl/known-good`，
再不行就停下。日志：`~/Library/Logs/ctrl-serve.log`。

## 启动自检

`node scripts/verify-boot.mjs` 是晋升门禁：只有它全绿，才允许把当前 HEAD 晋升成
`~/.ctrl/known-good`。只读，不写任何服务端状态。六项按序跑，任一项失败立即停：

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
| `GET /api/memories?kind=lesson` | `{"memories":[{id,kind,text,tags,importance,confidence,createdAt,updatedAt,sourceFrom,sourceTo}],"count":N}` |
| `GET /api/focus` | `{"items":[{id,text,state,updatedAt,seq,accept,…}]}` |
| `GET /` | HTML，时间线是 `<main class="timeline" id="timeline">` |
| `scripts/experience.mjs` | 首行 `experience <url> — N widths, M failing` |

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

## 已知概率性测试

**「重跑一次就绿」不是答案，是症状。** 闸门确实有重跑兜底，但兜底是静默的：
`src/selfedit/gate.ts` 的 `verifyOne` 第一次红就原样再跑一次，返回**第二次**的结果；
而 `ProposalTestResult` 只有 `ok / output / durationMs` 三个字段，没有任何地方记下
「第一次红过」。于是一次 flake 在 commit、在数据库、在任何报表里都不留痕——只有这张表记着它。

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
| `tests/contract/api.test.ts:923` | `GET /api/events/stats reports the read counters and refuses a write, so the polls that run no sql stay visible` | 断言全局计数器的**绝对值**（模块级共享状态），同进程里别的轮询先读了一次就 `2 !== 3` | 修前 2 次（`nocache.log`、`reverse-contract.log`，各是单文件 28 条里红 1 条）；修后 **76 连跑 0 次** | **已修**：改断言单次请求的读取种类（响应新增 `read` 字段），不再比绝对值；复测 10 次串行 + 3 进程并行全绿 |
| `tests/contract/api.test.ts:879` | `event paging caps at 200, since returns the first seq and before outranks tail` | 断言「两次读之间 total 不变」（906 行 `assert.equal(fromSeq.total, total)`）；后台还在追加事件时就红 | **4/63**（`c-after-full-5.log` `213 !== 210`、`v-c-3.log` `212 !== 210`、`pre-c-8.log` `214 !== 213`、`pre-c-10.log` deep-equal 200 条长度不符）；本轮 8 次复跑 0 次 | **未修**，断言仍在。最值得先处理：四次都是「读之间日志又长了」 |
| `tests/contract/api.test.ts:563` | `GET /api/usage answers a zeroed window on a fresh ledger` | 机器繁忙/并行时「空账本」不再是空的：实际拿到 `calls: 1, promptTokens: 1, completionTokens: 1` | **1/63**（`c1.log` 13:10）；同一分钟后的 `c2.log`（13:11）和 `v-c.log`（13:35）都 53/53 全绿 | **未修** |
| `tests/e2e/agent.test.ts`、`tests/e2e/settings-ui.test.ts` | **未定位到具体用例** | 负载（`npm test` 在跑 + 2 个 worker 在编译） | **1 次**：单次 **27 pass / 1 fail**；空闲复跑 28/28 | **未定位**：当时只留了计数、没留失败用例名，事后无法反推 |

判定方法：先看 `uptime`，load average 接近 10 时任何红都先按可疑处理；然后在**一个空闲
窗口重跑同一条命令 4 次以上**——全绿判 flake，仍红判真故障，正常修，别当成「又一次飘」。
重跑的是同一条命令（比如只跑 `npm run test:contract`），不是整套 `test:all`：整套负载更高，
只会把信号搅浑。跑红的命令把完整输出落盘（`2>&1 | tee /tmp/xxx.log`），`grep "^not ok"`
那一行就是登记原料。

维护约定：新增一条要四件事——文件（带行号）+ 测试名 + 触发条件 + 实测频率，频率写
「N 次 / 共 M 次运行」，不写「偶尔」（那种词三个月后等于没写）。**修好后不删记录**，改成
「已修 + 修复方式 + 复测次数」：`GET /api/events/stats …` 是在断言从绝对值改成「单次读取
种类」之后才稳的，下次谁再动计数器语义，它第一个红。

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

