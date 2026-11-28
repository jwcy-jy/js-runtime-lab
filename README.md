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
`JS_RUNTIME_MAX_EVENT_BYTES`, `JS_RUNTIME_MAX_LOG_BYTES`, `REA_MCP_ENABLED`, `JS_RUNTIME_CONFIG_LOCAL`.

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
  trace-schema/      hand-written schema checks + redact()
  policy-engine/     shim review (allow mock / deny system, file, network)
  adapters/          dsh-mcp / rea-v8-inspector / rea-gateway
skills/javascript/   5 JS skills + shared workflows
samples/authorized/  samples you are allowed to run
config/              defaults, policy, mcp state
traces/ reports/ tests/ scripts/
```

## Scope and intended use

This project is built for **authorized** analysis: your own code, samples you have permission to
examine, CTF material, and malware triage in an isolated environment. It records what a sample does
and proposes the minimum environment it needs — it does not help a sample escape its sandbox.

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
