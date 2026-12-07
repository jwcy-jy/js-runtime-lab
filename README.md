# js-runtime-lab

[![ci](https://github.com/jwcy-jy/js-runtime-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/jwcy-jy/js-runtime-lab/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
An automated JS **environment-shimming laboratory**: run a browser-only JavaScript sample inside an
isolated Node 22 child process, record every access it makes to `window` / `navigator` / `document` /
`location` through a `Proxy` observer, turn the failures into a list of missing APIs, and only apply
the suggested shims after a policy engine has reviewed them.

Everything is traced, reproducible, and reviewable — the point is not to make a sample run by any means,
but to produce an audit trail that says *why* each shim is needed and *who* approved it.

## Where to read what

This README is long because the guarantees are specific. If you only need one part:

| If you want to know… | Read |
|---|---|
| whether it runs on your machine, and what "sandboxed" means there | [Which platforms have a provider](#which-platforms-have-a-provider), [docs/platforms.md](./docs/platforms.md) |
| what each isolation face is actually enforced by | [Running on Linux](#running-on-linux), `summary.isolation` in any trace |
| how a sample gets routed and run | [How it works](#how-it-works), [Usage](#usage) |
| why a run exited 0/1/2/3/4 | [the exit table](#1-command-line) |
| what the trace files contain | [Repository layout](#repository-layout), `packages/trace-schema` |
| which escape attempts are covered by fixtures | [samples/authorized/README.md](./samples/authorized/README.md) |
| what was designed, measured, and dropped | [Deliberately not built](#deliberately-not-built) |
| how to report a containment bug | [SECURITY.md](./SECURITY.md) |
| how to contribute | [CONTRIBUTING.md](./CONTRIBUTING.md) |

## How it works

1. **Route** — a sample is dispatched by extension: `.js` / `.mjs` to the Node runtime, binaries and
   firmware to the REA (Ghidra) chain.
2. **Run** — the sample executes in a separate Node 22 process with an explicit environment allow-list,
   a hard timeout, and an optional memory / process cap. The parent never inherits its own env into the child.
3. **Observe** — a `Proxy` layer records reads, writes, and calls against the global objects and streams
   them out as JSONL events. Every event carries a `caller` — the file and function that performed the
   access — because "the sample read `navigator.userAgent`" and "undici read it on the way to a
   response" call for different shims.
4. **Analyze** — missing APIs are clustered into `add_mock_property` / `add_mock_method` suggestions.
5. **Review** — the policy engine decides which suggestions may land. System commands, arbitrary file
   reads, and network egress are denied by default.
6. **Report** — a Markdown report is written with the full event, summary, and result set. It opens
   with the isolation state (`sandbox`, `isolation`, `job_assigned`, `oversize_events`), because
   "status: completed" and "completed inside a Job Object" are different claims and only one of them is a
   safety statement. `isolation` names the mechanism behind each of the four faces — writes, process tree,
   network, memory — instead of leaving the reader to assume all four are kernel-enforced.
   It closes with an enforcement table that marks every action `enforced-by <layer>` or
   `declared-only` — the `deny` list in `config/policy.json` is the second kind, and a report that
   rendered it as enforcement would be lying about where the boundary is.

## Requirements

- **Node.js 22 or newer** (`>=22`). The runtime host checks this and reports a friendly hint if it is not met.
- No native build toolchain, no compiler, no database. The project has **zero runtime dependencies**.
- Optional: a REA gateway (`dsh-rea-mcp-lite`) if you want the binary / firmware analysis chain.
  Everything else works without it, and a missing gateway degrades to a printed hint rather than an error.
- On Linux, isolation is provided by [bubblewrap](https://github.com/containers/bubblewrap). Windows uses a
  Job Object, which needs nothing installed. Without either, runs report `sandbox: unavailable` rather
  than falling back to a bare spawn — see [docs/run-on-linux.md](./docs/run-on-linux.md).

## Installation

```bash
git clone https://github.com/jwcy-jy/js-runtime-lab.git
cd js-runtime-lab
```

There is nothing to install — the package has no dependencies. Verify that your Node version is 22+:

```bash
node --version   # must print v22.x or newer
```

`npm install` is optional — it links the workspace packages and downloads nothing — but it does
resolve, offline, which `tests/unit/workspace-manifests.test.mjs` keeps true. `package-lock.json` is
committed and `npm ci` is what CI runs, so a fresh clone installs from exactly the tree that passed:

```bash
npm ci            # offline-friendly: the lockfile pins 15 workspace links and no external package
npm test          # check-gitignore + check-licenses + check-expectations + unit tests
npm run lint      # every .mjs/.cjs parses; no module crosses the size ceiling
```

If `npm ci` reports `EUSAGE` the lockfile and `package.json` have drifted apart — that is a bug in
the change, not a step to skip.

If Node is not on `PATH`, or you keep several versions around, point the project at the right binary:

```bash
# macOS / Linux
export JS_RUNTIME_NODE=/usr/local/bin/node

# Windows PowerShell
$env:JS_RUNTIME_NODE = 'C:/path/to/node22/node.exe'
```

### Which platforms have a provider

The boundary is provided by the OS, so it is not the same code on every platform. Ask the runtime
rather than assuming; the answer is in the `supported` and `available` fields, and they are different
questions — `supported` means *this platform has a path at all*, `available` means *that path works
on this machine right now*:

| Platform | Provider | `supported` | What `available: false` means |
|---|---|---|---|
| Windows | Job Object (`job-host.ps1`) | `true` | PowerShell or the job host could not start — read `reason` |
| Linux | bubblewrap + cgroup v2 | `true` | bwrap missing, or the user scope refused — read `reason` |
| macOS and anything else | none | `false` | there is no provider here, by design |

A run on an unsupported platform does not silently degrade: `scripts/run-one.mjs` exits 4
(`not_measurable`) because its declared predicates were never tested, and `scripts/run-demo.mjs`
exits 1 unless `JLR_ALLOW_DEGRADED=1` says you want the degraded path. The trace still records
`sandbox: unavailable` and a `sandbox_read_error`. Details:
[docs/platforms.md](./docs/platforms.md).

### Running on Linux

Windows gets a Job Object for free; Linux needs bubblewrap. Both providers return the same envelope, and
the `sandbox` field says which one ran the sample — so a report never has to be read as "probably sandboxed":

```bash
sudo apt install bubblewrap   # systemd is already present on most desktops

node -e "import('./apps/runtime-host/src/sandbox/runner.mjs').then(m => m.probeSandbox()).then(console.log)"
# { available: true, provider: 'bwrap', version: 'bubblewrap 0.13.1', memoryScope: true }
```

- Writes: the root is bind-mounted read-only; the only writable path is the trace directory.
- Network: `--unshare-net` when `net.mode` is `off` (the default). With `net.mode` on, the net
  observer's hooks are the only thing watching — that is `hooks-only`, not a kernel boundary, and both
  the report and `summary.isolation` say so.
- Memory and process caps: cgroup v2 through `systemd-run --user --scope`. `prlimit --as` is not used —
  V8 reserves address space at startup and dies at every cap worth setting. When the user scope is not
  available, `isolation.memory` reads `unsupported` and the report says the cap did not apply.
- Process tree: `--unshare-pid --die-with-parent`, so a parent's death takes the whole namespace with it.

```bash
node scripts/run-demo.mjs                       # picks bwrap automatically on Linux
JLR_ALLOW_DEGRADED=1 node scripts/run-demo.mjs  # only when bubblewrap is genuinely unavailable
```

## Quick start

```bash
# unit tests (251 specs across 29 files)
node --test tests/unit/*.test.mjs

# secrets cannot be committed
node scripts/check-gitignore.mjs

# no third-party code, no foreign licence header, workspace-only deps
node scripts/check-licenses.mjs

# every manifest is resolvable by npm (offline, --dry-run; nothing is written)
node --test tests/unit/workspace-manifests.test.mjs

# every tracked .mjs/.cjs parses, and no module crosses the size ceiling
npm run lint

# end-to-end demo: route -> runtime -> trace -> analysis -> policy -> report
node scripts/run-demo.mjs
```

The demo writes `traces/<taskId>/{events.jsonl,summary.json,result.json}` and a Markdown report under
`reports/`. On the first run it prints the resolved paths so you can confirm what it picked up:

```
[js-runtime-lab] project root  : /path/to/js-runtime-lab
[js-runtime-lab] runtime node  : /usr/local/bin/node  [from process.execPath]
[js-runtime-lab] REA gateway   : (not configured, REA adapter disabled)
```

## Usage

### 1. Command line

```bash
node scripts/run-demo.mjs
```

Suitable for debugging the platform itself and for CI smoke tests.

`scripts/run-one.mjs` runs a single sample and reports four outcomes, because "this sample is
supposed to fail" and "this sample broke" are not the same news:

| Exit | Meaning |
|---|---|
| 0 | The task completed and the policy review passed |
| 0 | The sandbox was unavailable and `JLR_ALLOW_DEGRADED=1` was set — the degraded path ran correctly, the sandbox did not |
| 3 | The failure matched the mechanism declared in [`samples/authorized/expectations.json`](./samples/authorized/expectations.json) — an expected refusal |
| 4 | The sample is declared, but no sandbox is available here, so its predicates could not be tested — neither a pass nor a failure |
| 1 | Everything else: failed, timed out, cancelled, policy review failed, or a declaration that no longer holds |
| 2 | Usage error, including an `expectations.json` that does not validate |

Exit 3 is not a courtesy label. A declaration is a list of predicates over the trace
(`spawn_denied >= 1`, `error_text matches /Failed to allocate memory/`, …), and *every* one of them
must hold. A declaration that reads only `status` is rejected outright, because a sample that fails
for a brand new reason has exactly the same status — such a declaration would be a drawer to hide
real failures in. A declared sample that *completes* is reported as a stale declaration and exits 1,
not 0.

### 2. Programmatic

```js
import path from 'node:path';
import { loadConfigFile, runTask } from './apps/runtime-host/src/index.mjs';
import { analyze } from './apps/trace-analyzer/src/index.mjs';
import { loadPolicy, reviewAnalysis } from './packages/policy-engine/src/index.mjs';

const cfg = await loadConfigFile();                 // resolves Node path + REA gateway
const traceDir = path.resolve('traces/my-task');
const { status, events } = await runTask({
  taskId: 'my-task',
  sample: path.resolve('samples/authorized/read-navigator.mjs'),
  envVersion: 'v2',
  cfg,
  traceDir,
});

const { analysis } = await analyze(traceDir);
const review = reviewAnalysis(analysis, await loadPolicy());
console.log(status, events.length, review.decisions);
```

### 3. MCP gateway (stdio)

```bash
node apps/mcp-server/src/index.mjs
```

Four meta-tools are exposed so a single controlled surface covers both chains:

| Tool | Purpose |
| --- | --- |
| `health_check` | Runtime / REA availability and which groups are on; `{"probe":true}` also runs a real REA call |
| `list_capabilities` | Enumerate capability groups and their state |
| `activate_tool_group` | Turn `rea` / `pcap` / others on or off |
| `invoke_tool` | `run_sample` for the shim chain, or forward to a REA tool |

`run_sample` returns `recommendations` with a policy verdict on each one (`verdict: allow|deny`), plus a
`review` block carrying `reviewRequired`, `applied: false`, and the allow/deny counts. The `applied` field
is a constant, not a status: this engine decides, it does not modify the environment whitelist. If
`config/policy.json` cannot be read, `review.policy_loaded` is `false` and everything is denied.

```json
{ "tool": "run_sample", "arguments": { "sample": "/abs/path/sample.mjs", "env_version": "v2" } }
```

The protocol branches live in `apps/mcp-server/src/rpc.mjs`, not in the stdio entry point: `index.mjs`
imports the config loader, reads stdin and writes stdout at module scope, so importing it starts a
gateway — which is why its request handling had no tests at all until the branches were lifted out into
`createHandler({ healthCheck, loadState, saveState, invokeTool })`. Everything with a side effect is
injected, so `-32602` on an unknown group is asserted before anything is written to disk.

Register it in any MCP client as a stdio server; no HTTP port is opened, and there is no
`runtime:serve` script: this repository has no long-running service. A run is a short-lived process spawned per
sample, so `runtime.port` and `JS_RUNTIME_PORT` were removed rather than left describing a form that does not exist.

`health_check` reports `rea.available: null` when it did not probe. Null means "not checked" — claiming
`true` would vouch for a call nobody made, and `false` would send someone debugging a fault that is not
there. `rea.toolCount` comes from the generated `data/tools-model.json` (git-ignored) and stays `null` when
that file is missing, instead of a hard-coded number that happens to look specific.

## Configuration

`config/default.json` holds only portable defaults — **no machine paths are committed**.
Anything host-specific goes into `config/local.json` (git-ignored) or an environment variable.

```bash
cp config/local.example.json config/local.json   # then edit the two paths
```

Relative values are welcome: the loader resolves a relative path against the project root
first and the current directory second, so `"./tools/dsh-rea-mcp-lite/src/proxy.mjs"` works
on any machine without a drive letter.

Resolution order for the Node binary:

1. `runtime.node` in `config/local.json`
2. `JS_RUNTIME_NODE`
3. `process.execPath` (the Node that started the process)
4. `node` on `PATH`

The REA gateway resolves in the same spirit: `rea.gatewayEntry` → `REA_LITE_PROXY` →
`<project>/tools/dsh-rea-mcp-lite/src/proxy.mjs` → `<cwd>/tools/...`. When nothing resolves,
REA is reported as `available: false` and the rest of the pipeline keeps working.

All of these can be supplied through `.env` instead of the shell. Scalar overrides: `JS_RUNTIME_MAX_CONCURRENCY`, `JS_RUNTIME_MAX_RUNTIME_MS`,
`JS_RUNTIME_MAX_MEMORY_MB`, `JS_RUNTIME_MAX_PROCESSES`, `JS_RUNTIME_MAX_TRACE_EVENTS`,
`JS_RUNTIME_MAX_EVENT_BYTES`, `JS_RUNTIME_MAX_LOG_BYTES`, `JS_RUNTIME_NET_MODE`,
`JS_RUNTIME_NET_PASSTHROUGH`, `JS_RUNTIME_NET_ALLOW_HOSTS`, `JS_RUNTIME_NET_MAX_REQUESTS`,
`JS_RUNTIME_NET_MAX_BODY_BYTES`, `JS_RUNTIME_NET_ALLOW_LOOPBACK`, `JS_RUNTIME_NET_NATIVE`,
`REA_MCP_ENABLED`, `JS_RUNTIME_CONFIG_LOCAL`, `JS_RUNTIME_SPAWN_MODE`,
`JS_RUNTIME_SPAWN_MAX_DEPTH`, `JS_RUNTIME_SPAWN_MAX_SPAWNS`, `JS_RUNTIME_SPAWN_ALLOW_NODE`.

The two new switches accept the same spellings as the JSON: `JS_RUNTIME_NET_ALLOW_LOOPBACK=off`
and `JS_RUNTIME_NET_NATIVE=none` mean the same thing as `false` in `config/default.json`.
`JS_RUNTIME_NET_NATIVE` also takes a comma list, which hooks only those protocols. A protocol you
leave out is neither audited nor refused through its own module entry, so a list is a way to
narrow what you observe, not a way to make a smaller-but-equally-safe sandbox. Two overlaps are
worth knowing, and both were measured rather than assumed: leaving `tls` or `http2` out while
keeping `net` still refuses the connection (measured: `JRL_NET_BLOCKED/net`), it only costs you
the correct label; leaving `net` out while keeping `tls` still refuses `tls.connect`, because
the explicit wrapper decides before the socket is built.

Defaults: concurrency 2, timeout 3000 ms, memory 128 MB, 10000 trace events, 4 KB per event,
10 MB per task. An event over the per-event byte cap is not silently dropped: the child replaces it
with a marker line, the parent counts those markers, and `summary.json` reports `oversize_events`
next to `truncated`. A shrinking trace and a truncated one therefore look different.
`config/policy.json` allows four mock operations and denies `exec_system_command`,
`read_arbitrary_file`, and `network_egress`; `reviewRequired: true` means nothing is applied un-reviewed.

That `deny` list is an **audit vocabulary, not an enforcement path**. The policy engine reviews
suggestions *after* a run, so the three denied actions are stopped earlier and elsewhere: system
commands by the child broker's `spawn.mode`, arbitrary file reads by the Node permission model's
read allow-list, and network egress by `net.mode` (default `off`) plus the net observer. Reading `deny` as
"the policy engine blocks these" is the mistake this paragraph exists to prevent: the engine never
sees a running sample, and a report that says otherwise would claim enforcement it does not perform.

### Secrets and `.env`

Nothing secret is stored in the repository. Tokens, gateway credentials, and machine paths live in
`.env`, which is git-ignored; `.env.example` is the committed template and only ever holds placeholders.

```bash
cp .env.example .env       # then fill in the values you actually need
npm run check:gitignore    # proves .env and friends can never be committed
```

The loader reads `.env` before resolving any path, so `JS_RUNTIME_NODE` or `REA_LITE_PROXY` set there
behave exactly like exported shell variables. A value already present in your environment wins unless
`override: true` is passed explicitly, which keeps CI secrets authoritative.

Secrets are never merged into the JSON config. `loadConfig()` exposes them only masked:

```js
const cfg = await loadConfigFile();
cfg.secrets.gatewayToken;   // '***3456' — never the real value
cfg._meta.envFile;          // which .env was read
cfg._meta.envKeys;          // which keys it defined (names only)
```

`.gitignore` is machine-checked by `scripts/check-gitignore.mjs`. It asserts two directions: every
secret-bearing path (`.env*`, `config/local.json`, `*.pem`, `*.key`, `certs/`, `*.log`, `.npmrc`) is
ignored, and every distributable file (`.env.example`, `README.md`, `LICENSE`, sources, configs) stays
tracked. Inside a git repository it uses `git check-ignore`; before `git init` it falls back to its own
matcher, so the same guarantee holds from the first commit onward.

```bash
npm run check:gitignore
```
## Network observation

Sample code that tries to reach the network is recorded, not silently allowed and not silently
broken. Two layers do this, and they cover different surfaces:

| Layer | What it hooks | Since |
|---|---|---|
| Browser API surface | `fetch`, `XMLHttpRequest` | v1.2.0 |
| Node module surface | `node:net`, `node:http`, `node:https`, `node:dgram`, `node:dns`, `node:dns/promises` | v1.3.0 |
| Node module surface, remainder | `node:tls`, `node:http2`, `dns.Resolver` (callback and promise) | v1.4.0 |

Every one of them emits `network_request` / `network_response` events into the same trace as the
other observations, and all honour the same `net.mode` and `net.allowHosts`. A sample that
imports `node:http` instead of calling `fetch` therefore lands in the same table as one that does.

`XMLHttpRequest` is hooked **only when the environment already provides it**. Node 22 has no such
object, and the observer does not invent one: fabricating it would let a sample call an
`XMLHttpRequest` that is not real and receive statuses, timings and error codes indistinguishable
from a genuine response. When it is absent, `stats.xhrHooked` is `false` and the run says so —
treat that as a stated blind spot rather than a silent gap. To observe XHR, inject a polyfill first.

```bash
npm run net:observe                       # record + synthesise, nothing leaves the machine
npm run net:observe -- --passthrough      # record + really send the request
npm run net:block -- --allow=example.com  # record + deny every other host

# exercise the native layer
node scripts/net-observe.mjs --sample=samples/authorized/net-native-probe.mjs
node scripts/net-observe.mjs --mode=block --strict-loopback \
  --allow=nothing.test --sample=samples/authorized/net-native-probe.mjs
```

| `net.mode` | what happens |
|---|---|
| `off` | no hook installed, on either layer. Identical to pre-P2 behaviour, and the default. |
| `observe` | every request is recorded. On the browser layer the sample receives a synthetic `200` with a small JSON body, so it keeps running instead of dying on a DNS error; set `net.passthrough: true` to also send it for real. On the native layer the call proceeds untouched and only the attempt is recorded. |
| `block` | recorded, then checked against `net.allowHosts`. Rejected requests fail with `err.code === 'JRL_NET_BLOCKED'`, so the sample takes its own error branch. An empty allow list denies everything. Every decision on both layers goes through `packages/net-observer/src/policy.mjs`; a blocked request emits an `action: 'blocked'` audit event with `host`, `reason`, `protocol` and `at` **before** it fails. Rejection uses the surface's own failure mode — throw, callback error, or rejected promise. |

What a run prints:

```
[js-runtime-lab] net mode      : observe
[js-runtime-lab] passthrough   : no (synthetic responses only)
[js-runtime-lab] task status   : completed   sandbox: job-object   exit_code: 0
[js-runtime-lab] events        : 7 total, 3 network requests

  #   KIND           METHOD HOST                     PATH / STATUS
  1   fetch          GET    api.example.com          /v1/config?app=jrl-demo   [synthetic 200]
      headers x-client, accept
  2   fetch          POST   collector.example.net    /v1/beacon   [synthetic 200]
      body 56B  {"event":"demo","page":"/index.html","ts":1700000000000}
      headers content-type
  3   fetch          GET    api.example.com          /v1/via-window   [synthetic 200]

[js-runtime-lab] distinct hosts: api.example.com, collector.example.net
[js-runtime-lab] net stats     : requests=3 synthetic=3 passthrough=0 blocked=0 errors=0
[js-runtime-lab] xhr           : not hooked (environment has no XMLHttpRequest; nothing was fabricated)
```

Under `--mode=block --allow=example.com` the middle request reads
`[BLOCKED (host_not_allowlisted)]` instead, and the counters go `synthetic=2 blocked=1`. The
sample takes the `JRL_NET_BLOCKED` branch and still finishes, which is the point: a denial is a
result the sample has to handle, not a crash that hides everything after it.

The same run against the native layer (default mode, so nothing is denied):

```
[js-runtime-lab] net mode      : observe
[js-runtime-lab] task status   : completed   sandbox: job-object   exit_code: 0
[js-runtime-lab] events        : 5 total, 4 network requests

  #   KIND           METHOD HOST                     PATH / STATUS
  1   net                   127.0.0.1                   [observed (no completion hook)]
  2   http           GET    127.0.0.1                /probe   [observed (no completion hook)]
  3   dns            LOOKUP localhost                   [observed (no completion hook)]
  4   dns.promises   LOOKUP localhost                   [observed (no completion hook)]

[js-runtime-lab] net stats     : requests=0 synthetic=0 passthrough=0 blocked=0 errors=0
[js-runtime-lab] native        : hooked=net,http,https,tls,http2,dgram,dns,dns.promises,dns.resolver  egress=4 blocked=0
```

`observed (no completion hook)` is deliberate wording, not a missing status. The native hooks sit on
the *entry* to an outbound call — the point where the target is known and the policy can decide.
They do not wrap the socket's event stream, so nothing here knows whether the connection later
succeeded, was refused or timed out. Printing `pending` would suggest a result is still coming;
there is no result coming, and saying so is the honest option. Use the sample's own output for the
outcome, the audit line for the attempt.

Add `--strict-loopback` on that command and every one of the four becomes
`[BLOCKED (host_not_allowlisted)]` with `egress=4 blocked=4`, because the sample's target is
`127.0.0.1:1` — loopback is allow-listed by default, so denying it has to be asked for explicitly.

Header values and bodies are redacted before they reach the trace. A header whose name contains
one of `net.sensitiveKeys` is stored as `[REDACTED]`; a body containing one of them is replaced with
`[REDACTED body <n>B]` so the shape stays visible and the value does not. Only the first
`net.headerCountLimit` headers are kept and each value is cut at `net.headerValueLimit`.

### Real traffic (`--passthrough`)

`net.passthrough: true` makes the hook call the real `fetch` instead of answering synthetically, so
you can see what a sample actually sends. Two things are worth knowing before you turn it on.

First, `performance` has a real object behind the shim. The shim answers allow-listed members from
a fake and returns `undefined` for everything else; Node's `undici` calls
`performance.markResourceTiming()` when a response body finishes, which used to land on that
`undefined` and die with `TypeError: markResourceTiming is not a function` — thrown from inside
`undici`, so it read as the sample's bug. Two layers now handle it: the observer forwards any member
the native `performance` actually has (recorded as `hint: 'native passthrough'`, so the trace still
shows the read), and `net-observer` additionally restores the whole native object for the duration
of a passthrough run. In that run `performance.*` reads are no longer traced, because the shim is
swapped out entirely; the synthetic path keeps the full trace.

Second, passthrough needs a reachable target. The demo sample points at `api.example.com` and
`collector.example.net`, which do not resolve; on a network whose resolver waits out the full
timeout, each lookup can block for several seconds (`ENOTFOUND` after ~7.7 s on the machine this was
written on). The demo raises `maxRuntimeMs` to 30 s when `--passthrough` is passed so the sample
still finishes, and the three lookups then show up as `errors=3` with `transport: pending`. Point
the sample at a host you control if you want to see completed real responses.

### What this does not cover

This is still an observation point, not a kernel-level network sandbox. v1.4.0 closes the two
module gaps that v1.3.0 left open and fixes the ESM caveat, but three holes remain, and they are
listed here rather than left for you to discover:

1. **Value-captured built-in functions.** `import net from 'node:net'` then `net.connect(...)` is
   covered, and so is `import { connect } from 'node:net'` — the patch calls
   `module.syncBuiltinESMExports()`, which re-points the named bindings of every namespace that was
   already created. What no patch can reach is a *value* captured into a local variable
   (`const { connect } = net` then calling `connect`) or passed to a callback before the hook was
   installed. The sandbox installs hooks before it dynamically imports the sample, so the normal
   path is covered — but a dependency that captured a reference at load time is not.
2. **Worker threads get their own module instances.** A `worker_threads` worker importing
   `node:net` gets an unpatched copy, because the patch lives in the realm that installed it.
3. **`child_process` is handled one layer up.** A sample that spawns another Node process leaves
   this layer entirely, so the spawn itself is what v2.0.0 constrains — see "Child processes"
   below. What is inherited is the preload, not the patch: the child re-installs its own hooks in
   its own process, and a grandchild whose handshake fails is killed rather than trusted.

Two clarifications about layers that now look covered but are worth understanding:

- **`node:tls` and `node:http2` are wrapped for labelling, not for the stop.** Both are audited
  with their own `protocol` (`tls`, `http2`), so an `https.request` is no longer mislabelled as
  plain `net`. The call that actually gets refused is `net.Socket.prototype.connect`, which both
  of them go through — the explicit wrapper exists because the audit has to say which API the
  sample reached for, not because `tls.connect` is a separate door.
- **`dns.Resolver` is a separate door.** `dns.resolve4(...)` and `new dns.Resolver().resolve4(...)`
  do not share a code path, so the module-level functions and the prototype methods are patched
  separately and reported under `dns` and `dns.resolver`. A resolver instance created *before* the
  hook is installed is still refused, because the lookup goes through the (patched) prototype at
  call time.

Within those limits the block mode is real: a direct `net.connect`, `http.request`, `dns.lookup`,
`tls.connect`, `http2.connect`, `dns.Resolver#resolve4` or `dgram` send is rejected before any
packet is built, and the rejection is audited first. What the layer cannot do is stop code that
never goes through these modules. Node 22's permission model has no network flag, so there is no
cheaper backstop underneath — the OS-level containment in "Scope and intended use" is the part
that actually holds when this layer is bypassed.

## Child processes

A sample that calls `child_process.spawn` is a sample that has left the trace: whatever the child
does is invisible to the observer, and Node 22's permission model only refuses it — it does not
offer a supervised alternative. v2.0.0 adds one, through a broker installed inside the runtime
child before the sample is imported.

```json
"spawn": {
  "mode": "deny",
  "maxDepth": 1,
  "maxSpawns": 4,
  "allowNode": true,
  "handshakeTimeoutMs": 2000
}
```

| Mode | Behaviour |
|---|---|
| `deny` (default) | Every entry point throws `JRL_SPAWN_DENIED` and writes an audit event with `action: 'denied'`. Nothing is started. |
| `supervise` | Only Node binaries, only inside the argv the broker builds. `exec`, `shell`, `detached`, sync APIs, and any argument starting with `-` are refused. |

There is no `allow` mode. A switch that turns the boundary off would be copied into someone's
config file, and the default would stop meaning anything.

Six entry points are wrapped: `spawn`, `spawnSync`, `exec`, `execFile`, `execFileSync`, `fork`.
`exec` is always refused — it implies a shell. `spawnSync` and `execFileSync` are refused even in
`supervise`, because a synchronous call cannot complete a handshake before returning; keeping it
would mean an entry point that looks supervised and never was.

The refusal reason is a closed vocabulary, so a log reader never has to guess:

```
mode_deny  depth_exceeded  budget_exhausted  non_node_not_allowed
shell_not_allowed  detached_not_allowed  flag_injection  sync_not_supported  no_target
handshake_timeout
```

`no_target` is the one refusal that is easy to get wrong by accident: the first argument to
`spawn` / `execFile` is the *script*, not the executable — the executable is replaced with the
broker's own Node binary. A call with no script would start a REPL, which is an interactive
shell by another name, so it is refused instead.

```bash
npm run run:one -- samples/authorized/spawn-probe.mjs   # refused, and the trace says why
```

```
result.error_code     JRL_SPAWN_DENIED
result.error_reason   mode_deny
events.jsonl          target: 'child_process'  status: 'blocked'  reason: 'mode_deny'
summary.json          spawn_denied: 1
```

**What moved.** Because the broker refuses before the Job Object ever sees the request, three
samples that used to exercise the process cap now exercise the broker instead: `crash-tree.mjs`,
`process-tree.mjs`, and `spawn-bomb.mjs` all stop at `JRL_SPAWN_DENIED` under the default mode.
That is the intended direction — whichever guard stands first is the one you observe — but it means
the process-cap path is only reachable with `spawn.mode` set to `supervise`.

### A supervised child is a handshaked child

Starting a child is the easy half. The half that matters is proving the child is actually inside
the boundary, because a child that silently failed to install its hooks looks exactly like one
that succeeded: same exit code, same empty stderr, same nothing in the trace.

Every supervised child therefore gets a preload (`packages/child-broker/src/preload.mjs`) through
`--import`, which installs the net observer and the broker in *its* process before the sample
runs. It then writes one line to stderr:

```
[jrl-handshake] <nonce>
```

The nonce is 16 random bytes generated per spawn and passed only through the child's environment.
The broker holds the stderr pipe open, reads the *first* line, compares it exactly, then releases
the pipe so the child cannot block on a full buffer. Anything else — a wrong nonce, a missing line,
the child exiting first — kills the child with `SIGKILL` and writes an audit event with
`reason: 'handshake_timeout'`.

Why the handshake exists at all: there are three ways a preload can fail, and only one of them is
quiet.

| Failure | What you see without a handshake | Detected? |
|---|---|---|
| The file is missing | `ERR_MODULE_NOT_FOUND`, child dies | Loud already — no handshake needed |
| The preload throws | Uncaught exception, child dies | Loud already — no handshake needed |
| The preload swallows its own error | Child runs normally, zero hooks, empty trace | **Only the handshake catches this** |

`handshakeTimeoutMs` defaults to 2000ms. The design originally said 500ms; measured preload cost
here is about 40ms, but cold `windows-latest` CI runners are slow enough that 500ms produced
false negatives — a healthy task killed as if it had failed to handshake.

### The environment is rebuilt, not inherited

A supervised child does not receive the sample's `opts.env`. It receives an allow-list of OS facts
(`SystemRoot`, `TEMP`, `PATH`, `COMSPEC`, `PATHEXT`, `APPDATA`, …) plus the `JRL_*` strategy the
broker injects. This is not tidiness — it is the difference between a boundary and a suggestion:

- `NODE_OPTIONS=--allow-fs-read=*` in a child's environment is enough to read `C:/Windows/win.ini`
  under an otherwise intact `--permission` model.
- `NODE_OPTIONS=--import=<anything>` runs *before* the preload, so a sample that supplies it gets
  its own code executed ahead of the hooks that are supposed to constrain it.

Filtering is not enough for either of those: one missed variable and the whole layer is gone. The
sample's environment is discarded whole and rebuilt from the allow-list, which is closed rather
than a denylist.

```bash
npm run run:one -- samples/authorized/spawn-env-escape-probe.mjs   # env attempt, refused in deny
```

Under `supervise` the same sample shows what the child actually received:

```json
"child": { "nodeOptions": null, "escapeMarker": null, "spawnMode": "supervise" }
"spawn": { "spawned": 1, "handshakes": 1, "handshakeFailures": 0 }
```

`nodeOptions: null` is the finding. The sample set `NODE_OPTIONS` on its own spawn call; the child
never saw it.

**What this still does not cover.** The preload installs hooks that refuse, not hooks that report:
a grandchild's blocked `net.connect` is real, but it does not appear in the parent's
`events.jsonl`. Merging those two logs needs an IPC channel, which is not part of v2.0.0. A
grandchild's *observations* are therefore empty even when its *refusals* are enforced.

`supervise` also still sits behind Node's own permission model, which has no policy for child
processes — only `--allow-child-process`, on or off. With the shipped `runtime.allowChildProcess:
false` the broker approves the call and the runtime still refuses it with `ERR_ACCESS_DENIED`; the
child re-checks `process.permission.has('child')` and warns about exactly that. Set
`runtime.allowChildProcess: true` to see a supervised child actually run. That flag stays a blunt
instrument — the broker decides *which* children are allowed, but Node still only understands
on or off, so the two must be configured together or nothing starts.

### What the child can actually read

`--permission` alone is not a boundary: `--allow-fs-read=<dir>` opens that whole subtree, and the
obvious list included the project root. That is the wrong side of the line — `config/policy.json`
lives there, and a sample that can read the policy can pick the actions you did not deny. The read
surface is now three entries and nothing else:

| Path | Why it has to be readable |
|---|---|
| the sample's own directory | it is the thing being run |
| `apps/runtime-host/src/` + `packages/` | the bootstrap script and the modules it imports (`proxy-observer` needs `env-core`, `child-broker` needs `net-observer`), which resolve at run time |
| the task's `traces/<taskId>/` directory | the only writable path, and the child re-reads its own trace on demand |

`config/`, `.env*`, `tests/`, `scripts/`, and `reports/` are outside it. The three entries are built
once (`HARNESS_READ_PATHS` in `apps/runtime-host/src/index.mjs`) and handed to both the sample child
and the broker's `JRL_SPAWN_READ_PATHS`, because two lists drifting apart is how a grandchild ends up
reading what its parent cannot.

`syncBuiltinESMExports()` is called after patching, so `import { spawn } from 'node:child_process'`
at the top of a sample still reaches the broker. A sample that copies the reference into a local
const before the patch is a different matter — that is plain JavaScript value capture, and only
ordering the broker before the sample import defends against it.

## Repository layout

```
apps/
  runtime-host/      Node 22 child-process execution host (runTask + child.mjs)
  trace-analyzer/    missing-API clustering -> shim suggestions
  task-router/       extension-based routing (js -> runtime, binary -> rea)
  report-engine/     Markdown report writer
  mcp-server/        stdio MCP gateway (4 meta-tools)
packages/
  config-loader/     env + auto-detection path resolution, local overrides
  env-core/          V1/V2/V3 environment allow-lists
  proxy-observer/    Proxy-based trace collection
  net-observer/      egress hooks (observe and block modes)
                     index.mjs   fetch / XMLHttpRequest
                     native.mjs  node:net / http / https / tls / http2 / dgram / dns / dns.Resolver
                     policy.mjs  the single allow/deny rule
  child-broker/      child_process policy (deny and supervise modes)
                     index.mjs    the policy, the argv builder, env allow-list
                     preload.mjs  what a supervised child installs before the sample
  trace-schema/      hand-written schema checks + redact()
  policy-engine/     shim review (allow mock / deny system, file, network)
  adapters/          dsh-mcp / rea-v8-inspector / rea-gateway
skills/javascript/   5 JS skills + shared workflows
samples/authorized/  benign regression fixtures (see its README)
config/              defaults, policy, mcp state
traces/ reports/ tests/ scripts/
CONTRIBUTING.md      contribution and issue expectations
```

## Deliberately not built

Two more containment layers were designed, measured on the target machine, and then dropped. They are
written down here because the next person to ask "why is there no low-integrity child?" deserves the
measurement, not a shrug. The full record is
[docs/design-v2.0.0-isolation.md §9](./docs/design-v2.0.0-isolation.md).

**v3.0.0 · `isolate-low` — a low-integrity-level child process.** Measured on Windows 11 Home
10.0.26100, non-admin, Medium IL: a low-IL (S-1-16-4096) process does get its writes refused
(`EPERM` writing an ordinary folder and `%APPDATA%`), and that is the entire benefit. It does **not**
buy read isolation — `C:\Windows\win.ini` and this repository's `package.json` read back byte-identical —
and it does not buy network isolation (`fetch` to example.com and baidu.com both returned 200, one of
them only after a timeout). It is also moot for anything this runtime actually runs: Node children are
already pinned by `--allow-fs-write=<traceDir>`, and non-Node children cannot start at all because
`config/default.json` sets `spawn.mode: deny`. Refused for the same reason three other paths were:
`CreateProcessAsUserW` returns `err=2` for every token shape obtainable without admin, `runas
/trustlevel:0x4000|0x10000|0x20000` all exit 1, `SAFER` computes a level and then fails the same way,
and `prlimit --as` on Linux kills V8 before the sample loads (150/250/400 MB all died) because V8
reserves address space at startup.

**v3.1.0 · `isolate-appcontainer` — an AppContainer child.** The container itself works: profile
creation returns 0, writes outside the granted directory are denied, the registry and `C:\` are denied,
and it starts with no network at all (`curl` exits 6). It cannot run Node —
`EPERM: operation not permitted, lstat 'D:\'` out of `realpathSync` — which makes it a container for
something other than the thing this project executes.

What that leaves is the honest summary already in *Scope and intended use*: on Windows the run is
contained by a Job Object plus Node's permission model plus the observer hooks, and a sample that
escapes all three is a sample you should have run in a disposable VM. For genuinely untrusted code the
answer is a different runtime (isolated-vm's separate V8 isolate, or a WASM sandbox), not another
operating-system access restriction.

Three smaller things were also considered and left out. They are listed here so nobody re-proposes
them expecting a different answer:

**A linter (eslint / oxlint / prettier).** The repository has no third-party dependencies and the
lockfile is deliberately 15 workspace links long; adding a linter would put a few hundred packages
behind a `npm ci` that currently finishes in about a second, and the rules that actually caught bugs
here were about *shape* (a `fetch` that never checks `res.ok`, a constant reassigned, a module that
outgrew its neighbours), not about style. `npm run lint` covers the part that machines can decide
cheaply: `scripts/check-syntax.mjs` parses every tracked `.mjs`/`.cjs`, and
`scripts/check-module-size.mjs` fails when a module crosses 28 KB (32 KB under `tests/`). Formatting is
left to the author; the diff review is where it belongs.

**Splitting `packages/child-broker` and `packages/net-observer`.** They are the two largest modules
(25 KB and 26 KB) and both are single-concern by construction: one holds the child-process policy and
the argv builder, the other holds the egress hooks. Splitting them would move the invariants I1–I4 and
the mode table into a second file each, which is exactly where a reader stops reading. The size gate
keeps them from growing further, and each file opens with an inventory of what it exports and what it
promises.

**Splitting this README.** It is one page because the claims depend on each other — the exit table
means nothing without the declaration rules, and "sandboxed" means nothing without the platform table.
The index above is the compromise: jump straight to the part you need instead of following six links.

## Scope and intended use

This project is built for **authorized** analysis: your own code, samples you have permission to
examine, CTF material, and malware triage in an isolated environment. It records what a sample does
and proposes the minimum environment it needs — it does not help a sample escape its sandbox.

The samples under [`samples/authorized/`](./samples/authorized/) are **benign regression fixtures**:
each one attempts a single class of escape and is expected to be *denied*. A passing result is a
refusal. Every file carries a marker line saying so, and the directory README inventories all of
them. Contributions and issue expectations are in [CONTRIBUTING.md](./CONTRIBUTING.md).

Three of them are expected to *fail* rather than complete, and that expectation is machine-checked:
[`samples/authorized/expectations.json`](./samples/authorized/expectations.json) states the mechanism
(`spawn_denied >= 1` with `error_text` naming the refusal, for the two tree samples; a
`Failed to allocate memory` error with no spawn denial for the memory one), `scripts/run-one.mjs`
exits 3 when it holds, and `node scripts/check-expectations.mjs --traces` replays the predicates
against recorded traces. The list is deliberately hard to keep: a declaration that stops matching
counts as a failure, and a declared sample that starts passing has to be removed from the list.

## Disclaimer

The software is provided **"as is", without warranty of any kind**, express or implied, including
but not limited to the warranties of merchantability, fitness for a particular purpose, and
non-infringement. See [LICENSE](./LICENSE) for the full MIT terms.

- You are responsible for holding the rights to any sample you feed into this tool, and for complying
  with the terms of service of any system that sample interacts with.
- Analyzed JavaScript runs inside a Node process with an explicit environment allow-list, a timeout,
  and optional memory/process caps. That is a containment measure, **not** a hardened security
  boundary. Treat a hostile sample as hostile: run it in a disposable VM or container, never on a
  machine holding credentials or personal data.
- Trace output can contain fragments of the sample itself — including URLs, tokens, or personal data
  it touched. Review `traces/` and `reports/` before sharing them.
- Shim suggestions produced by the analyzer are **proposals**. Applying them changes how a sample
  behaves; the policy engine's review exists so a human stays in that loop.
- The authors accept no liability for loss or damage arising from use of this software.

## License

[MIT](./LICENSE) © 2026 John

Third-party prior art, and what was actually borrowed from it, is listed in
[CONTRIBUTING.md → Prior art](./CONTRIBUTING.md#prior-art-reading-is-not-copying). The short version:
no third-party code is vendored here, and the sandbox conclusions are measurements, not copies.
