# ctrl mock backend

仅用于前端改版演示：静态托管 `src/web/public`，并把页面用到的 `/api/*` 全部用内存数据答掉，不连 pi SDK、不连 SQLite、不调用模型。

## 启动

```bash
PORT=7399 HOST=127.0.0.1 node mock/server.mjs
# 打开 http://127.0.0.1:7399/
```

## 覆盖的接口

- `GET /api/v1/agent`、`/agent/events`、`/agent/inbox`、`POST /agent/messages`、`/agent/abort`
- `GET /api/v1/counts`、`/api/v1/jobs`、`/api/v1/jobs/:id`
- `/api/v1/focus`（列表 / 新建 / ack / amend）、`/api/v1/questions`
- `/api/v1/memories`、`/api/v1/memory-ops`
- `/api/v1/settings`、`/api/v1/dev-mode`、`/api/v1/autonomy`、`/api/v1/version`、`/api/v1/update`
- `/api/v1/observe`、`/api/v1/observe/cost`、`/api/v1/host`、`/api/v1/diagnostics`
- `GET /api/v1/stream`（SSE，发 `hello` / `snapshot`，发送消息后会广播 `inbox.update`、`events.append`）

## 数据

- 4 条 focus（doing / open / blocked 带提问 / review 未读 / done）
- 3 个 job（running / queued / exited）+ 1 个 focus actor
- 4 条记忆（live / raw / superseded，含 pinned）
- 14 条时间线事件（用户、助手、工具调用、focus 交付通知）
