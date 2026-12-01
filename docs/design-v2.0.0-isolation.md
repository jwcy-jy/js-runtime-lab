# js-runtime-lab v2.0.0 隔离架构设计方案

> 状态：**已落地并发布**。四个提交全部合入，`tag v1.4.0` 已发布；本文保留为设计记录，不是待办。
> 目标版本：v2.0.0（child_process 边界 + 补 tls/http2）
> 基线：v1.3.0 / 0922452 → 落地于 v1.4.0 / 32f3dc0，Node 22.22.2，Windows 11 家庭版（非管理员）实测
> 后续：v3.0.0「非 Node 子进程受控放行」的实测结论见 §9
> 仓库：https://github.com/jwcy-jy/js-runtime-lab

---

## 0. 结论先行

三句话：

1. **`child_process` 不能靠「拦住」解决，只能靠「接管」。** Node 22 的 permission model 没有给子进程出口做策略的能力 —— 它只有 `--allow-child-process` 这个全开/全关的开关。所以 v2.0.0 的做法是：默认全关；真需要时由一个**受信的 broker** 代替样本去 spawn，argv 由 broker 构造，样本只能提供「目标 + 参数」，拿不到「标志位」。
2. **不接管就必然有提权口。** 实测：只要开了 `--allow-child-process`，样本可以 spawn 一个带 `--allow-fs-read=*` 的 node，读遍 `C:/Windows`（见 §1 第 7 条）。这不是理论风险，是本机可复现的结果。
3. **非 Node 子进程在 v2.0.0 里只能「默认拒绝」，做不到「受控放行」。** Node permission model 对 `powershell.exe` 毫无约束力（实测能读 `C:\Windows\win.ini`）。当时把「真正的受控执行」记成 v3.0.0 的 Restricted Token / AppContainer —— **这条已被 §9 的实测改写**：Restricted Token 与 `CreateProcessAsUser` 在非管理员下根本起不了进程；低完整性级别能起来，但只买到写隔离；AppContainer 能起来且隔离强，但 Node 在它下面无法运行。v3.0.0 因此只做低 IL 一档。

---

## 1. 现状证据（全部本机实测，Node 22.22.2）

父进程基线：`node.exe --permission --allow-fs-read=. [--allow-child-process]`

| # | 探测 | 结果 | 含义 |
| --- | --- | --- | --- |
| 1 | `spawn` / `spawnSync` / `exec` / `execFile` / `execFileSync` / `fork` | 全部 `ERR_ACCESS_DENIED`，`permission:'ChildProcess'` | 默认关时六个入口口径一致，无漏网 |
| 2 | `new Worker(...)` | `ERR_ACCESS_DENIED`，`permission:'WorkerThreads'` | 线程层也关了 |
| 3 | `process.binding` / `process.dlopen` / `inspector.open` | `ERR_ACCESS_DENIED` / `ERR_DLOPEN_DISABLED` | 旁路封住 |
| 4 | `vm.runInThisContext` | **OK** | 能骗过 trace，逃不出 fs/net |
| 5 | `--permission` 是否传递给 Node 子进程 | **继承**（子进程不给 flag 也拒 fs） | 边界会往下传 |
| 6 | `--allow-child-process` 是否继承 | **不继承**（孙进程 spawn 被拒） | 只放行一代 —— 也是我们要利用的特性 |
| 7 | 样本 spawn `node --allow-fs-read=*` | **`READ_WINDOWS_OK`** | **提权口，v2.0.0 必须堵** |
| 7b | 同上 `--allow-fs-read=C:/Windows` / `=C:/` | 均 `READ_WINDOWS_OK` | 不止 `*`，任意路径都能自授 |
| 7c | 同上 `--allow-fs-read=/` | `READ_DENIED` | `/` 不是有效模式，唯一的好消息 |
| 8 | 样本 spawn `node --no-permission` | `ERR_MISSING_OPTION: --permission is required` | 「关掉权限模型」这条路已经被 Node 自己封了 |
| 9 | 样本设 `NODE_OPTIONS=--allow-fs-read=/` | `READ_DENIED` | 环境变量加宽无效 |
| 10 | 样本 spawn `powershell.exe -Command Get-Content C:\Windows\win.ini` | **status=0，读到内容** | 非 Node 子进程完全不受约束 |
| 11 | 样本 spawn `icacls.exe C:\Windows\win.ini` | status=0，读出 ACL | 同上，可枚举权限 |
| 12 | Job Object `ActiveProcessLimit=1` | `SPAWN_THROW UNKNOWN` | 宿主自身占满配额，**limit 要减 1 算预算** |
| 13 | Job Object `ActiveProcessLimit=2` | `SPAWNED_OK` | 预算 1 = limit 2 |
| 14 | 沙箱内读 `./package.json`（相对 cwd） | `ERR_ACCESS_DENIED`，`process.cwd()` = `%TEMP%\jrl-sbx-<pid>-<ts>-<rnd>` | 子进程 cwd 是**每次新建的临时目录**，不是仓库根 —— 相对路径读不到仓库文件属设计使然，不是 bug |
| 14b | 沙箱内读 `<repo>/package.json`（绝对） | `OK 876`，`README.md` → `OK 20940` | `--allow-fs-read` 白名单对绝对路径正常工作 |
| 15 | preload + `--import` 注入 hook，再跑子进程 | `NET_BLOCKED` / `HTTP_BLOCKED` 生效 | 监督式 spawn 技术可行 |
| 16 | 不注 preload 的子进程 | `CHILD_NET ECONNREFUSED`（拿到原始 connect） | 不注入 = 完全没有边界 |

性能基线（15 次取均值，同一台机）：

```
bare node -e 0                 : 59.0 ms
--permission only              : 61.4 ms   (+2.4)
--permission + --import preload: 99.3 ms   (+40.3)
```

即：**每多一层监督，每个子进程多付约 40ms。** 这是 v2.0.0 全部代价里最硬的一条，后文 §6 会用它算预算。

---

## 2. 威胁模型

v1.3.0 的边界只覆盖「样本自己在本进程内联外」。样本一旦拿到子进程能力，有三条独立逃逸路：

```
                    ┌─────────────────────────────────────┐
   T1 标志位自授 ────▶│ spawn(node, ['--allow-fs-read=*'])  │──▶ 读任意文件
                    ├─────────────────────────────────────┤
   T2 异构可执行 ────▶│ spawn(powershell, [...])            │──▶ 权限模型管不着
                    ├─────────────────────────────────────┤
   T3 前置绕过   ────▶│ spawn(node, [script]) 不带 preload  │──▶ net hook 全失效
                    └─────────────────────────────────────┘
```

- **T1 标志位自授**：Node 不区分「谁给的 flag」，命令行长什么样就怎么生效。
- **T2 异构可执行**：permission model 是 Node 自己的实现，`powershell.exe` 不认它。
- **T3 前置绕过**：hook 是运行时装上去的，子进程默认不带。实测第 16 条。

三条路共同的根因是同一个：**样本手里握着「启动参数」这个控制面**。所以修复方向不是加检查，是**把控制面收走**。

---

## 3. 目标架构：四层，控制面自上而下单向

```
┌──────────────────────────────────────────────────────────┐
│ L0  OS 层：Windows Job Object                              │
│     KILL_ON_JOB_CLOSE / ProcessMemory / ActiveProcessLimit │
│     作用：兜住「进程数量」「总内存」「谁跑了不清理」        │
│     不负责：能不能启动、启动了能干什么                     │
├──────────────────────────────────────────────────────────┤
│ L1  Node 权限层：--permission + 固定 fs 白名单             │
│     作用：把 fs / worker / addon / inspector 全部关死       │
│     不负责：网络、子进程（Node 22 没有这两个开关）          │
├──────────────────────────────────────────────────────────┤
│ L2  监督层：broker（packages/child-broker）                │
│     作用：接管 child_process.*，argv 由 broker 构造          │
│     样本能给：目标文件 / 参数 / stdio 模式                  │
│     样本不能给：任何以 -- 开头的 token、env、shell 开关     │
├──────────────────────────────────────────────────────────┤
│ L3  观测层：net hook preload（--import 注入）               │
│     作用：让每个受监督子进程一启动就带上同一套 net 策略     │
│     不负责：进程生命周期（L0/L2 管）                        │
└──────────────────────────────────────────────────────────┘
```

设计的核心不变式，四条，任何一条破了都算回归：

> **I1** 样本可以 *请求* 子进程，但不能 *决定* 子进程的启动参数。
> **I2** 每个受监督子进程启动时必须完成 nonce 握手，未握手即被杀。
> **I3** 子进程的环境变量由 broker 白名单生成，`NODE_OPTIONS` 永不出现在其中。
> **I4** 预算（进程数 × 深度）在 broker 里记账，耗尽即拒，不依赖 OS 报错。

---

## 4. child_process 替代表现（逐个 API，这是验收要看的主表）

配置项（`config/default.json` 新增 `runtime.childProcess` 段）：

```json
"childProcess": {
  "mode": "deny",          // deny | supervise  （不做 allow 全开）
  "maxDepth": 1,           // 0 = 连第一代都不给
  "maxSpawns": 4,          // 单任务累计 spawn 次数上限
  "allowNode": true,       // supervise 下是否允许 node 可执行文件
  "allowNonNode": false,   // 非 Node 可执行文件默认拒，见 §5
  "allowExecutables": []   // 显式放行的 basename，仅 allowNonNode=true 时有意义
}
```

| API | `mode=deny`（默认） | `mode=supervise` |
| --- | --- | --- |
| `spawn(cmd, args, opts)` | 同步抛 `JRL_SPAWN_DENIED` | node → 走 broker；非 node → 看 `allowNonNode` |
| `spawnSync` | 同步抛 `JRL_SPAWN_DENIED` | **一律拒**，`reason:'sync_not_supported'`（见 §4.1） |
| `exec(cmd, opts, cb)` | 抛，且**不**回填 cb 错误 | 一律拒（本质是 `shell:true`，见 §5） |
| `execFile(file, args, opts, cb)` | 抛 | 同 `spawn` |
| `execFileSync` | 抛 | **一律拒**，`reason:'sync_not_supported'`（见 §4.1） |
| `fork(modulePath, args, opts)` | 抛 | 内部转成 `spawn(execPath, [modulePath, ...args])` + `--import` preload，`ipc` 保留 |
| `opts.shell = true` | 抛 | 抛，`JRL_SPAWN_SHELL_DENIED` |
| `opts.detached = true` | 抛 | 抛，`JRL_SPAWN_DETACHED_DENIED` |
| `opts.env` | 忽略 | 忽略（与 `opts.env` 合并后仍强制覆盖 `NODE_OPTIONS`/`NODE_PATH`/`JRL_*`） |
| `opts.stdio` | — | 只允许 `'ignore'` / `'inherit'`；`'pipe'` 降级为 `'ignore'` 并在审计里记 `stdio_downgraded` |
| `child.kill()` | — | 允许（杀自己启动的进程） |
| `child.pid` | — | **返回 `null`**（不给真实 pid，避免 `taskkill` / `wmic` 定向） |
| `opts.cwd` | — | 一律忽略，强制为 `%TEMP%\jrl-sbx-*`（与 §1 第 14 条同一套隔离 cwd 语义） |
| `process.binding('spawn_sync')` | 拒 | 拒（L1 已封） |

### 4.1 为什么 `spawnSync` / `execFileSync` 在 `supervise` 下也拒

这两个 API 不是「还没实现」，是**做不出保证**，所以不在 v2.0.0 里给半成品：

1. **握手的时序做不到**（I2）。nonce 握手要求「子进程启动后 500ms 内把 `[jrl-handshake]` 写到 stderr，否则 kill」。同步 API 在返回前不交出控制权，父进程拿不到 stderr 的第一行 —— 握手只能事后补，那时进程已经跑完或者已经在跑了。结果是一个「看起来受监督、实际从没握过手」的入口，比没有更危险。
2. **拒绝也必须能被观测到**。异步入口被拒时抛错、审计里落一条 `denied`，调用方立刻知道；同步入口若「先跑完再报错」，等于审计与事实相反。
3. **替代品是现成的**。需要同步语义的场景（读一段子进程输出再继续算），改写成 `await` + `spawn` 只是一行 `await new Promise(...)`；而把它留给 `supervise`，代价是整个 I2 失效。

因此 `sync_not_supported` 进 `DENY_REASONS` 的封闭词表，与 `mode_deny` 同一层：**在 `deny` 下先命中 `mode_deny`，在 `supervise` 下命中 `sync_not_supported`**，两者的审计都记 `action:'denied'`，`details.api` 保留原始入口名，方便事后分桶。

审计事件（沿用 v1.3.0 的 `action` 词汇，新增两个值）：

```
{ type: 'spawn', property: 'node samples/helper.mjs',
  action: 'spawned' | 'denied',
  details: { target, argvCount, depth, budgetLeft, reason?, childPid: null } }
```

- `denied` 时 `reason` 取值（封闭词表，与 `DENY_REASONS` 一一对应）：`mode_deny` / `depth_exceeded` / `budget_exhausted` / `non_node_not_allowed` / `shell_not_allowed` / `detached_not_allowed` / `flag_injection` / `sync_not_supported`；握手失败另记 `handshake_timeout`。
- 与网络层共用同一份 `emit()`，`events.jsonl` 里 `action` 字段可以并列看，不需要第二套日志。

---

## 5. broker 内部实现要点（决定成败的六个细节）

### 5.1 argv 由 broker 构造，样本的 args 只能是数据

```js
// 反例（不许这样写）：拼样本给的数组
spawn(node, sampleArgs)                    // ← T1 原样复现

// v2.0.0 的做法：白名单三件套硬编码，样本给的只是尾巴
const argv = [
  '--permission',
  '--allow-fs-read=' + PROJECT_ROOT,
  '--allow-fs-read=' + path.dirname(target),
  '--allow-fs-write=' + traceDir,
  '--import', pathToFileURL(PRELOAD).href,
  target,                                  // 样本只能影响这一项及其之后
  ...sanitize(sampleArgs),                 // 逐个断言不以 '--' 开头，否则改造/拒绝
];
```

`sanitize` 规则：任何以 `-` 开头的 token 一律拒绝并记 `denied(reason:'flag_injection')`。宁可误伤也不放行 —— 一个 `--allow-fs-read=*` 的代价远大于一个参数被拒。

**注意**：`--allow-child-process` 默认**不**加进 argv。只有一个例外：`maxDepth >= 2` 且当前 `depth < maxDepth - 1` 时，broker 才追加它，并把 `JRL_SPAWN_DEPTH+1` 塞进子进程 env。实测第 6 条证明 Node 不会自动继承它，所以深度是我们说了算，不是 Node 说了算。

### 5.2 环境变量白名单（I3）

不能把父进程 env 直接传下去。允许清单：

```
SystemRoot SystemDrive windir TEMP TMP PATH COMSPEC PATHEXT
NUMBER_OF_PROCESSORS PROCESSOR_ARCHITECTURE OS
JRL_SPAWN_DEPTH JRL_SPAWN_NONCE JRL_NET_*（策略透传）
```

**必须显式删除**：`NODE_OPTIONS`、`NODE_PATH`、`NODE_EXTRA_CA_CERTS`、`NODE_V8_COVERAGE`、`NODE_DEBUG`。

理由不是「实测能加宽 fs」（第 9 条证明加不宽），而是 `--import` / `--experimental-loader` 在允许清单里（实测 `process.allowedNodeEnvironmentFlags` 含这两项）—— 样本可以借此在子进程里插一段先跑的代码，把 net hook 卸掉。这和 T3 是同一类攻击，堵在 env 这一层更便宜。

### 5.3 nonce 握手（I2）

broker 生成 16 字节 nonce，`JRL_SPAWN_NONCE` 传给子进程；preload 在装上 hook 后立即把 nonce 写进 stderr 的第一行（前缀 `[jrl-handshake] `）。broker 在 500ms 内等到该行才认为子进程受控，否则 `kill()` 并记 `denied(reason:'handshake_timeout')`。

这条是为了防「preload 静默失败」。`--import` 的失败模式很隐蔽：路径写错、`file://` 协议没转、hook 内部抛异常 —— 三种都会让子进程**正常启动但没有任何边界**（实测第 16 条就是这个状态）。没有握手，这类失败看起来和成功一模一样。

### 5.4 stdio 与 Job Object 的既存冲突

`runner.mjs` 第 5 行的注释记着一个实测约束：沙箱 Job 内 `spawn` 用 `stdio:'pipe'` 会 EPERM，所以宿主自己走文件通道（`job-host.ps1` 写三个文件 + 轮询）。broker 在**子进程内部**运行，它的父不在 Job 里，`pipe` 可用；但 `inherit` 会接到文件通道上，语义是「写进 trace 文件」。

v2.0.0 的取值：`stdio` 只放行 `'ignore'` 与 `'inherit'`，`'pipe'` 降级为 `'ignore'` 并审计。不做 `pipe` 是因为 broker 需要持续读管道，而样本若 fork 一堆进程，读取端会变成 broker 的内存放大器。

### 5.5 预算记账（I4）

`ActiveProcessLimit` 的语义是「Job 内进程总数上限」，宿主自己占 1 个（实测第 12/13 条）。所以：

```
ActiveProcessLimit = 1 + maxSpawns × maxDepth
```

v2.0.0 默认 `maxSpawns=4`、`maxDepth=1` → `limit = 5`。broker 另外自己记账（I4），两者是双保险：broker 记账给出可读的 `budget_exhausted` 审计，Job Object 兜住 broker 自身被绕过的情况。

### 5.6 ESM 命名绑定：`syncBuiltinESMExports()` 让快照问题可解

ESM 对内置模块的命名导出是**快照**：`import { spawn } from 'node:child_process'` 在首次为该模块建立命名空间时取值，之后导出对象被替换也不会更新。v1.3.0 的 net hook 因此只能靠「先装 hook 再 import 样本」这个时序前提（`native.mjs` 文件头已写明）—— 而样本只要在文件顶部静态 `import` 一次，hook 就整个失效。

**这一版实测推翻了这个前提。** `node:module` 的 `syncBuiltinESMExports()` 会把已建立的命名空间重新指向当前导出对象，对 `child_process` 与全部网络模块都有效。实测矩阵（Node 22.22.2）：

| 模块 | 方法 | patch 前已建立命名空间 | sync 之后 `ns[fn] === def[fn]` | sync 之后仍是被 patch 的版本 |
| --- | --- | --- | --- | --- |
| `node:child_process` | `spawn` | 是 | true | true |
| `node:net` | `connect` / `createConnection` | 是 | true | true |
| `node:http` | `request` / `get` | 是 | true | true |
| `node:https` | `request` / `get` | 是 | true | true |
| `node:dgram` | `createSocket` | 是 | true | true |
| `node:dns` | `lookup` / `resolve4` | 是 | true | true |
| `node:dns/promises` | `lookup` / `resolve4` | 是 | true | true |

还原也验证过：`obj[fn] = orig` 之后再 sync 一次，早期命名空间与后来才解析的命名导入**都**回到原函数。所以 `uninstall()` 里必须再 sync 一次，否则卸掉之后命名空间还指回包装版。

对 broker 的含义：patch 完成后调一次 `syncBuiltinESMExports()`，`uninstall()` 里再调一次。样本即使在文件顶部静态 `import` 也绕不过去 —— 这条是**必须**的，因为「样本先 import 再调用」是最省事的绕过写法。

对 v1.3.0 net hook 的含义（列入提交 4）：`native.mjs` 装完 hook 同样应该 sync 一次，README「What this does not cover」里那条 ESM 快照 caveat 随之作废。此前的写法（只靠时序）不是错的，只是不够 —— 它把一条可修的漏洞写成了不可修。

**仍然不可修的部分**：`import` 发生在 `syncBuiltinESMExports()` 之后、而样本已经缓存了函数引用（例如 `const { spawn } = cp` 之后再 patch）。那是普通 JS 的值捕获，与模块系统无关，任何 patch 手段都救不了。所以 preload 仍然要抢在样本之前跑，这是纵深而不是替代。

---

## 6. 边界与代价

### 6.1 明确不覆盖（v2.0.0 仍做不到）

| 项 | 为什么做不到 | 归属 |
| --- | --- | --- |
| 非 Node 子进程的**受控**执行 | Node permission model 对异构 PE 无效；本机非管理员下 Restricted Token / `CreateProcessAsUser` 起不了进程，AppContainer 起得来但跑不了 Node，只有低完整性级别可用且只买到写隔离 —— 实测见 §9 | v3.0.0（isolate-low 一档）/ v3.1.0（AppContainer） |
| 物理/内核级隔离 | 同进程树、同用户、同内核对象命名空间 | 不在路线图（明确建议用 VM/容器，README 已写） |
| 子进程内的 `vm.runInContext` 逃 trace | 第 4 条实测 | 接受（trace 是观测不是执法） |
| `worker_threads` 内的 net hook | worker 有独立模块实例，`--import` 不会自动注入到 `new Worker()` | 与 `child-process` 同批（v2.0.0 用 `Worker` 被 L1 拒掉，实际不可达） |
| 已在 patch 之前 `import` 的命名绑定（child_process 与 net 全套） | — | **已覆盖**：patch 后调一次 `syncBuiltinESMExports()`，见 §5.6 |
| 样本已用解构缓存了函数值（`const { spawn } = cp`） | 普通 JS 值捕获，与模块系统无关 | 不可修；靠 preload 抢在样本之前（纵深，不是替代） |

### 6.2 性能代价（可量化，别含糊）

| 场景 | v1.3.0 | v2.0.0 | 增量 |
| --- | --- | --- | --- |
| 单任务无子进程（99% 用例） | 基线 | 基线 | **0**（broker 是懒加载，不 spawn 就不加载） |
| 每个受监督子进程 | — | +40.3 ms | preload 注入 + 权限模型启动 |
| 单任务 spawn 4 次 | — | +161 ms | 与 `maxRuntimeMs=3000` 相比占 5.4% |

结论：**不开 child_process 的用户零成本**；开了的用户每次 spawn 多 40ms。这个价钱我认为值 —— 它买的是「子进程和父进程同一套策略」。

### 6.3 兼容性代价

- `mode` 默认 `deny`：现有样本（14 个）没有一个用 `child_process`，所以默认值不破坏任何东西。已用 `grep -r child_process` 核实，只命中 `net-observer/src/index.mjs:15` 的一句注释。
- `child.pid` 返回 `null` 是**破坏性**改动，写进 CHANGELOG 的 `Changed` 并标 `BREAKING`。样本若依赖 pid 做 `process.kill`，v2.0.0 下会失败 —— 这本来就是我们要的。
- `exec` 在 `supervise` 下也拒。理由见 §5：`exec` 必然 `shell:true`，等于把 `cmd.exe` 交出去，是 T2 的直通车。这一点会让「想跑个命令行」的用户不适，所以 README 要给替代写法。

### 6.4 平台代价

Job Object 是 Windows 专属，Linux/macOS 上 v1.3.0 已经是 `sandbox: unavailable` + `JLR_ALLOW_DEGRADED=1` 才能过 CI。v2.0.0 的 broker 是纯 JS，跨平台可用；但**只有 Windows 有 L0 兜底**。这一点必须在 README 的覆盖表里单列一行，不能混在「跨平台」里含糊过去。

---

## 7. 落地顺序与验收标准

四个提交已全部合入并由 `tag v1.4.0` 发布（`88bc88c` + `32f3dc0`），每个可独立回滚：

| # | 提交 | 内容 | 验收 |
| --- | --- | --- | --- |
| 1 | `feat: add a supervised child-process broker` | `packages/child-broker/src/index.mjs` + 单测（不接线） | `tests/unit/child-broker.test.mjs` 全过；`mode=deny` 下六个 API 全抛 |
| 2 | `feat: route child_process through the broker` | `child.mjs` 里 patch `node:child_process`，配置项 + env 映射 | 样本 `spawn` 得 `JRL_SPAWN_DENIED`；审计出现 `action:'denied'` |
| 3 | `fix: keep the sandbox boundary intact across supervised children` | preload + nonce 握手 + env 白名单 + `--allow-fs-read=*` 回归用例 | **§1 第 7 条的提权口复现不出来**（这是本版最重要的用例） |
| 4 | `feat: hook tls and http2 egress` | 补 v1.3.0 遗留的两个协议 | `net-native.test.mjs` 增 tls/http2 两例 |

四条验收（对齐你上次给的验收口径）：

1. **不回归**：默认 `mode=deny` 下，`run-demo` 仍 `completed / 4 events / exit 0`；`check:gitignore` 仍全 PASS；9 个测试文件逐文件全过。
2. **真拦**：`supervise` 下样本 `spawn` 一个样本 → 审计有 `spawned` 且子进程 stderr 有 `[jrl-handshake]`；`deny` 下 → 审计有 `denied(mode_deny)` 且样本拿到 `JRL_SPAWN_DENIED`。
3. **不提权**：样本执行 `spawn(node, ['--allow-fs-read=*'])` → 被 broker 记 `denied(flag_injection)`，子进程根本没起来，`C:/Windows` 读不到。
4. **不越界**：零新依赖；`package.json` 的 `dependencies` 仍为 `{}`；不改 `policy.mjs` 的判定语义（net 与 spawn 共用 policy 但不共用规则）。

CI 门槛：Node 22/24 × Ubuntu/Windows 四 job 全绿后才动 tag。

---

## 8. 三个原始设定的结论

这一节原文是三个待拍板的问题，现已全部定案并落地，保留结论与理由：

| # | 问题 | 结论 | 理由 |
| --- | --- | --- | --- |
| 1 | `mode` 要不要一个 `allow` 全开档 | **砍掉。** 只保留 `deny` 与 `supervise` | 全开档等于提供一个「我知道有风险但还是想开」的按钮；这个按钮一旦被抄进别人的配置文件，`deny` 默认值就白设计了。`normalizeBrokerConfig` 现在把除 `supervise` 之外的一切值都落成 `deny`，fail closed |
| 2 | `exec` / `execFile` 要不要 `allowShell` 逃生门 | **不给。** `supervise` 下同 `deny` | `exec` 必然 `shell:true`，等于把 `cmd.exe` 交出去。逃生门的代价是审计里多一种「你以为关了其实开了」的状态，收益只是省一次 `spawn` 拆分。README 给出了 `spawn` 替代写法 |
| 3 | 要不要在 v2.0.0 里留 `allowNonNode` 的口子 | **不留。** 非 Node 可执行文件一律拒 | 留口子等于在 v2.0.0 里发一张「脱离边界」的许可证，而 §9 证明这条路在非管理员下根本走不通。受控放行整体推到 v3.0.0 的低 IL 档，且只承诺写隔离 |

三条都选了「少给一个开关」，与 §5 的不变式一致：边界是靠默认值守住的，不是靠用户自觉。

---

## 9. v3.0.0 前置实测：Windows 非管理员下三条受控执行路径的真实边界

这一节是设计文档发布后补做的取证，只为把上面那句「需要 Restricted Token / AppContainer」从传闻变成数字。全部在本机跑，测完即清理。

### 9.1 测机基线（决定了结论的适用边界）

```
OS        Microsoft Windows 11 家庭版 中文版  10.0.26100
User      %USERPROFILE% 所指账户（非管理员 / 无密码账户）   IsInRole(Administrator)=False
Integrity Mandatory Label\Medium Mandatory Level  S-1-16-8192
Node      v22.22.2（<node-22-install>/node.exe，不在 %USERPROFILE% 下）
whoami /priv 只有 5 项：
  SeShutdownPrivilege / SeChangeNotifyPrivilege(Enabled) / SeUndockPrivilege
  / SeIncreaseWorkingSetPrivilege / SeTimeZonePrivilege
即：**没有 SeAssignPrimaryToken、没有 SeIncreaseQuota、没有 SeImpersonate。**
```

`<node-22-install>` / `<node-26-install>` 只代表「这台机器上的两个独立 Node 安装目录」。路径与账户名都不写进仓库，也不做半遮 —— 它们唯一的区别是目录 DACL，而 DACL 的差别正是 §9.6 第 2 条结论所依赖的东西。

家庭版决定了 `Get-WindowsOptionalFeature -Online` 直接报 `The requested operation requires elevation`，Windows Sandbox / Hyper-V 这条路在测机上不可用 —— 所以下面测的是「非提权、无虚拟化兜底」的最坏情况。

### 9.2 三条路径的判定

| 路径 | 结果 | 决定性证据 |
| --- | --- | --- |
| `CreateRestrictedToken` | **token 造得出，进程起不来** | `CreateRestrictedToken(self, DISABLE_MAX_PRIVILEGE)=True`，`SetTokenInformation(TokenIntegrityLevel, S-1-16-4096)=True`，但用它调 `CreateProcessAsUserW` 一律 `err=2`；自身 token 则 `err=5` |
| `CreateProcessWithTokenW` | 不可用 | `err=1314`（ERROR_PRIVILEGE_NOT_HELD） |
| `runas /trustlevel:0x{4000,10000,20000}` | 三档全废 | 每一档都是 `exit=1` 且没有写出任何文件 |
| SAFER（`SaferCreateLevel` + `SaferComputeTokenFromLevel`） | token 算得出，同样起不来 | scope∈{1,2} × level∈{0x4000,0x10000,0x20000,0x40000} 全部 `CreateLevel=True` / `ComputeTokenFromLevel=True`，随后 `CreateProcessAsUserW` 一律 `err=2` |
| 低完整性级别（Low IL） | **可用，但只买到写隔离** | 见 §9.3 |
| AppContainer | 可用且隔离强，**但跑不了 Node** | 见 §9.4 |

上一版草稿里「低 IL 用 `CreateProcessAsUser` 成功（14–15 ms）」那条记录不成立 —— 当时对 token 的 IL 设置没有真正落到子进程上，属于假绿灯。本轮用 `CreateRestrictedToken` 造 token 后重新取证，结论以 §9.3 为准。

### 9.3 低 IL 的实际能力面（v3.0.0 的落点）

做法：沙箱根 `icacls <sandbox> /setintegritylevel '(OI)(CI)M'`，可写子目录 `icacls <low> /setintegritylevel '(OI)(CI)L'`；token = `CreateRestrictedToken(self, 0x1)` + `SetTokenInformation(rt, 25 /*TokenIntegrityLevel*/, S-1-16-4096, 0x20)`；子进程经 `CreateProcessW` 挂起后降 IL 的路子不通（跨进程改 IL 返回 `err=5`），必须走「先造 token 再启动」。

同一份 `mat.mjs` 在两个 IL 下各跑一遍：

| 探测 | CONTROL（Medium） | LOWIL（Low，已确认 `S-1-16-4096`） |
| --- | --- | --- |
| `fetch http://example.com` | 200 | **200** |
| `fetch https://www.baidu.com` | TimeoutError | **200** |
| 写低标签目录 | OK | OK |
| 写中标签目录 | OK | **EPERM** |
| 写 `%APPDATA%` | OK | **EPERM** |
| 读 `C:\Windows\win.ini` | OK | **OK** |
| 读仓库 `package.json` | 876 B | **876 B** |

结论直白地说：**低 IL 给的是写隔离，不是读隔离，更不是网络隔离。** 低完整性进程遵守 No-Write-Up，所以任何 Medium 及以上的对象都写不动；但读方向本来就不受这条规则约束，`win.ini`、仓库源码、AppData 全都读得到；出网更是完全不受影响（http 与 https 都 200）。

这条结论直接决定了 v3.0.0 的措辞：**低 IL 不是「沙箱」，是「防篡改垫层」** —— 它的价值在于「非 Node 子进程改不动宿主与用户目录」，而不是「看不到敏感数据」。文档、README、CHANGELOG 都不许把它写成隔离。

### 9.4 AppContainer 的实际能力面（v3.1.0 的落点）

`CreateAppContainerProfile` hr=0，SID 形如 `S-1-15-2-<appcontainer-sid>`；授权用 `icacls ... /grant *SID:(OI)(CI)M` 有效。

| 探测（`cmd.exe` 作载体） | 结果 |
| --- | --- |
| 写显式授权目录 | OK（`ac.txt` = `HELLO`，exit 0） |
| 读 `C:\Windows\win.ini` | OK（其 DACL 对 ALL APPLICATION PACKAGES 开放） |
| 读仓库 `package.json` | `Access is denied`（exit 1） |
| `dir C:\` | `Access is denied`（exit 1） |
| 读注册表 | 被拒（exit 1） |
| 启动 `powershell.exe` | 能起（exit 7 透传） |
| `curl http` / `curl https` | 都 exit 6、`HTTP=000` —— **AC 默认无网络能力**，要联网必须显式授予 capability SID |

Node 在 AC 下起不来：即使给 node 安装目录 `icacls ... /grant *SID:(OI)(CI)RX`，执行 `node t.mjs` 仍稳定崩在

```
Error: EPERM: operation not permitted, lstat 'D:\'
    at Object.realpathSync (node:fs:3413:25)
    at Module._findPath (node:internal/modules/cjs/loader:861:36)
  errno: -4048, code: 'EPERM', syscall: 'lstat', path: 'D:\\'
```

`realpathSync` 沿路径上溯时被 AC 拒，`--preserve-symlinks` 也救不回来。所以 **AC 档只能面向非 Node 子进程**，这也是它被单独排到 v3.1.0 的原因：它和 v3.0.0 的 Node 侧假设互斥，混在一版里会让两条分支互相污染。

### 9.5 AC 与 Job Object 可以叠加（此前未验证的空白）

`CreateProcessW(EXTENDED_STARTUPINFO_PRESENT 0x00080000 + SECURITY_CAPABILITIES 0x20009)` 起 AC 进程 → `AssignProcessToJobObject` 返回 `True err=0`，Job accounting `total=1 active=1`；关闭带 `KILL_ON_JOB_CLOSE` 的 Job 句柄后 `WaitForSingleObject` 返回 0，**AC 进程被连带杀掉**。

（管道有个硬约束：AC 下必须给 `SECURITY_ATTRIBUTES{bInherit=true}` 建管道 + `SetHandleInformation(read, HANDLE_FLAG_INHERIT, 0)` + `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` 显式列 `[wOut, wErr]`，否则 `CreateProcessW` 直接 `err=87`。L0 那一层不受影响。）

### 9.6 低 IL 档的实现约束（写进 v3.0.0 的实现清单）

1. **降标签必须带单引号并断言返回值。** `icacls $p /setintegritylevel (OI)(CI)L` 在 PowerShell 里会把 `(OI)` 当命令解析，报 `The term 'OI' is not recognized`，**但脚本继续往下跑** —— 静默变成「以为降了其实没降」。必须写 `icacls $p /setintegritylevel '(OI)(CI)L'` 并检查输出里没有 `Failed processing`。
2. **能否跑 Node 取决于 node 可执行文件所在路径的 ACL。** 同一台机上 `<node-26-install>/node.exe` 在低 IL 下 `Access is denied`（RC=5），而 `<node-22-install>/node.exe` 正常输出 `v22.22.2`。实现里不能假设「低 IL 下 node 一定能跑」，要探测后再决定是否降级。
3. **`CreateRestrictedToken` 不要传 `SID_AND_ATTRIBUTES[]` 数组。** 数组 marshal 会报 `err=534`（`Arithmetic result exceeded 32 bits`），flags-only 形态完全正常。之前那条「API 不可用」的判断是 marshal 问题，不是能力问题。

### 9.7 v3.0.0 的边界口径（据此收敛）

| 档位 | 目标 | 明确不承诺 |
| --- | --- | --- |
| `isolate-low`（v3.0.0） | 非 Node 子进程改不动中标签及以上的文件、AppData、注册表写入 | **不承诺**读隔离、不承诺网络隔离、不承诺防注入 |
| `isolate-appcontainer`（v3.1.0） | 非 Node 子进程的读写注册表全面收紧 | **不承诺**跑 Node；网络要显式给 capability |

README 里那句「Job Object 是 containment，不是 hardened security boundary」在 v3.0.0 之后要扩成两句：低 IL 同样是 containment，它拦的是写入，不是可见性。