# js-runtime-lab

[![ci](https://github.com/jwcy-jy/js-runtime-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/jwcy-jy/js-runtime-lab/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
An automated JS **environment-shimming laboratory**: run a browser-only JavaScript sample inside an
isolated Node 22 child process, record every access it makes to `window` / `navigator` / `document` /
`location` through a `Proxy` observer, turn the failures into a list of missing APIs, and only apply
the suggested shims after a policy engine has reviewed them.

Everything is traced, reproducible, and reviewable — the point is not to make a sample run by any means,
but to produce an audit trail that says *why* each shim is needed and *who* approved it.

## How it works

1. **Route** — a sample is dispatched by extension: `.js` / `.mjs` to the Node runtime, binaries and
   firmware to the REA (Ghidra) chain.
2. **Run** — the sample executes in a separate Node 22 process with an explicit environment allow-list,
   a hard timeout, and an optional memory / process cap. The parent never inherits its own env into the child.
3. **Observe** — a `Proxy` layer records reads, writes, and calls against the global objects and streams
   them out as JSONL events.
4. **Analyze** — missing APIs are clustered into `add_mock_property` / `add_mock_method` suggestions.
5. **Review** — the policy engine decides which suggestions may land. System commands, arbitrary file
   reads, and network egress are denied by default.
6. **Report** — a Markdown report is written with the full event, summary, and result set.

## Requirements

- **Node.js 22 or newer** (`>=22`). The runtime host checks this and reports a friendly hint if it is not met.
- No native build toolchain, no compiler, no database. The project has **zero runtime dependencies**.
- Optional: a REA gateway (`dsh-rea-mcp-lite`) if you want the binary / firmware analysis chain.
  Everything else works without it, and a missing gateway degrades to a printed hint rather than an error.

## Installation

```bash
git clone https://github.com/jwcy-jy/js-runtime-lab.git
cd js-runtime-lab
```

There is nothing to install — the package has no dependencies. Verify that your Node version is 22+:

```bash
node --version   # must print v22.x or newer
```

If Node is not on `PATH`, or you keep several versions around, point the project at the right binary:

```bash
# macOS / Linux
export JS_RUNTIME_NODE=/usr/local/bin/node

# Windows PowerShell
$env:JS_RUNTIME_NODE = 'C:/path/to/node22/node.exe'
```

## Quick start

```bash
# unit tests (10 specs across 3 files)
node --test tests/unit/*.test.mjs

# secrets cannot be committed
node scripts/check-gitignore.mjs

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
| `health_check` | Runtime / REA availability and which groups are on |
| `list_capabilities` | Enumerate capability groups and their state |
| `activate_tool_group` | Turn `rea` / `pcap` / others on or off |
| `invoke_tool` | `run_sample` for the shim chain, or forward to a REA tool |

```json
{ "tool": "run_sample", "arguments": { "sample": "/abs/path/sample.mjs", "env_version": "v2" } }
```

Register it in any MCP client as a stdio server; no HTTP port is opened.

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

All of these can be supplied through `.env` instead of the shell. Scalar overrides: `JS_RUNTIME_PORT`, `JS_RUNTIME_MAX_CONCURRENCY`, `JS_RUNTIME_MAX_RUNTIME_MS`,
`JS_RUNTIME_MAX_MEMORY_MB`, `JS_RUNTIME_MAX_PROCESSES`, `JS_RUNTIME_MAX_TRACE_EVENTS`,
`JS_RUNTIME_MAX_EVENT_BYTES`, `JS_RUNTIME_MAX_LOG_BYTES`, `JS_RUNTIME_NET_MODE`,
`JS_RUNTIME_NET_PASSTHROUGH`, `JS_RUNTIME_NET_ALLOW_HOSTS`, `JS_RUNTIME_NET_MAX_REQUESTS`,
`JS_RUNTIME_NET_MAX_BODY_BYTES`, `REA_MCP_ENABLED`, `JS_RUNTIME_CONFIG_LOCAL`.

Defaults: concurrency 2, timeout 3000 ms, memory 128 MB, 10000 trace events, 4 KB per event,
10 MB per task. `config/policy.json` allows four mock operations and denies `exec_system_command`,
`read_arbitrary_file`, and `network_egress`; `reviewRequired: true` means nothing is applied un-reviewed.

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
broken. The layer hooks `fetch` and `XMLHttpRequest` and emits `network_request` /
`network_response` events into the same trace as every other observation.

`XMLHttpRequest` is hooked **only when the environment already provides it**. Node 22 has no such
object, and the observer does not invent one: fabricating it would let a sample call an
`XMLHttpRequest` that is not real and receive statuses, timings and error codes indistinguishable
from a genuine response. When it is absent, `stats.xhrHooked` is `false` and the run says so —
treat that as a stated blind spot rather than a silent gap. To observe XHR, inject a polyfill first.

```bash
npm run net:observe                       # record + synthesise, nothing leaves the machine
npm run net:observe -- --passthrough      # record + really send the request
npm run net:block -- --allow=example.com  # record + deny every other host
```

| `net.mode` | what happens |
|---|---|
| `off` | no hook installed. Identical to pre-P2 behaviour, and the default. |
| `observe` | every request is recorded. The sample receives a synthetic `200` with a small JSON body, so it keeps running instead of dying on a DNS error. Set `net.passthrough: true` to also send it for real. |
| `block` | recorded, then checked against `net.allowHosts`. Rejected requests fail with `err.code === 'JRL_NET_BLOCKED'`, so the sample takes its own error branch. An empty allow list denies everything. Every decision goes through `packages/net-observer/src/policy.mjs`; a blocked request emits an `action: 'blocked'` audit event with `host`, `reason` and `at` **before** it fails. |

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

Header values and bodies are redacted before they reach the trace. A header whose name contains
one of `net.sensitiveKeys` is stored as `[REDACTED]`; a body containing one of them is replaced with
`[REDACTED body <n>B]` so the shape stays visible and the value does not. Only the first
`net.headerCountLimit` headers are kept and each value is cut at `net.headerValueLimit`.

### Real traffic (`--passthrough`)

`net.passthrough: true` makes the hook call the real `fetch` instead of answering synthetically, so
you can see what a sample actually sends. Two things are worth knowing before you turn it on.

First, the environment shim replaces `globalThis.performance` with a whitelisted `Proxy`. Node's
`undici` calls `performance.markResourceTiming()` when a response body finishes, and the shim has no
such method — a real `fetch` dies with `TypeError: markResourceTiming is not a function`. The
net-observer therefore restores the native `performance` object for the duration of a passthrough
run. The trade-off is that `performance.*` reads are no longer traced in that run; the synthetic
path never touches `undici`, so it keeps the full trace.

Second, passthrough needs a reachable target. The demo sample points at `api.example.com` and
`collector.example.net`, which do not resolve; on a network whose resolver waits out the full
timeout, each lookup can block for several seconds (`ENOTFOUND` after ~7.7 s on the machine this was
written on). The demo raises `maxRuntimeMs` to 30 s when `--passthrough` is passed so the sample
still finishes, and the three lookups then show up as `errors=3` with `transport: pending`. Point
the sample at a host you control if you want to see completed real responses.

### What this does not cover

This is an observation point, not a network sandbox. It sees `globalThis.fetch` and
`XMLHttpRequest` — the two entry points browser-targeted code normally uses. A sample that imports
`node:http`, `node:net`, or `node:dns` directly bypasses it, and Node 22's permission model has no
network flag to fall back on. `samples/authorized/net-probe.mjs` demonstrates exactly that: raw
`net.connect` still reaches the outside world. Treat the trace as evidence of what a sample *tried*
through the browser API surface, and keep the OS-level containment honest in the README's
"Scope and intended use" section rather than assuming this layer closes it.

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
  net-observer/      fetch / XMLHttpRequest hooks (observe and block modes)
  trace-schema/      hand-written schema checks + redact()
  policy-engine/     shim review (allow mock / deny system, file, network)
  adapters/          dsh-mcp / rea-v8-inspector / rea-gateway
skills/javascript/   5 JS skills + shared workflows
samples/authorized/  benign regression fixtures (see its README)
config/              defaults, policy, mcp state
traces/ reports/ tests/ scripts/
CONTRIBUTING.md      contribution and issue expectations
```

## Scope and intended use

This project is built for **authorized** analysis: your own code, samples you have permission to
examine, CTF material, and malware triage in an isolated environment. It records what a sample does
and proposes the minimum environment it needs — it does not help a sample escape its sandbox.

The samples under [`samples/authorized/`](./samples/authorized/) are **benign regression fixtures**:
each one attempts a single class of escape and is expected to be *denied*. A passing result is a
refusal. Every file carries a marker line saying so, and the directory README inventories all of
them. Contributions and issue expectations are in [CONTRIBUTING.md](./CONTRIBUTING.md).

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
