# 待办与基线

最后更新：2026-12-07 · 基线 `main` = `0408ef9` · 单元测试 **253 条：251 pass / 0 fail / 2 skipped**（29 文件）。
Linux 侧实测来自 CI：run **47756935450**（sha `c309ff0`）的两格 ubuntu-latest 都是
`tests 251 / pass 251 / skipped 0`，其中 `End-to-end demo (linux, bwrap…)` 也是 success（bwrap 真跑起来了）。
那次之后又补了 2 条仓库卫生断言（重复一级标题 / TODO 头行算术），所以现在是 253 条。
Windows 上那 2 条 skip 是 bwrap 端到端，没有命名空间可测 —— skip 不是通过，它只说明这一次没测。

这份清单取代 `docs/IMPROVEMENT-PLAN-SANDBOX-EXCLUDED.md`（2026-11-10 的实测快照）。
那份文档被 `.gitignore:51` 当作内部工作笔记忽略，**不在仓库里**，只在本机保留取证；
条目编号（A1–A5 / B1–B7 / C1–C4 / D1–D2）继续沿用，但「修了没有」以本文为准。

判定口径只有一条：**能在本机用一条命令复现的才算「还开着」**。写「应该有问题」不算，
因为这份清单的第一版就混进过三条已经不复现的条目。

---

## 已修（可核对）

| 编号 | 修了什么 | 落在哪 |
|---|---|---|
| B3 · A5（报告侧） | 报告首次渲染 `summary.sandbox` / `job_assigned` / `oversize_events`（缺失写 `_未记录_`，不写 `false`），并新增「执行归属」表：每条动作标 `enforced-by <层>` 或 `declared-only`。表由 `packages/policy-engine/src/enforcement.mjs` 的 `ENFORCEMENT` 驱动，与 README 那段散文读同一份数据，措辞不会漂。三个 deny 项指向 child broker `spawn.mode` / permission model read allow-list / `net.mode`+net observer；四个补环境动作是 `declared-only`；未知动作也按 `declared-only`（未知不该被读成安全）。新增 `tests/unit/report-render.test.mjs` 8 条 —— 在此之前 `tests/` 里 grep `renderReport` 是**零命中**，报告格式从来没被测过 | `apps/report-engine/src/index.mjs` · `packages/policy-engine/src/enforcement.mjs` · 三个 scripts · 本轮 |
| 脱敏 | 全库扫描四类（凭证 / 隐私 / 本机路径 / 内网拓扑）：真命中 5 处，全在 `tests/manual/p0/p01-standalone.sh`（钉死的 node 路径 + 仓库根）与 `docs/design-v2.0.0-isolation.md`（账户名、两个 node 路径、一个 AppContainer SID）。改为脚本自解析 + `%USERPROFILE%` 语汇 / `<node-22-install>` / `<node-26-install>` / `<appcontainer-sid>` 占位（账户名一律不出现，也不做只遮前几位的半遮写法）；`.gitignore` 补 `*.jks` `id_rsa*` `.ssh/`。判定不动的：`C:/Windows*` 与 `C:/Users/Public`（探测目标）、`S-1-16-8192`/`S-1-16-4096`（公开常量）、`Bearer value-123`（合成串）、`tools/dsh-rea-mcp-lite/...`（另一工具的项目名，属默认值） | `tests/manual/p0/p01-standalone.sh` · `docs/design-v2.0.0-isolation.md` · `.gitignore` · 本轮 |
| A2 | 白名单里有、但 `defaultValueFor()` 没有默认值的属性，原本 emit `observed`，现在 emit `missing`；重复读不会把 missing 洗成 observed | `packages/proxy-observer/src/index.mjs` · 891dad8 |
| A1 | `redact()` 转义 key、只打码值、空 key 表原样返回。原实现在 key 带元字符时抛 SyntaxError，在 key 表为空时因正则 `()` 恒真把整串变 `[REDACTED]` | `packages/trace-schema/src/index.mjs` · 891dad8 |
| A3 | `withRetryLimit()` 的额度改为每次调用独立，耗尽时返回带 `error/attempts/humanReview` 的对象，不再返回 `undefined` | `apps/task-router/src/index.mjs` · 891dad8 |
| B4 | analyzer 对缺 `missing_apis` 的 summary 按 `[]` 处理并在 observations 里明说；`location.host.name` 只切第一个点 | `apps/trace-analyzer/src/index.mjs` · 891dad8 |
| A4 | 子进程可读面从项目根收窄到三处：样本目录、`apps/runtime-host/src` + `packages`、本任务 trace 目录。`config/`、`.env*`、`tests/`、`scripts/`、`reports/` 在外。同一清单喂给 `JRL_SPAWN_READ_PATHS` | `apps/runtime-host/src/index.mjs` · 9376e8d |
| C2（一半） | `child.mjs` 现在读 `JRL_MAX_EVENT_BYTES` 做前置钳制，超限事件换成 `{__oversize__:true}` 标记，父进程计入 `summary.oversize_events`，与 `truncated` 分开 | `apps/runtime-host/src/child.mjs` · 9376e8d |
| B6 | `TraceSummarySchema` / `TaskResultSchema` 实装校验（字段清单对齐 runtime-host 的 summary 字面量）；`runtime-host` 落盘前 parse，`analyzer` 用不抛的 `summaryProblems()` 体检并把问题写进 observations，报告首屏渲染 `contract_ok` | `packages/trace-schema/src/index.mjs` · `apps/runtime-host/src/index.mjs` · 本轮 |
| B3（一部分） | 报告不再手搓 summary：`run-demo.mjs` 原来把 `duration_ms` 写死 0、`truncated` 写死 false，现在用刚写盘并过 schema 的那一份；概览区新增契约告警 | `scripts/run-demo.mjs` · `apps/report-engine/src/index.mjs` · 本轮 |
| D2 | `missing_apis` 的生成抽成纯函数 `missingApisFromEvents()` 并加断言钉住「同一份 events 两次调用逐字节相等」；schema 拒绝重复项；analyzer 与 events 对账，不一致就写进 observations | `apps/runtime-host/src/index.mjs` · 本轮 |
| D1 | 每条事件带 `caller`（形如 `文件@函数`，不含路径与行列号）：`emit()` 取栈里第一个不在垫片内的帧，整条栈都在垫片内时记 `shim:<file>`，认不出记 `unattributed`，旧 trace 记 `<none>`。`summary.callers` 存分布，analyzer 与报告都渲染它；只有库在读的缺失项标 `only_library_reads`。另加一次性 `globalThis.preexisting` 快照，用来区分「宿主本来就有的」与「垫片补的」 | `packages/proxy-observer/src/index.mjs` · `apps/runtime-host/src/index.mjs` · 本轮 |
| C3（一部分） | 新增 7 个测试文件；`trace-contract` 12 条 + `proxy-observer` 9 条 + `policy-review` 6 条 + `mcp-health` 8 条。总数 117 → **168**（21 文件） | `tests/unit/` · 837/891dad8/9376e8d/本轮 |
| B1 | `health_check` 不再写死 `'66 (gateway)'` 与 `'6.5.0'`：工具数从 `data/tools-model.json` 读（数组长度优先），读不到是 `null`；探活改为显式 `{"probe":true}`；**没探活时 `available` 是 `null` 而不是 `false`** —— 「没查」与「查了不通」是两件事 | `apps/mcp-server/src/health.mjs` · `index.mjs` · 本轮 |
| B2 | 删掉 `runtime:serve` 脚本、`config/default.json` 的 `port: 8731`、`config-loader` 里的 `JS_RUNTIME_PORT` 与 README 的同类声明；`skills/javascript/js-trace/SKILL.md` 的命令改为 `run-one.mjs`。这个仓库没有常驻服务，就不该留一个端口的描述 | `package.json` · `config/default.json` · `packages/config-loader/src/index.mjs` · 本轮 |
| CI 红 | `tests/unit/trace-contract.test.mjs:168` 的跳过判据写成 `if (!(await probeSandbox()))`，而 `probeSandbox()` 返回的是 `{available, reason}` —— 对象恒真，于是 ubuntu 两格不跳过、照跑、拿到 0 个事件再断言失败（run 46576892187 / 46578042257）。改为读 `.available` 并把 `reason` 写进 skip 消息 | `tests/unit/trace-contract.test.mjs` · 本轮 |
| 许可 | 新增 `scripts/check-licenses.mjs`：无 `vendor/` `third_party/`、所有 manifest 只依赖 workspace 包、除 MIT 外不得出现别的许可头。接进 `npm test` 与 CI，紧挨着已有的密钥路径检查 | `scripts/check-licenses.mjs` · `package.json` · `.github/workflows/ci.yml` · 本轮 |
| B7 | 预期失败从注释变成可判定的机制：`samples/authorized/expectations.json` 每个样本给一组针对 trace 的谓词 + `why` + `disconfirmed_by`；`run-one` 新增第四态退出码 **3**（谓词全中）/ 1（声明没复现，逐条打印未命中的谓词，并明确「在声明被改正前，这算真失败」）/ 1（声明过却跑通了，报 stale declaration）；`scripts/check-expectations.mjs` 静态校验（只读 `status` 的声明直接判错——同状态下换个原因失败会照样命中）并可 `--traces` 用现有 trace 复现。谓词可读字段是白名单（按根字段判），嵌套只允许白名单根下的子路径。实测：crash-tree / process-tree 命中 `spawn_denied>=1` + `byReason.mode_deny>=1` + `error_text` 匹配 `spawn denied: mode_deny`；mem-pressure 命中 `spawn_denied==0` + `error_text` 匹配 `Failed to allocate memory`。**mem-pressure 的 `summary.exceptions` 是空的**（错误只在 result.json 的 `error` 与 stderr 里），所以它的谓词不能用 exceptions | `apps/trace-analyzer/src/expectations.mjs` · `scripts/check-expectations.mjs` · `scripts/run-one.mjs` · `tests/unit/expectations.test.mjs` · 本轮 |
| Linux 沙箱 | `probeSandbox()` 原来在非 Windows 上直接答 `{available:false, reason:'platform linux not supported'}` —— 也就是「CI 用的那个平台完全没有隔离」，且三个**因为沙箱才失败**的样本在 Linux 上被记成普通失败。新增 `apps/runtime-host/src/sandbox/bwrap.mjs`（`--ro-bind / /` + 一个可写 `--bind` 给 trace 目录、`--unshare-pid --die-with-parent --new-session` 回收整树、`net.mode=off` 时 `--unshare-net`、内存/进程数走 cgroup v2 `systemd-run --user --scope`），`runner.mjs` 改为按平台派发的 provider 分发器，两边返回同一信封，`sandbox` 字段说明这次是谁执行的。`summary.isolation` 记录四个面各自由谁保证（`ro-bind`/`namespace`/`hooks-only`/`systemd-scope`/`unsupported`）；`exit 137` 且有内存上限时状态记 `resource_limit`。实测排除 `prlimit --as`：V8 启动即预留地址空间，150/250/400MB 都在样本加载前就崩。新增 `tests/unit/sandbox-provider.test.mjs` 6 条（4 条纯函数契约任何平台都跑，2 条端到端无 bwrap 则 skip）。见 `docs/run-on-linux.md` | `apps/runtime-host/src/sandbox/bwrap.mjs` · `runner.mjs` · `apps/runtime-host/src/index.mjs` · `packages/trace-schema/src/index.mjs` · `apps/report-engine/src/index.mjs` · 本轮 |
| 入口边界 | `scripts/run-one.mjs` 与 `scripts/net-observe.mjs` 原来只做 `path.resolve(ROOT, arg)` + `existsSync`，跑什么都行。新增 `scripts/lib/sample-path.mjs`：先把 root 折成 realpath（`os.tmpdir()` 给的 8.3 短名会让合法路径被判成越界），再按分隔符感知的前缀判定是否在 `samples/` 下，两个错误码 `SAMPLE_OUTSIDE` / `SAMPLE_MISSING`。`tests/unit/sample-path.test.mjs` 8 条（`../`、仓内非 samples 文件、`samples-other/` 兄弟目录、符号链接外指） | `scripts/lib/sample-path.mjs` · 两个入口 · 本轮 |
| lockfile / lint | CI 从首个提交起就不 install，仓库没有 `package-lock.json`，所以 `workspace:*` 那种 `EUNSUPPORTEDPROTOCOL` 藏了很久。补 `package-lock.json`（lockfileVersion 3，15 个 workspace 链接、零外部依赖），CI 改 `npm ci --no-audit --no-fund` + `cache: npm`，`pre-push` 拒绝「staged 了 package.json 却没有 lockfile」的推送，`check-gitignore` 的 MUST_TRACK 收进 lockfile。`npm run lint` = `check-syntax.mjs`（`node --check` 每个 tracked `.mjs`/`.cjs`）+ `check-module-size.mjs`（28 KB，`tests/` 下 32 KB） | `package-lock.json` · `scripts/check-syntax.mjs` · `scripts/check-module-size.mjs` · `.github/workflows/ci.yml` · `.githooks/pre-push` · 本轮 |
| trace 原子化 | `runTask` 先 `mkdir(traceDir)` 再在末尾写三件套，中间任何抛出（schema 拒绝、长跑被杀）都留下一个「像 trace 却没有 summary.json」的目录 —— `traces/` 里确实有 2 个（`one-spawn-probe-1795948168064/182355`，已删）。改为写 `<traceDir>.partial`，三件套齐了才 `rename` 到位；`finally` 丢弃 staging，`installStagingGuard` 在 SIGINT(130)/SIGTERM(143) 清理，三个入口启动时扫掉超过 1 分钟的 `.partial`（`kill -9` 拦不住）。`tests/unit/trace-atomicity.test.mjs` 7 条 | `apps/runtime-host/src/trace-dir.mjs` · `apps/runtime-host/src/index.mjs` · 三个入口 · 本轮 |
| 平台口径 | `probeSandbox()` 原来对「平台没有 provider」与「有 provider 但起不来」答同一个 `{available:false, provider:'none'}`，macOS 与「Linux 没装 bwrap」读起来一样。新增 `platformSupport(platform)`（只认 win32/linux），每个返回分支带 `supported`，不支持时 `reason` 指向新的 `docs/platforms.md`（三态表 + 每个入口在无 provider 时的行为）。`tests/unit/sandbox-provider.test.mjs` 加 2 条 | `apps/runtime-host/src/sandbox/runner.mjs` · `docs/platforms.md` · `README.md` · 本轮 |
| 仓库卫生 | 新增 `SECURITY.md`（什么算漏洞：逃逸 / `isolation` 谎报 / trace 冒充 / env 泄漏 / 谓词可空过；什么不算：样本崩溃、macOS 无 provider）、`.github/ISSUE_TEMPLATE/{bug_report,config}.yml`（下拉平台、要 probe 输出、关掉空白 issue）、README 顶部 `## Where to read what` 索引、两个最大模块头部的出口清单。`tests/unit/repo-hygiene.test.mjs` 8 条把「文档与仓库对不上」变成红灯（含 Quick start 里的用例数 vs `tests/unit` 文件数） | `SECURITY.md` · `.github/ISSUE_TEMPLATE/` · `README.md` · `tests/unit/repo-hygiene.test.mjs` · 本轮 |
| C1 | `apps/report-engine` 补上 `package.json`（依赖只有 `@js-runtime-lab/policy-engine`，即 `:4` 实际 import 的那一个）。顺带查出更早的洞：三份 manifest 的 `workspace:*` 是 pnpm/yarn 协议，npm 从首个提交起就不认（`EUNSUPPORTEDPROTOCOL`），而 CI 从不 install、也没有测试解析过 manifest，所以从没被发现。三处改为 `"*"`；新增 `tests/unit/workspace-manifests.test.mjs` 4 条：禁止非 npm 协议、`@js-runtime-lab/*` 必须指向真实目录、npm 离线 `--dry-run` 必须解析整张图、以及一棵写着 `workspace:*` 的 fixture 树必须被拒（护栏要能失败）。实测：修前 `npm install --dry-run` 退出 1，修后退出 0 且 `added 15 packages`；在仓库副本里真跑 `npm install --offline` 后 `npm ls --workspaces --depth=0` 列出 15 个包，`report-engine` 的 policy-engine 显示 `deduped` | `apps/report-engine/package.json` · `apps/runtime-host/package.json` · `apps/trace-analyzer/package.json` · `tests/unit/workspace-manifests.test.mjs` · 本轮 |
| B5（一部分） | `policy-engine` 新增 `reviewOutcome()`：每条建议带裁决、`applied` 恒为 false、策略读不到时全判 deny。网关 `invoke_tool run_sample` 不再原样透传 `analysis.recommendations` | `packages/policy-engine/src/index.mjs` · `apps/mcp-server/src/index.mjs` · 本轮 |

`JRL_TRACE_DIR` 不算 C2 的漏项：`child.mjs` 确实不读它，读它的是
`samples/authorized/crash-tree.mjs:7` 与 `process-tree.mjs:10`（两个样本往 trace 目录写 PID 文件）。

---

## 还挂着，但性质变了：不是缺陷，是口径

**A5 · `config/policy.json` 的 `deny` 是审计口径，不是执行路径。**

事实没变：全仓检索 `policy.deny` 在 `.mjs` 里 0 命中，`reviewAnalysis()` 只读 `allow`
与 `reviewRequired`（`packages/policy-engine/src/index.mjs:20-42`），`loopLimit` 同样 0 命中。

结论改了：**不给它写执行器**。`deny` 里那三项（`exec_system_command` /
`read_arbitrary_file` / `network_egress`）已经被 L0–L3 实际拦住，而 `reviewAnalysis()` 是
**事后**对分析结果裁决 —— 它的位置本来就不在执行路径上。硬接一个执行器，是让两套机制
抢同一件事的解释权，还会掩盖「哪一层在真正拦」这个更重要的信息。

该做的是把它降级成审计口径：报告里逐项标注这条 deny 由谁执行
（`job-object` / `permission-model` / `child-broker` / `net-observer`），
执行者为空时标注 `declared-only`。**报告不能把声明当执行** —— 这与
kitsune 那条「标记跨层不一致」的判据是同一件事。
剩余工作已清零：README 的 policy 段（79e14ce）与报告侧逐项标注（本轮）都做了。
报告里的表由 `packages/policy-engine/src/enforcement.mjs` 的 `ENFORCEMENT` 驱动，
README 那段读的是同一份事实 —— 散文与报告不再各说一套。

---

## 已评估、不做（冻结）

**v3.0.0 isolate-low / v3.1.0 AppContainer。**

理由不是难度，是**它守的门是关着的**：低完整性级别只在非 Node 子进程上产生收益
（Node 子进程的写入早被 `--allow-fs-write=traceDir` 卡死），而非 Node 子进程在当前配置下
根本起不来 —— `config/default.json` 的 `spawn.mode` 是 `deny`，`allowNode:true` 只管 node。

而且低 IL 只买到写隔离：读（`win.ini`、仓库 `package.json`）与网络（http/https 均 200）
都不受影响 —— 详见 [`design-v2.0.0-isolation.md`](./design-v2.0.0-isolation.md) §9.3 的双跑对照表。
真要跑不可信代码，业界的答案是换运行时（isolated-vm 的独立 V8 Isolate，或 quickjs-emscripten
的 WASM 沙箱），不是加操作系统级的访问限制。

那份 §9 的实测记录**保留**，性质从「v3.0.0 的前置取证」变成「我们试过、并且知道为什么不做」。
它值钱的地方正是挡住下一轮有人再问一遍。

**已写进 README（`## Deliberately not built`，043872c 之后）。** 冻结不能只活在 TODO 里：
TODO 是内部账本，而「为什么没有低完整性子进程」是**使用者**会问的问题，答案必须在他们读的地方。
README 那段带的是数字而不是结论 —— 低 IL 下 `win.ini` 与仓库 manifest 读出来逐字节相同、
两个 `fetch` 目标都 200、`runas /trustlevel` 三档全 exit 1、AppContainer 里 Node 死在
`lstat 'D:\'`。同时点明它对本仓库是空转：`spawn.mode: deny` 之下非 Node 子进程根本起不来。

---

## P0 · 会让人把没做的事当成做了

_（本轮已清空。D1 见「已修」表；B5 的出口部分已修 —— 网关现在把 `reviewOutcome()` 的
裁决与建议一起返回。剩下的是 A5 那条口径工作：报告里逐项标注每条 deny 由哪一层执行。）_

---

## P1 · 会误导使用者

_（B1 与 B2 已于本轮修掉，见「已修」表。B1 的实质不是数字写错，而是「没查」被
写成了「查过」：`available` 现在没探活时是 `null`。B2 选了删——这个仓库本来就没有常驻服务，
一个按样本起进程的运行时不该声明端口。SKILL.md 里那句 `npm run runtime:serve` 也一并改了。）_

**B3 · 报告仍然不渲染隔离状态与截断计数。** —— _已修完，见「已修」表。_

**B7 · 三个样本稳定失败，且是设计使然 —— 但没有一处文档说明。** —— _已修完，见「已修」表。判据不是文件名也不是 status，是谓词；另加一条断言防止有人把声明写回只读 status 的形状。_

| 样本 | 状态 | 真实原因 |
|---|---|---|
| `crash-tree.mjs` | failed | `spawn` 被 broker 以 `mode_deny` 拒绝，样本把拒绝当致命错误 |
| `process-tree.mjs` | failed | 同上 |
| `mem-pressure.mjs` | failed | Job Object 内存上限生效，`Buffer.alloc` 抛 `RangeError: Failed to allocate memory` |
| ~~`net-fetch-probe.mjs`~~ | ~~failed~~ → **completed** | 已修：根因不在 net-observer（`mode: off` 时它根本不装钩子），在 proxy-observer 用纯假对象顶替了 `performance` |

前三个是**预期拒绝**，fast-fail 语义正确；但它们出现在 `run-one` 里与真失败长得一样。

---

## P2 · 工程卫生

**C4 · 每个任务起一次 PowerShell 的固定开销没有复测。** 第一版实测 4 个 1200 ms 样本
串行墙钟 14915 ms（理论 4.8 s）。改动不涉及这里，数字应按原样看待，未复测。

**C3 · 已清零。** 最后一个零测试模块是 `apps/mcp-server` 的 JSON-RPC 主循环：它不是没写测试，
是**没法**写 —— `handle()` 住在 `index.mjs` 里，而那个文件在模块作用域 `await` config-loader、
挂 `stdin` 监听、往 `stdout` 写，import 它等于启动一个网关进程。本轮把协议分支剥到
`apps/mcp-server/src/rpc.mjs`（`createHandler({ healthCheck, loadState, saveState, invokeTool })`，
四件有副作用的事全注入），`tests/unit/mcp-rpc.test.mjs` 12 条；三个 adapter 由
`tests/unit/adapters.test.mjs` 9 条覆盖。总数 **205 → 226**（24 → 26 文件）。

> 主循环最要紧的一条不是分支覆盖，是**顺序**：未知能力组必须在 `saveState` 之前返回 `-32602`，
> 否则一次测试就会改写 `config/mcp-state.json` —— 那个文件被 `.gitignore:23` 忽略，
> 写坏了 git 不会给任何提示。`activate_tool_group 未知组` 那条断言的就是「`saved` 仍为空」。

---

## 排期建议

1. ~~C3 剩余~~ —— 已清零，见 P2。
2. ~~v3.0.0 isolate-low 冻结~~ —— 已写进 README 的 `## Deliberately not built`（详见下条）。

1. ~~入口边界 / lockfile / lint / CI~~ —— 已修，见「已修」表。
2. ~~trace 原子化 / 平台口径 / 仓库卫生~~ —— 已修，见「已修」表。

排期为空。剩下的都是**新的**判断，不是欠账：没有一条已知缺陷挂着。

这一轮之后多了一条常驻门禁：`npm run lint` 与 `tests/unit/repo-hygiene.test.mjs`。
它们不是"再测一遍行为"，而是把两类最容易烂的东西钉住 —— 模块尺寸与文档/仓库的一致性。
加新模块时先看 `check-module-size.mjs` 的两档阈值，别等到越线才想拆。

---

## 怎么看这份清单

每条都附了文件与行号。行号会随重构漂移，检索关键词比行号可靠：
`policy.deny`、`'66 (gateway)'`、`createServer`、`missingApisFromEvents`、
`summaryProblems`、`markResourceTiming`、`contract_ok`、`callerBreakdown`、`captureCaller`、
`reviewOutcome`、`policy_loaded`、`applied`、`ENFORCEMENT`、`enforcementFor`、`enforcementLabel`、
`declared`、`renderSandbox`、`expectations.json`、`expectationFor`、`buildView`、
`disconfirmed_by`、`expected_failure`、`unexpected_pass`。
