# 033 — 观测指标走 OpenTelemetry，经 /metrics 给 Prometheus 拉

观测页「本机与今日」的 CPU / 内存 / 网络与今日 Focus / Worker 计数此前是纯自研口径：
`src/server/host-metrics.ts` 每秒读 `/proc` 压进 1 小时内存环形缓冲，`/api/host` 与
`/api/host/history` 直接吐 JSON；今日数字是 `src/server/today-stats.ts` 每次请求查
sqlite。用户要求这些指标走标准 OpenTelemetry 那一套，并拍板走 **Prometheus 抓取**：
ctrl 暴露 `/metrics`，`@opentelemetry/exporter-prometheus` 序列化。

## 决定

1. **依赖**：`@opentelemetry/api`、`@opentelemetry/sdk-metrics`、
   `@opentelemetry/exporter-prometheus`、`@opentelemetry/resources`。只要 metrics，
   不引 `sdk-node` / traces / logs。
2. **端点**：`GET /metrics` 挂在 ctrl 现有 7333 服务上（不是 9464 独立端口），
   exporter 用 `preventServerStart: true` + `getMetricsRequestHandler` 接入
   `handleRequest`（`src/server/server.ts`）。这样 Prometheus 只认一个 target，
   也与用户「`curl http://127.0.0.1:7333/metrics` 能看到指标」的验收一致。
3. **鉴权**：`/metrics` 进 `PUBLIC_PATHS`（`src/server/auth.ts`），默认无需 token ——
   Prometheus scrape 通常不带鉴权，指标里只有聚合计数与资源属性，没有任何凭据。
   需要收紧时设环境变量 `CTRL_METRICS_TOKEN`，请求必须带
   `Authorization: Bearer <token>`，否则 401（`src/server/otel-metrics.ts`）。
   注意：`/api/host`、`/api/host/history` 的鉴权没有被放开。
4. **观测页不动**：本地环形缓冲（`HOST_HISTORY_POINTS = 3600`）、`/api/host`、
   `/api/host/history`、`today-stats.ts`、前端 `observe-host.js` 全部保留，
   页面照旧每秒画本地 60 点曲线；`/metrics` 是额外往外给 Prometheus 的通道。
5. **host 指标仍由应用内 `/proc` 采样转 OTel instruments**（不依赖 Collector
   hostmetrics receiver）：读数已有、观测页要 1s 实时、ctrl 未必与 collector 同机。

## 指标

Resource：`service.name=ctrl`、`service.version`、`service.instance.id=<agent>`、
`host.name`、`process.pid`（`target_info` 里可见）。

命名遵循 OTel semconv；Prometheus 侧由 exporter 把 `.` 换成 `_`、counter 加 `_total`：

| OTel instrument | 类型 / 单位 | Prometheus 样本 | 标签 |
| --- | --- | --- | --- |
| `system.cpu.utilization` | ObservableGauge / `1` | `system_cpu_utilization` | — |
| `system.memory.usage` | ObservableGauge / `By` | `system_memory_usage{system_memory_state="used\|available"}` | `system.memory.state` |
| `system.memory.limit` | ObservableGauge / `By` | `system_memory_limit` | — |
| `system.network.io` | ObservableCounter / `By` | `system_network_io_total{network_io_direction="receive\|transmit"}` | `network.io.direction` |
| `ctrl.focus.state_transitions` | ObservableCounter | `ctrl_focus_state_transitions_total{state="done\|dropped"}` | `state` |
| `ctrl.jobs.dispatched` | ObservableCounter | `ctrl_jobs_dispatched_total` | — |
| `ctrl.jobs.settled` | ObservableCounter | `ctrl_jobs_settled_total{outcome="succeeded\|failed\|timeout\|killed"}` | `outcome` |

- host 三个 Observable 回调在 scrape 时读 `latestHostSample()` / `readNetworkTotals()`；
  冷启动第一秒 CPU/网络为 null 时**不发样本**（沿用「取不到就是 —，不写成 0」）。
- 业务三个 ObservableCounter 在 scrape 时读 sqlite 全量累计：
  `focus_state_events` 按 `to_state` 计数；`jobs` 里 `started_at` 非空为 dispatched，
  已结算的按 `classifyJobOutcome`（`src/server/today-stats.ts`，与观测页同一套归类）
  落到 succeeded / failed / timeout / killed。Counter 是**账本至今的累计**，不是
  「今日」——Prometheus 用 `increase(...[1d])` 自己按天算，重启不丢数。
- 没有高基数标签：job id / focus id / 网卡名都不进 label。
- 没有数据时这些家族也会以 0 出现（四个 outcome、两个 state 都固定发）。

## 测试

- `tests/unit/otel-metrics.test.ts`：指标名/类型/标签/数值、累计语义（重复 scrape 不叠
  加）、token 与 405、无账本时只出 host 指标。
- `tests/contract/metrics.test.ts`：带 auth 的 ctrl 起服务，`/metrics` 无 token 200；
  `/api/host` 仍 401、`/api/host/history` 仍走原鉴权且回环形缓冲。
- 既有 `tests/unit/host-metrics.test.ts`、`tests/contract/counts.test.ts` 不改，继续钉住
  观测页的旧链路。

## 工具链现状（调研结论，供以后参考）

- `package.json` 此前无任何 `@opentelemetry/*`；本机也没有 4317/4318/9464 监听、
  没有 otelcol / Prometheus / Grafana 二进制或容器（`127.0.0.1:9090` 只是一个空的
  Java simpleclient `/metrics`，不是后端）。
- 运行中的主进程由 `/root/.local/bin/ctrl-serve` 监管（`dist/cli/index.js`，port 7333）；
  worker 在 focus daemon 进程内运行（`src/runtime/inprocess-worker.ts`），host 指标只在主进程采。
- Prometheus 侧抓取配置：`targets: ["127.0.0.1:7333"]`，`metrics_path: /metrics`；
  若 Prometheus 在别的机器，把 ctrl 监听地址/端口暴露出去并建议设 `CTRL_METRICS_TOKEN`。
