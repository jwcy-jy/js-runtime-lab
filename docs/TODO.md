# 待办与基线

最后更新：2026-12-01 · 基线 `9376e8d` + 本次 performance 转发（未发布）· 单元测试 **136 pass / 0 fail**（16 文件）

这份清单取代 `docs/IMPROVEMENT-PLAN-SANDBOX-EXCLUDED.md`（2026-11-10 的实测快照）。
那份文档被 `.gitignore:51` 当作内部工作笔记忽略，**不在仓库里**，只在本机保留取证；
条目编号（A1–A5 / B1–B7 / C1–C4）继续沿用，但「修了没有」以本文为准。

判定口径只有一条：**能在本机用一条命令复现的才算「还开着」**。写「应该有问题」不算，
因为这份清单的第一版就混进过三条已经不复现的条目。

---

## 已修（可核对）

| 编号 | 修了什么 | 落在哪 |
|---|---|---|
| A2 | 白名单里有、但 `defaultValueFor()` 没有默认值的属性，原本 emit `observed`，现在 emit `missing`；重复读不会把 missing 洗成 observed | `packages/proxy-observer/src/index.mjs` · 891dad8 |
| A1 | `redact()` 转义 key、只打码值、空 key 表原样返回。原实现在 key 带元字符时抛 SyntaxError，在 key 表为空时因正则 `()` 恒真把整串变 `[REDACTED]` | `packages/trace-schema/src/index.mjs` · 891dad8 |
| A3 | `withRetryLimit()` 的额度改为每次调用独立，耗尽时返回带 `error/attempts/humanReview` 的对象，不再返回 `undefined` | `apps/task-router/src/index.mjs` · 891dad8 |
| B4 | analyzer 对缺 `missing_apis` 的 summary 按 `[]` 处理并在 observations 里明说；`location.host.name` 只切第一个点 | `apps/trace-analyzer/src/index.mjs` · 891dad8 |
| A4 | 子进程可读面从项目根收窄到三处：样本目录、`apps/runtime-host/src` + `packages`、本任务 trace 目录。`config/`、`.env*`、`tests/`、`scripts/`、`reports/` 在外。同一清单喂给 `JRL_SPAWN_READ_PATHS` | `apps/runtime-host/src/index.mjs` · 9376e8d |
| C2（一半） | `child.mjs` 现在读 `JRL_MAX_EVENT_BYTES` 做前置钳制，超限事件换成 `{__oversize__:true}` 标记，父进程计入 `summary.oversize_events`，与 `truncated` 分开 | `apps/runtime-host/src/child.mjs` · 9376e8d |
| C3（一部分） | 新增 4 个测试文件 17 条断言：trace-schema、proxy-observer、trace-analyzer、runtime-host-args。总数 117 → 134 | `tests/unit/` · 837/891dad8/9376e8d |

`JRL_TRACE_DIR` 不算 C2 的漏项：`child.mjs` 确实不读它，读它的是
`samples/authorized/crash-tree.mjs:7` 与 `process-tree.mjs:10`（两个样本往 trace 目录写 PID 文件）。

---

## 还开着（按「会不会让人得出错结论」排序）

### P0 · 会让人把没做的事当成做了

**A5 · `config/policy.json` 的 `deny` 数组没有任何执行者。**
全仓检索 `policy.deny` 在 `.mjs` 里 0 命中：`reviewAnalysis()` 读的是 `policy.allow` 与
`policy.reviewRequired`（`packages/policy-engine/src/index.mjs:20-42`），从不读 `deny`；
`loopLimit` 同样 0 命中。网络实际由 `config.net.mode` 控制，而它的默认值是 `off` ——
既不拦也不记。也就是说 `deny: ["network_egress"]` 今天只是一行声明。
两条路：把它接进执行链（谁在哪一步被拦要先定义清楚，算架构改动），或者从
`config/policy.json` 删掉 `deny` 并在 README 明写「策略里没有网络维度」。

**B6 · schema 三件套里两个是空壳。**
`packages/trace-schema/src/index.mjs:27-28` 仍是 `{ parse(s) { return s; } }`。
`TraceEventSchema` 有真校验，但全仓 1 命中 —— 就是定义处。定义了、没接。

**B5 · 策略引擎只在 `scripts/` 里被调用。**
`run-demo.mjs:35`、`run-one.mjs:71`、`net-observe.mjs:157`。`apps/` 下零调用。
`reviewRequired: true` 打出来后没有人消费：网关跑样本时不做这一步审核。

### P1 · 会误导使用者

**B1 · `health_check` 硬编码 REA 工具数与版本。**
`apps/mcp-server/src/index.mjs:121` 写死 `toolCount: '66 (gateway)'` 与
`version: '6.5.0'`；同一处每次健康检查真跑一次 `list_strings` 探活，实测 3.1–3.4 s。
工具数的真值在网关自己的 `data/tools-model.json`（207）。健康检查是高频调用，探活应该挪出去。

**B2 · `npm run runtime:serve` 是空壳。**
`package.json:21` 仍指向 `apps/runtime-host/src/index.mjs`，该文件全文只有 export，
无 `createServer`、无 `listen`，执行即 exit=0。`config/default.json:9` 的 `port: 8731`
与 `.env.example` 的 `JS_RUNTIME_PORT` 描述的是一个并不存在的常驻服务。
要么删脚本与端口声明，要么真写一个 server —— 现状最糟：配置在描述虚构的运行形态。

**B3 · 报告不区分实测与推断。**
`apps/report-engine/src/index.mjs` 通篇只渲染 analysis 的四段产物，
`summary.sandbox` / `job_assigned` / `truncated` / `oversize_events` 一个都没进报告。
读者看到「状态：completed」，看不到「哪个沙箱、有没有被截断」。

**B7 · 四个样本稳定失败，且是设计使然 —— 但没有一处文档说明。**
本轮逐个复跑 19 个样本，结果与改动前完全一致（`git stash` 前后对照）：

| 样本 | 状态 | 真实原因 |
|---|---|---|
| `crash-tree.mjs` | failed | `spawn` 被 broker 以 `mode_deny` 拒绝，样本把拒绝当致命错误 |
| `process-tree.mjs` | failed | 同上 |
| `mem-pressure.mjs` | failed | Job Object 内存上限生效，`Buffer.alloc` 抛 `RangeError: Failed to allocate memory` |
| ~~`net-fetch-probe.mjs`~~ | ~~failed~~ → **completed** | 已修：根因不在 net-observer（`mode: off` 时它根本不装钩子），在 proxy-observer 用纯假对象顶替了 `performance`。见下 |

前三个是**预期拒绝**，fast-fail 语义正确；但它们出现在 `run-one` 里与真失败长得一样。
`net-fetch-probe` 那条不是设计使然，是真 bug：`packages/net-observer/src/index.mjs:122-136`
只在 `passthrough` 分支把原生 `performance` 还回去，而 `mode: off`（默认）时**不装任何钩子**，
所以恢复逻辑压根没跑；真正的肇事者是 `packages/proxy-observer/src/index.mjs` 把
`globalThis.performance` 换成了纯假 Proxy，undici 在响应结束时调
`performance.markResourceTiming()` 落到白名单外那条分支、拿到 `undefined` 就崩。
**已修**：proxy-observer 现在把原生 `performance` 上真实存在的成员转发给真实现，并记
`hint: 'native passthrough'`；原生也没有的成员仍记 `missing`。回归后该样本 `completed`（ev=2）。

### P2 · 工程卫生

**C1 · `apps/report-engine` 仍无 `package.json`。** 根 `workspaces` 声明 `apps/*`，
这个无名字目录会被收进 workspace。其余 5 个 apps 子包都有。

**C4 · 每个任务起一次 PowerShell 的固定开销没有复测。** 第一版实测 4 个 1200 ms 样本
串行墙钟 14915 ms（理论 4.8 s）。改动不涉及这里，数字应按原样看待，未复测。

**C3 剩余 · 仍然零测试的模块：** `sandbox/runner`、`policy-engine`、`report-engine`、
`mcp-server`、三个 adapter、`env-core`（仅有 allow-list 断言）。

---

## 排期建议

1. **先做 A5 的取舍**（删声明 / 或接执行链）。它决定 README 里「策略」这两个字到底指什么：
   今天 `deny: ["network_egress"]` 没有任何执行者，网络实际由 `net.mode` 管、默认 `off`。
   要么把 `deny` 接进执行链（先定义谁在哪一步被拦，算架构改动），要么删掉它并在 README
   明写「策略里没有网络维度」。`net-fetch-probe` 的崩溃与此无关，已单独修完。
2. **B6 + B3 一起做**：给 summary/result 写真校验，并让报告把隔离状态与是否截断渲染出来。
   这两条合起来才让「报告说了什么」与「实际发生了什么」对得上。
3. **B1 + B2 一起做**：都是「配置声明了一个不存在的形态」，一次改完。
4. **C1 一行补上**，顺手。
5. **v3.0.0 isolate-low 排在以上之后**。它只买到写隔离（见
   [`design-v2.0.0-isolation.md`](./design-v2.0.0-isolation.md) §9），
   优先级低于「现有结论对不对」。v3.1.0 的 AppContainer 收益更窄，
   且 Node 在 AC 下起不来，暂缓。

---

## 怎么看这份清单

每条都附了文件与行号。行号会随重构漂移，检索关键词比行号可靠：
`policy.deny`、`'66 (gateway)'`、`createServer`、`parse(s) { return s; }`、
`markResourceTiming`。
