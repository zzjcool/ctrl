# 023 — 记忆写入靠撤销兜底，不靠事前提问

状态：方案（代码未改）。基线 ab285c23。范围：记忆库（`memory_proposals` / `memory_ops`）、
升格落点（`profile.md`、`AGENTS.md`）与记忆面板。

## 0. 结论

「批准 / 拒绝」不是在批准写入。对 promote 提案，批准只做一次 `UPDATE memory_proposals` 加一次
HTTP 回包：不写 AGENTS.md、不写任何文件、`memory_ops` 只留一条 `targets=[]`、`before=[]`、
`after=[]` 的空壳审计行。对 retire 提案，批准才是真执行（改 state）。同一对按钮承担了两种完全
相反的语义，而其中一种（升格）在面板上被写成「已批准，把下面的内容手工粘进 AGENTS.md」——
按钮说「批准」，界面说「你自己做」，库里只记「已批准」。

按「批准是撤销的替代品，凡是能撤回的就不该事前提问」重做：升格直接写盘并留 diff 与版本历史；
销毁只留墓碑；这一对按钮整对删掉，面板改成「最近写过什么 / 看 diff / 撤回」。

## 1. 审计

### 1.1 批准一条 promote（target=agents_md）实际做了什么

逐跳，全部都指到行：

1. `POST /memory-proposals/:id/approve` → `approveRoute`；请求体 `await readJson(request)` 读掉
   就丢（`src/server/memory-admin-routes.ts:106-107`）→ 批准不接受任何编辑。
2. `approveMemoryProposal`（`src/memory/compaction-proposals.ts:153`），非 pending 直接拒
   （`:155-156`）。
3. `approvalProblems` 对 promote **第一行就放行**：
   `if (request.op === "promote") return undefined`（`src/memory/compaction-proposals.ts:188-189`）
   → 不读 AGENTS.md、不比对、不看证据是否过期。
4. `applyCompactionOp`（`:164-168` → `src/memory/compaction-exec.ts:50`）：`runOpBody` 只有
   keep / merge / supersede / retire / edge 五个分支，promote 落到最后那行
   `return undefined`（`src/memory/compaction-exec.ts:93-100`）→ **没有任何写入**。
5. `auditMemoryOp` 仍记一条 op：`op=promote`、`targets=opTargets(promote)=[]`
   （`src/memory/compaction-request.ts:190-193`）、`before=[]`、`after=[]`、`accepted=1`
   （`src/memory/compaction-exec.ts:58-70`）。机器上的真实样本：`mop-mxjdni1f-vs84af`
   （2026-12-11T19:26:56Z，before/after 各 2 字节 = `"[]"`）。
6. 唯一落库的改动：`UPDATE memory_proposals SET status='approved', decided_at=?, note=?`
   （`src/memory/compaction-proposals.ts:169` → `:131-139` → `src/memory/store-compaction.ts:341`），
   note 固定为 `AGENTS_MD_PASTE_NOTE`：
   "AGENTS.md belongs to the human and no agent writes it: paste this section and text into AGENTS.md by hand"
   （`src/memory/compaction-proposals.ts:59-60`）。
7. 回包带 `paste{section,text}`（`:170-176`），前端把它塞进内存对象
   `pasteNote`（`src/web/public/memory-drawer.js:27`、`:417-430`），渲染成
   「已批准，把下面的内容手工粘进 AGENTS.md：」（`:379`）。

一句话：**批准 = 一次 UPDATE + 一次回包**。没有文件写入，没有合并/提交记录（`merged_commit`
属于另一套 self-edit 提案表 `src/memory/proposals.ts:316`，与记忆提案无关），没有可回放的效果。
拒绝更轻：一次 `UPDATE ... status='rejected'`（`src/memory/compaction-proposals.ts:145-151`），
而且前端两个动作都发空 body（`src/web/public/memory-drawer.js:417-420`），所以拒绝连理由都留不下。

两个附带的坑：

- 批准失败会自动把提案**永久改成 rejected**（`approvalProblems` 命中 → `refuse` →
  `decideMemoryProposal(..., "rejected", "approval refused: ...")`，
  `src/memory/compaction-proposals.ts:183-186`）——一次误点就是不可恢复的状态变更。
- target=profile 的升格根本不进提案，工具里直接写盘（`src/memory/compaction-tools.ts:364-410`），
  所以「批准」这条路径只服务 agents_md 和 retire 两种提案。

### 1.2 「批准」在 UI 上也不可追溯

- `pasteNote` 只活在内存（`memory-drawer.js:27`），刷新即丢。
- 列表只查 pending（`memory-drawer.js:393-395` → `memory-admin-routes.ts:93-94`），没有「已决策」
  视图 → 批准后这条提案从面板消失，那段文本只能回数据库翻 `payload`。
- 抽屉的操作历史是按记忆 id 列的（`src/memory/memory-op-history.ts:55`），而 promote 的
  `targets=[]`，所以那条写入记录在任何一条记忆下面都看不到。

### 1.3 提案从哪来（只有两个来源）

- promote + target=agents_md → `proposeToAgentsMd`（`src/memory/compaction-tools.ts:345-362`）。
- 受保护的 retire：pinned / 高重要度 / decision / keeper 行（描述 `:238-243`，判定 `:259-269`）
  → `retireWithProposal`（`:423-449`）：不保护的直接 retire，受保护的才开提案。
- supersede / merge / keep / edge 一律不进提案，直接执行。

### 1.4 过期与复核：没有 TTL，打开时不复核

- 表结构里没有过期字段（`src/memory/db.ts:66-79`），没有定时清理；`GET /memory-proposals`
  只读 DB（`memory-admin-routes.ts:93-94`）→ 打开面板不复核。
- 批准时的复核只对 retire / supersede 做，且是纯 DB 的：目标还在不在、状态对不对、证据还在不在、
  是不是 decision（`src/memory/compaction-proposals.ts:188-201`）。promote 一行 `return undefined`
  就跳过了（`:189`）。
- 后果实测：`mprop-mxjdni1f-vfpnvb`（22.8 小时前）正文写着「DESIGN.md（约 1540 行）」，而今天
  `wc -l DESIGN.md` = **289**；这条提案现在点「批准」照样会被接受。

### 1.5 一对按钮，两种语义

`proposalHead` 只把 op 字符串（promote / retire）当 kind chip 打出来
（`memory-drawer.js:330-336`），按钮是同一对「批准 / 拒绝」（`:362-366`）。升格是往长期档加东西，
retire 是让原文退出检索，UI 上没有任何区分，也没有二次确认。

### 1.6 现在还剩下哪些操作是真不可逆的（范围：记忆库与其落盘文件）

| 操作 | 原文还在吗 | 现在怎么撤回 | 结论 |
| --- | --- | --- | --- |
| retire | 在，row 只是 `state='retired'` + `unindexMemory`（`compaction-exec.ts:107-115`） | `memory_rollback opId` 回放 before 快照（`compaction-rollback.ts:407`） | 可逆 |
| supersede | 在，`state='superseded'` + `into_id`（`compaction-exec.ts:129-138`） | 同上 | 可逆 |
| merge | 在，`state='merged'` + `into_id`（`compaction-exec.ts:152-202`） | 同上 | 可逆 |
| 人工删除 | 物理 `DELETE FROM memories`（`memories.ts:283-296` → `store-sqlite.ts:430`），但删前整行快照进 `memory_ops`（`memories.ts:284-296`） | 抽屉每条记忆的「回滚」按钮（`memory-drawer.js:132`） | 500 行窗口内可逆 |
| profile 升格 | 覆写 `profile.md`，旧内容先 stash 到 `profile.history/`（`profile.ts:59-71`、`:84-96`，上限 30 份 `:10`） | `memory_rollback`（CAS 前提：文件仍是那次写入的版本，`rollback-tool.ts:24-28`） | 可逆 |
| AGENTS.md 升格 | 从来不写 | 无 | 无副作用 |

真正不可逆的只有三处，且都不是「人为决策」型的不可逆：`memory_ops` 超过 500 行裁掉最旧快照
（`compaction-ops.ts:18`、`:166`；对外的解释 `memory-op-history.ts:102`）、`profile.history`
超过 30 份删旧版本（`profile.ts:104`）、`rebuild` 的 `clearMemoryRows`（`rebuild.ts:36`）。

→ 记忆库里没有任何一条操作是「必须事前提问」的。批准机制保护的其实只有一条：AGENTS.md 不被
agent 写。而这条保护的执行者是「人手工粘」，见 1.7：一次都没发生过。

### 1.7 机器上的现状

- `~/.ctrl/agents/main/memory.db` 里 2 条 pending，都是 promote/agents_md：
  `mprop-mxjdni1f-vfpnvb` 2026-12-11T19:26:56Z（22.8h 前）、`mprop-mxjvq5cr-05cb77`
  2026-12-12T03:52:52Z（14.4h 前）。
- `/root/.ctrl/agents/main/AGENTS.md` 不存在 → 这套「手工粘」的流程跑了 22 小时，一次都没被用过。
- 两条提案的 evidence 记忆都还是 `live`，但其中一条的依据已被现实推翻（1540 行 → 289 行）。

## 2. 方案

### 2.1 升格：直接写盘 + diff + 版本历史

`memory_promote target=agents_md` 不再开提案，走和 profile 同构的写入路径
（对照实现：`src/memory/profile-promote.ts:64` 起、`src/memory/profile.ts:44-71`）：

1. 落点：`agentsMdPath(agentHome)`（`src/memory/agents-md.ts:6`），写后下一轮就生效——prompt tail
   每轮现读文件（`src/server/agent-routes.ts:614` → `:696` `readAgentsMd`）。
2. 合并语义：按 `## ` heading 分段。给了 `section` 就替换该段正文（不存在则新建该段），其余段落
   原样保留、不重排；没给 `section` 就追加到文件末尾。**从不删除调用方没提到的段。**
3. 预算：AGENTS.md 注入上限 `PROMPT_TAIL_AGENTS_MD_MAX_CHARS = 6000`
   （`src/memory/prompt-tail.ts:20`）。超了拒绝写入并回原因，不静默截断。
4. 版本历史：写前把当前文件整份 stash 到 `<agentHome>/agents-md.history/<stamp>.md`，上限 30 份，
   写法照抄 `stashProfileHistory` / `trimProfileHistory`（`profile.ts:84-115`），把这两个函数提成
   共用的 file-history 助手。
5. 原子写：临时文件 + rename（`profile.ts:62-66` 同构）。
6. diff：`{added, removed}` 行级 diff 进工具回包、进 `memory_ops`、进面板（见 2.3）。
7. `memory_ops` 记一条 `op=promote`，`before/after` 存 `{snapshot:"agents_md", path, text}` 快照，
   与 profile 的 `ProfileOpSnapshot` 同构（`src/memory/profile-promote.ts:24-49`），让
   `compaction-rollback` 的 `isProfileSnapshot` 旁边多一个 `isAgentsMdSnapshot`
   （`src/memory/domain-rollback.ts:113-126`）。

### 2.2 销毁：墓碑

retire / supersede / merge 已经不删原文（1.6 表），要补的是「可查」和「可撤回」的入口：

- 可查：抽屉加状态过滤（「已退休 / 已合并 / 已被取代」），走已有的
  `GET /memories?state=retired|superseded|merged`（`src/server/memory-routes.ts:595-600` →
  `memories.ts:149`）；状态标签已经存在（`memory-drawer.js:10-17`），只缺入口。
- 可撤回：每条墓碑行给出「撤回这次退休/合并」，走已有的
  `POST /memory-ops/:opId/rollback`（`memory-admin-routes.ts` 的 `handleOpRollback`）。
- 人工删除改软删：`DELETE /memories/:id` 从物理删改成 `state='deleted'` + `unindexMemory`
  （标签已有，`memory-drawer.js:16`），物理清理单独做成显式 purge（管理端点/CLI），只在墓碑视图里。
  这样 1.6 表里唯一「靠 500 行窗口才能恢复」的那条也消失了。

### 2.3 删掉批准 / 拒绝（逐文件清单）

| 位置 | 处理 |
| --- | --- |
| `src/memory/compaction-proposals.ts` | 整文件删（insert/approve/reject/list/pending 全在这里） |
| `src/memory/compaction-tools.ts:345-362` | `proposeToAgentsMd` → `writeToAgentsMd`（2.1） |
| `src/memory/compaction-tools.ts:423-449` | `retireWithProposal` → 直接 retire（墓碑），保护理由记进 op 的 reason |
| `src/memory/compaction-tools.ts:238-243` | 工具描述里「only files a proposal for a human」改写 |
| `src/memory/compaction-rollback.ts:58,325` | 去掉 `resetMemoryProposalRow`（升格不再有提案可重置） |
| `src/server/memory-admin-routes.ts:42-46,59-155,240-262` | 提案路由、`approveRoute`、`rejectRoute`、`proposalView`、`proposalPaste` 全删 |
| `src/memory/db.ts:65-81` | `MEMORY_PROPOSALS_DDL` 删；加 `migrateDropMemoryProposals`（照 `migrateDropTurnsTable` 的写法，`db.ts:320`） |
| `src/memory/compaction-status.ts:36,112,132` | `pendingProposals` 字段删 |
| `src/web/public/observe-memory.js:51` | 「待批提案」指标删 |
| `src/web/public/memory-drawer.js:25-27,330-436` | `proposalView` / `pasteNote` / `proposalEl` / `decideProposal` / `proposalClick` 提案分支删，换成「最近的写入」列表（2.4） |
| `src/web/public/index.html:241` + `memory.css:79-140` | 提案区块与 `.memory-proposals/.memory-proposal/.memory-paste` 样式删 |
| `src/web/public/constants.js:11` / `store.js:258` | `MEMORY_PROPOSALS_API` 与 `memoryProposals` 元素引用删 |

替代物只有一个读模型：**最近的写入（promote / retire / merge / supersede / delete）**，每行=
时间 + 动作 + 目标 + diff 摘要 + 一个「撤回」+ 一个「看 diff」。数据全部来自 `memory_ops`
（已有 `id/at/op/actor/targets/created_id/before/after`），需要一个按 op 类型列出最近写入的
端点（现在只有按记忆 id 列的 `listMemoryOpsForTarget`，`memory-op-history.ts:55`）——这是唯一
新增的读接口，写路径零改动。

### 2.4 撤回路径：自动升格写错了，用户怎么一步步撤回去

1. 打开记忆面板 → 「最近的写入」列表 → 找到那条（时间 + `AGENTS.md` + `+12 −0` 的 diff 摘要），
   点「看 diff」确认哪几行是那次加的。
2. 点「撤回」→ `POST /api/v1/memory-ops/<opId>/rollback`（端点已存在，`handleOpRollback`）→
   `rollbackCompactionOps({opId})`。
3. 服务端按当前文件内容分两种情况：
   - **文件还是那次写入的版本**（`text == after`）：直接把 `before` 写回，并把当前内容再 stash
     一份进 `agents-md.history/`（所以「撤回的撤回」永远有文件可回）。
   - **文件被改过了**（人工编辑或另一次升格）：只反向应用那次写入的 hunk——删掉那次新增的行；
     若这些行已被改得对不上，就拒绝并报冲突（与 profile 现有的 CAS 语义一致，
     `rollback-tool.ts:24-28`），提示用户从 history 里挑一版手工合，别硬覆盖。
4. 撤回本身记一条 `op=rollback`（`ROLLBACK_OP`），再撤一次会被拒（`replayGuard`）。
5. 完全兜底（不依赖 `memory_ops`、不受 500 行裁剪影响）：`~/.ctrl/agents/<名>/agents-md.history/`
   按时间存着每一版写前原文，`cp <stamp>.md AGENTS.md` 即可回退；profile 同理（`profile.history/`）。
6. 还要一起改一条旧规则：`humanHeldOps` 让「人批准过的 op，agent 不能撤」
   （`src/memory/domain-rollback.ts:101-111`）。批准消失后这条只剩一个正当用途——人工删除/人工
   回滚仍应由人发起，其余 op 一律允许 agent 自撤，否则「能撤销」就不成立。

### 2.5 三条安全网落在哪

| 安全网 | 落点 |
| --- | --- |
| `memory_rollback` 能撤销升格 | 新增 `snapshot:"agents_md"` 快照类型（2.1 第 7 条）+ 2.4 第 3 条的 hunk 反向应用；profile 的 CAS 前提保留 |
| 每次自动写入留可读 diff | 工具回包 `diff`、`memory_ops.before/after`、面板「最近的写入」三处同一份 |
| 升格前后版本可取回 | `agents-md.history/`（30 份）+ `memory_ops` 快照；500 行裁剪不再影响（文件历史是独立兜底） |

### 2.6 测试

要删/改写：`tests/contract/memory-proposals.test.ts`（整份）、
`tests/unit/compaction-proposals.test.ts`（整份）、`tests/unit/compaction-rollback.test.ts` 里
提案重置的用例、`tests/unit/memory-drawer-history.test.ts:183-235,303-350` 的提案 UI 用例、
`tests/unit/memory-reset.test.ts` / `walk-issues.test.ts` / `observe-memory-metrics.test.ts` 里
`pendingProposals` 的断言、以及两处「approve 不写文件」的契约断言
（`tests/contract/memory-proposals.test.ts:203,221`、`tests/unit/compaction-proposals.test.ts:166,183`）——
这两条要**反过来**：升格必须写文件。

要新增：

1. `memory_promote target=agents_md` 写盘：新文件、已有 heading 覆盖、追加、其它段落原样保留。
2. 版本历史：写前内容进 `agents-md.history/`，超过 30 份裁最旧。
3. 预算：超过 6000 字符拒绝且不写。
4. 撤回：文件未改 → 逐字回到写前；文件被改 → 拒绝并给冲突原因；撤回后再撤被拒。
5. 墓碑：retire/supersede/merge 后可 `GET /memories?state=` 查到原文；撤回恢复 `live`。
6. 人工删除改软删：行还在、`state='deleted'`、检索不到、可撤回。
7. 面板：渲染「最近的写入」、diff、撤回按钮；断言**没有** `.memory-approve/.memory-reject`。
8. `docs-policy` 仍绿（决策文档平铺在 `docs/decisions/`）。

### 2.7 验收（这条 focus 原本没有验收标准，我按上面的方案定）

1. `memory_promote target=agents_md` 后 `AGENTS.md` 里真的出现该段，工具回包带 diff。
2. 全仓 `grep -r memory-proposals src` 为 0；面板里 `grep -c memory-approve` 为 0。
3. retire/supersede/merge/人工删除都不物理删除原文，且都能从 UI 撤回。
4. 每次写入在面板里有一行 + diff + 撤回入口。
5. `npm run typecheck` 与 `npm test` 全绿，2.6 的新增用例全过。

### 2.8 默认值（都可撤回，除非用户反对）

- AGENTS.md 合并按 `##` heading 覆盖该段、保留其它段；不重排、不删除未提到的内容。
- 受保护记忆的 retire 仍保留「保护」判定，但结果是直接墓碑 + op 里记保护理由，不再事前提问。
- 人工删除改软删（墓碑），物理清理改成显式 purge。
- `agents-md.history` 保留 30 份（与 profile 一致）。

### 2.9 风险

- 自动写 AGENTS.md 等于让 agent 改自己每轮的注入文本（`agent-routes.ts:614`）。安全网是 diff +
  文件历史 + 撤回，**前提是 2.4 第 3 条的 hunk 反向应用做对**——这是本方案里唯一需要新写的
  危险代码，必须单独写测试（文件被人工改过之后撤回）。
- 若撤回只做「整文件写回 before」，人工在两次升格之间的编辑会被吞掉；所以默认走 hunk，整文件写回
  只在 `after` 完全匹配时使用。
- `memory_ops` 目前没有「文件写入」这类 op 的列表视图，2.3 的新端点要保证按 op 类型分页，别把
  500 行窗口当历史用。
