# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.5.0] - 2026-12-07

### Added

- **Entry points refuse samples outside `samples/`.** `scripts/run-one.mjs` and
  `scripts/net-observe.mjs` both did `path.resolve(ROOT, positional[0])` and then only checked that
  the file existed, so `run-one ../../.env` would run anything on the machine under the project's
  name. `scripts/lib/sample-path.mjs` now resolves the root to its real path first (the short 8.3
  form `C:\Users\ZHUANZ~1\…` that `os.tmpdir()` returns would otherwise be judged as outside the
  tree), compares against the real `samples/` root with a separator-aware prefix test, and fails with
  `SAMPLE_OUTSIDE` / `SAMPLE_MISSING` before anything spawns. `tests/unit/sample-path.test.mjs`
  covers the four escapes: `../`, an in-repo file outside `samples/`, the sibling `samples-other/`,
  and a symlink pointing out of the tree.
- **`package-lock.json`, `npm ci`, and a lockfile-sync gate.** CI never installed anything — it ran
  `node --test` against a tree with no `node_modules` and no lockfile, which is how
  `workspace:*` survived from the first commit (see the C1 entry below). The lockfile is now
  committed (lockfileVersion 3, 15 workspace links, no external package), CI runs
  `npm ci --no-audit --no-fund` with `cache: npm`, `.githooks/pre-push` refuses a push where
  `package.json` is staged without `package-lock.json`, and `scripts/check-gitignore.mjs` lists the
  lockfile in `MUST_TRACK` so a `.gitignore` edit cannot quietly drop it.
- **`npm run lint`: syntax plus a module-size ceiling.** `scripts/check-syntax.mjs` parses every
  tracked `.mjs`/`.cjs` with `node --check`; `scripts/check-module-size.mjs` fails above 28 KB
  (32 KB under `tests/`). No third-party linter — see the new paragraph in
  `## Deliberately not built` for why, and note that the bugs this project actually had were about
  shape (a `fetch` that never checked `res.ok`, a `const` reassigned, a module outgrowing its
  neighbours), not style.
- **`supported` is now separate from `available`.** `probeSandbox()` answered the same
  `{available: false, provider: 'none'}` whether the platform had no provider at all or had one that
  failed to start, so a macOS run and a Linux run without bubblewrap read identically. `runner.mjs`
  exports `platformSupport(platform)`, every probe branch carries `supported`, and the unsupported
  `reason` points at `docs/platforms.md`, which is new and states the three states plus what each
  entry point does when no provider is present.
- **Trace directories are written atomically.** `runTask` did `mkdir(traceDir)` and then wrote the
  three files at the end, so anything thrown in between (a schema rejection at
  `TraceSummarySchema.parse`, a kill during a long run) left a directory that looks like a trace and
  has no `summary.json` — `traces/` had two such ghosts. `apps/runtime-host/src/trace-dir.mjs` writes
  into `<traceDir>.partial` and `rename`s it into place only after all three files exist; the
  `finally` block discards the staging directory, `installStagingGuard` removes it on SIGINT (130) /
  SIGTERM (143), and the three CLI entry points sweep `.partial` directories older than a minute so a
  `kill -9` cannot accumulate them. `tests/unit/trace-atomicity.test.mjs` covers the naming, the
  discard on failure, the overwrite path, the sweep's age gate, and the signal handlers.
- **`SECURITY.md`, issue templates, and a README index.** The containment claims are the product, so
  the security policy says what counts as a vulnerability (an escape, an `isolation` field claiming a
  face the run did not get, a trace that can impersonate another sample, environment leakage, a
  predicate satisfiable for the wrong reason) and what does not (a sample that crashes; macOS, which
  has no provider). `.github/ISSUE_TEMPLATE/bug_report.yml` asks for the platform, the probe output,
  and the trace directory; `config.yml` disables blank issues and routes escapes to the private
  channel. `## Where to read what` at the top of the README turns the 700-line page into a table of
  entry points. `tests/unit/repo-hygiene.test.mjs` fails when any of it drifts — including when the
  spec count in `Quick start` stops matching the number of files in `tests/unit`.
- **Two shape checks the suite was missing.** A duplicated `# heading` is invisible to every behaviour
  test: this branch had pasted `# 待办与基线` twice at the top of `docs/TODO.md`, so the document opened
  by saying its own name twice. `repo-hygiene` now walks every tracked `*.md` (fence-aware) and fails on
  a second level-one heading. The same file also parses the `N 条：P pass / F fail / S skipped` line in
  the TODO header and asserts `P + F + S === N` — the first draft of that line read 251 / 248 / 2, which
  adds to 250, and nothing else in the repo would have noticed.
- **Export inventories at the head of the two largest modules.** `packages/child-broker` (25 KB) and
  `packages/net-observer` (26 KB) each open with the list of what they export and which of those calls
  have side effects, so the invariants I1–I4 and the mode table are not buried behind 500 lines.
  Neither file is split; the size ceiling keeps them from growing.

- **The gateway's protocol branches are testable, and tested.** `apps/mcp-server/src/index.mjs`
  handled JSON-RPC in a function that could not be imported without starting the gateway — the file
  `await`s the config loader, attaches a `stdin` listener and writes to `stdout` at module scope — so
  none of its branches had a test (`docs/TODO.md` carried it as C3). The branches now live in
  `apps/mcp-server/src/rpc.mjs` behind `createHandler({ healthCheck, loadState, saveState, invokeTool })`,
  and `tests/unit/mcp-rpc.test.mjs` covers twelve of them. The one that matters most is ordering: an
  unknown capability group has to return `-32602` **before** `saveState` runs, or a test run rewrites
  `config/mcp-state.json` — a file `.gitignore:23` ignores, so a corrupted one leaves no trace in git.
  `tests/unit/adapters.test.mjs` adds nine checks over the three adapters, whose risk is drift rather
  than arithmetic: `dsh-mcp`'s declared capability names are asserted to equal the gateway's `TOOLS`
  name-for-name and in order, because a consumer that follows the adapter and calls a name the gateway
  never registered gets `-32601` and nothing else goes red.
- **The AppContainer and low-integrity layers are documented as not built, with the measurements.**
  README gains `## Deliberately not built`: v3.0.0 `isolate-low` buys write isolation and nothing else
  (reads of `win.ini` and the repository manifest come back identical; both `fetch` targets returned
  200), and it is moot because non-Node children cannot start at all under `spawn.mode: deny`; v3.1.0
  `isolate-appcontainer` contains writes, registry and `C:\` but cannot launch Node at all. Both are
  refused for a reason that will not expire, so the section says so instead of leaving the gap to look
  like an oversight.

- **Linux has a real sandbox provider now: bubblewrap, not a degraded path.** Until now
  `probeSandbox()` answered `{ available: false, reason: 'platform linux not supported' }` and every
  Linux run was the degraded path — the platform the ubuntu CI jobs use had no containment at all, and
  three samples that fail *because* the sandbox stops them were recorded as ordinary failures.
  `apps/runtime-host/src/sandbox/bwrap.mjs` is the peer of `job-host.ps1`: `--ro-bind / /` with one
  writable `--bind` for the trace directory, `--unshare-pid --die-with-parent --new-session` for
  whole-tree reclamation, `--unshare-net` while `net.mode` is `off`, and cgroup v2
  (`systemd-run --user --scope`) for the memory and task caps. `runner.mjs` became a provider
  dispatcher: both platforms return the same envelope, and `sandbox` says which one ran the sample.
  The host records `status: resource_limit` when a run dies at `exit 137` with a memory cap in force.
  `summary.isolation` now states, per face, what actually provides it (`ro-bind` / `namespace` /
  `hooks-only` / `systemd-scope` / `unsupported`) — a run under observer hooks is not a run under a
  kernel boundary, and the trace has to distinguish them. `prlimit --as` was rejected after measuring:
  V8 reserves address space at startup, so 150/250/400MB all killed node before the sample loaded.
  See `docs/run-on-linux.md`.
- **An expected failure is now a claim that can be wrong, not a label that can be applied.** Three
  samples (`crash-tree`, `process-tree`, `mem-pressure`) fail on purpose, and until now nothing
  distinguished them from a sample that broke. `samples/authorized/expectations.json` states, per
  sample, which mechanism stops it — as predicates over the trace (`spawn_denied >= 1` together with
  `error_text` naming the refusal; for the memory sample, an allocation failure with
  `spawn_denied == 0`) — plus a `why` line and a `disconfirmed_by` line naming the observation that
  would prove the entry wrong. `scripts/run-one.mjs` gains a fourth exit code: **3** when every
  predicate holds, **1** when a declared failure does not reproduce (each unmet predicate is printed,
  and the run counts as a real failure) or when a declared sample unexpectedly completes.
  `scripts/check-expectations.mjs` validates the declarations statically — an entry whose mechanism
  reads only `status` is rejected, because a sample that fails for a brand new reason has the same
  status and such an entry would quietly absorb it — and with `--traces` replays each declaration
  against that sample's newest trace. Both run in `npm test` and in CI.
- **A licence guard, because "read the source" and "take the source" are one commit apart.** Every
  sandbox mechanism in this project was learned by reading neighbouring projects, and none of their
  code is here — but nothing enforced that. `scripts/check-licenses.mjs` now fails the build when a
  `vendor/` / `third_party/` payload appears, when any manifest depends on something outside the
  workspace, or when a file carries a licence header other than MIT. It runs in `npm test` and in CI
  next to the existing secret-path guard. `CONTRIBUTING.md` gains a *Prior art: reading is not
  copying* table naming the neighbours (isolated-vm ISC, ses Apache-2.0, vm2 MIT, quickjs-emscripten
  MIT, Frida LGPL-2.0-with-WxWindows-exception) and what each licence would oblige.

### Fixed

- **The inspector adapters no longer turn a missing endpoint into empty results.** `/json/list` and
  `/json/version` were fetched and parsed without checking `res.ok`, so a 404 body of `{}` reached
  `targets.filter` and threw `targets.filter is not a function` — or, on the version endpoint, quietly
  became `{ browser: undefined, protocolVersion: undefined }`. Both read as "the source is broken"
  when the truth is "nothing is listening on that port", which is a different first move. Each now
  throws naming the endpoint and its HTTP status.
- **A sandbox that never started no longer reads like a sample that failed.** The bwrap provider ran
  `systemd-run` with the *sample's* curated environment, which carries no `XDG_RUNTIME_DIR` or
  `DBUS_SESSION_BUS_ADDRESS`; the launcher therefore exited 1 with "Failed to connect to user scope bus",
  and every Linux task came back `failed, exit_code 1, total_events 0` while the probe — run with the real
  environment — reported `memoryScope: true`. The launcher now builds its own environment, and its stderr
  is filed as `sandbox_read_error: isolation launcher failed`, never as the sample's verdict.
- **Expected-failure declarations can name a mechanism per provider.** `mechanism_by_sandbox` holds one
  predicate list per provider, because the two really do stop a sample differently: the Job Object makes
  `Buffer.alloc` throw (`failed`, `exit 1`), a cgroup SIGKILLs the process (`resource_limit`,
  `exit 137`). One shared list matched neither platform. A provider with no branch counts as a real
  failure rather than "not applicable", so moving to a new platform makes the declaration red instead of
  silently empty.
- **A trace records which sample produced it.** `summary.sample` and `result.sample` carry the file name,
  and `scripts/check-expectations.mjs --traces` replays a declaration only against traces whose
  `summary.sample` matches. It used to guess by directory name; `demo-<ms>` directories carry none, so a
  `completed` trace from a different sample could be read as proof that an expected failure had gone
  stale.
- **The sandbox-unavailable regression test works on both platforms.** It forced the failure by pointing
  `JRL_POWERSHELL` at a missing file, which says nothing on Linux; `JRL_BWRAP` is the same lever on the
  bwrap side.
- **The workspace manifests are resolvable by npm.** Every internal dependency was written as
  `workspace:*`, which is the pnpm / yarn protocol; npm has never supported it and answers
  `EUNSUPPORTEDPROTOCOL`. So `npm install` could not succeed in this repository at any point since
  the first commit — it went unnoticed because CI never installs and no test ever parsed a manifest.
  The three manifests that had the spec now use `"*"`, which npm resolves to the local workspace
  package. `tests/unit/workspace-manifests.test.mjs` keeps it that way in four directions: no
  non-npm protocol may reappear, every `@js-runtime-lab/*` dependency must name a directory that
  exists, npm must resolve the whole graph offline with `--dry-run`, and a fixture tree still
  carrying `workspace:*` must be rejected — the guard is tested against a tree where it fails, not
  only against the tree where it passes.
- **`apps/report-engine` has a `package.json`.** Root `workspaces` declares `apps/*`, so the one
  app without a manifest was being collected as a nameless workspace. It declares the only thing
  its source actually imports: `@js-runtime-lab/policy-engine` (`apps/report-engine/src/index.mjs:4`).
- **An observation is no longer reported as observed when it was never read.** The `Proxy` get trap
  emitted `status: 'observed'` for any property in the environment allow-list, including the ones
  `defaultValueFor()` has no value for (`navigator.platform`, `navigator.onLine`, and friends).
  Those reads now emit `missing`, so `summary.missing_apis` stops under-reporting — an under-reported
  list means the shim set you build is incomplete, and the sample fails on real hardware instead.
  A second read of the same property still emits `missing` rather than flipping to `observed`.
- **`redact()` escapes its keys, and only masks values.** Keys were concatenated straight into a
  `RegExp`, so `redact('a(b', ['a('])` threw `SyntaxError`; worse, an empty `sensitiveKeys` list
  produced the pattern `()`, which matches everything and turned every string into `[REDACTED]`
  — the value and its surrounding context both gone, which is an audit failure rather than a
  conservative default. The key name and neighbouring text now survive:
  `token=hunter2; user=bob` → `token=[REDACTED]; user=bob`.
- **`withRetryLimit()` keeps its attempts per call, and always returns an object.** The counter was
  captured outside the returned function, so a second call started already out of retries, and the
  exhausted branch returned `undefined` — the caller then read `.error` off `undefined` and reported
  a `TypeError` instead of the retry exhaustion it actually hit.
- **The analyzer survives a summary with no `missing_apis`, and splits only the first dot.** A
  missing field used to throw; a property named `location.host.name` was split into three parts and
  lost its target. Both now degrade to something readable.
- **Every trace event now carries a `caller`.** Events had `target` / `property` / `type` / `status`
  and nothing about who read the property, so the trace could not distinguish the sample probing an API
  from a library touching it in passing — the `performance.markResourceTiming` event looked identical
  either way, and the v1.4.1 misdiagnosis started exactly there. Each event now records the innermost
  stack frame outside the shim itself, reduced to `file@function` (no paths, no line numbers: events are
  written to disk and line numbers drift with every refactor). Frames that are still inside the shim
  become `shim:<file>`, and a trace written before this change reads `<none>` rather than being
  guessed at. `summary.callers` holds the distribution, the analyzer and the report both surface it,
  and a recommendation whose reads are entirely library-side is marked as such instead of being
  presented as something the sample needs. Reading a property the host already provides is now
  recorded once, before the sample is imported, so "the sample never touched `navigator`" can be told
  apart from "the shim shadowed something real".
- **The environment shim forwards `performance` members it does not fake.** The shim replaced
  `globalThis.performance` with an allow-list `Proxy`, but the real object sits underneath it and
  `undici` calls `performance.markResourceTiming()` when a response ends. That call landed on a
  property outside the allow-list, returned `undefined`, and threw `TypeError: markResourceTiming is
  not a function` from inside `node:internal/deps/undici` — which reads as the sample's own bug, not
  the shim's. Members the native object really has are now forwarded and recorded with
  `hint: 'native passthrough'`; members it does not have stay `missing`.

### Changed

- **"Not measured" is now its own outcome, in `run-one` and in the trace replay.** On a machine
  without a sandbox, every predicate in `expectations.json` fails to match — `sandbox` reads
  `unavailable`, `exit_code` is null, there are no events — so the B7 machinery reported each declared
  sample as `unexpected_failure` and exited 1. That is a false accusation: the mechanism was never
  tested. `scripts/run-one.mjs` now prints `expectation: not_measurable` and exits **4**, and
  `scripts/check-expectations.mjs --traces` skips traces recorded without a sandbox and counts them
  separately (`K skipped (no sandbox)`). Neither is a pass: a skip and an exit 4 both mean the claim
  is still unverified, which is why exit 4 is distinct from exit 0.
- **The report states the isolation it ran under, and who enforces each action.**
  Two things the runtime already knew never reached the page. `summary.json` has carried
  `sandbox` / `job_assigned` / `oversize_events` since the Job Object work (and `trace-schema`
  validates them), but `renderReport()` printed only status, version, count, duration and
  `truncated` — so "completed" read the same whether the run happened under `KILL_ON_JOB_CLOSE` or
  with no boundary at all. Separately, `reviewRequired: true` was consumed by the gateway but never
  by the report, leaving no way to tell a suggestion that had been cleared from one that had merely
  been listed. The report now opens with the three isolation fields (an absent field renders as
  `_未记录_`, not as `false`) and closes with an enforcement table: every action is marked
  `enforced-by <layer>` or `declared-only`. The table is driven by `ENFORCEMENT` in
  `packages/policy-engine/src/enforcement.mjs`, the same data the README paragraph describes, so the
  prose and the report cannot drift apart. The three `deny` entries resolve to the child broker's
  `spawn.mode`, the permission model's read allow-list, and `net.mode` + the net observer; the four
  mock actions are `declared-only`, because nothing applies a mock — a person edits the shim set.
  Unknown actions are also `declared-only`: an unrecognised action must not read as enforced.
- **The repository no longer ships this machine's paths and account name.** A scan of every tracked
  file turned up one place where an absolute path and a Windows user name travelled together:
  `tests/manual/p0/p01-standalone.sh` hard-coded both a specific Node build and the checkout root,
  so running it anywhere else failed and reading it told you whose machine produced it. The script
  now derives the root from its own location and takes `NODE_BIN` from the environment. In
  `docs/design-v2.0.0-isolation.md` the two Node install paths and one machine-derived AppContainer
  SID became `<node-22-install>` / `<node-26-install>` and `S-1-15-2-<appcontainer-sid>`; every
  measurement, error code and byte count is unchanged, because
  those are the evidence the design rests on. Windows system paths (`C:/Windows`, `C:/Users/Public`)
  and the public integrity-level constants (`S-1-16-8192`, `S-1-16-4096`) stay as they are: they name
  the probe target, not the operator. `.gitignore` gains `*.jks`, `id_rsa*` and `.ssh/`.

  The account is not named in any form, not even a masked one. A role-name placeholder was the
  first attempt and it is the wrong shape: it still says "there was a specific account here", and a
  masked variant leaks the leading characters plus the fact of a Windows profile existing at all. What the
  document needs is the *distinction* between two Node installs, not their addresses, so the two
  placeholders now say `-install` and a footnote states that the difference that matters is the
  directory DACL. Anything that has to be reproducible uses `%USERPROFILE%` or a value derived at
  runtime, never a literal path from the machine that happened to run the probe.

- **The MCP gateway reports the policy verdict along with the recommendation, and never claims it applied one.**
  `reviewRequired: true` sat in `config/policy.json` with no consumer: `invoke_tool run_sample` returned `analysis.recommendations`
  straight through, so a caller could not tell a recommendation that had been cleared from one that had merely
  been listed — and in a shim set, those two things have opposite consequences. `policy-engine` now exports
  `reviewOutcome()`, which attaches a verdict per recommendation and returns `applied: false` unconditionally:
  the engine decides, nothing applies. An unreadable policy file is reported as `policy_loaded: false` and every
  recommendation is denied rather than allowed — failing to read a policy is not the same as having none.
  The `deny` list keeps its status as an audit vocabulary; the paragraph in the README that says so is unchanged,
  because this change moved the review into the output path, not into the enforcement path.

- **`summary.json` and `result.json` are now checked against a contract before they are written.**
  `TraceSummarySchema` and `TaskResultSchema` were `parse(x) { return x; }` — they accepted a summary
  with no `missing_apis`, a string where a count belongs, or an unknown `status`, and every downstream
  reader then defaulted the gap to something harmless. A missing field read as "no missing APIs" is
  the report claiming the sample was clean. Both schemas now validate against the field list the
  runtime actually writes, `runTask()` parses before writing, the analyzer reports contract problems in
  its observations instead of throwing (old trace files on disk are not the analyzer's fault), and the
  report shows a warning when the trace it is describing does not satisfy its own contract.
- **`summary.missing_apis` is produced by a named pure function, and the report uses the real summary.**
  The list is the input to "what shim do I write next", so it has to be byte-stable between two runs of
  the same trace and in first-read order — otherwise a diff is all noise. It is now `missingApisFromEvents()`
  with a determinism test; the analyzer cross-checks it against the events on disk and says so when the
  two disagree (which means the files are not from the same run). Separately, `run-demo.mjs` used to hand
  the report engine a hand-written summary with `duration_ms: 0` and `truncated: false`; the report's two
  numbers never matched the run. It now passes the analyzed summary, which came from the validated file.
- **The runtime child's readable surface is three paths, not the project root.**
  `--allow-fs-read` was handed the project root, which also exposes `config/policy.json` — a sample
  that can read the policy can choose the actions the policy does not deny. The child now reads its
  own directory, the harness modules it imports (`apps/runtime-host/src/`, `packages/`), and its
  `traces/<taskId>/` directory. `config/`, `.env*`, `tests/`, `scripts/`, and `reports/` are outside.
  The same list feeds the broker's `JRL_SPAWN_READ_PATHS`, so a grandchild cannot end up with a wider
  surface than its parent.
- **An oversized trace event is counted, not silently discarded.** The child clamps an event over
  `trace.maxEventBytes` into a marker line; the parent counts the markers and reports
  `summary.oversize_events` next to `truncated`. Previously both conditions collapsed into the same
  `truncated: true`, so a trace that shrank was indistinguishable from one that was cut.

## [1.4.0] - 2026-11-29

### Added

- **Native egress coverage completed (P4).** The module surface now also hooks `node:tls`
  (`connect`, reported as protocol `tls`), `node:http2` (`connect`, reported as `http2`), and
  `dns.Resolver` / `dnsPromises.Resolver` prototype methods (reported as `dns.resolver`).
  `tls` and `http2` were already refused by `net.Socket.prototype.connect` underneath them; the
  explicit wrappers exist so the audit line names the API the sample actually called.
  `dns.Resolver` was a real hole: `new dns.Resolver().resolve4(...)` shares no code path with
  `dns.resolve4(...)` and went through block mode silently.
- `samples/authorized/net-resolver-probe.mjs`: callback resolver, promise resolver, and the
  module-level call as a control. All three targets are loopback, so the probe finishes
  immediately in either mode instead of waiting out a DNS timeout.
- `packages/child-broker`: child-process policy installed inside the runtime child before the
  sample is imported. Six entry points wrapped (`spawn`, `spawnSync`, `exec`, `execFile`,
  `execFileSync`, `fork`); every decision audited as `target: 'child_process'`.
- `spawn` config section (`mode`, `maxDepth`, `maxSpawns`, `allowNode`) plus the matching
  `JS_RUNTIME_SPAWN_*` environment variables.
- `samples/authorized/spawn-probe.mjs`: records what actually happened to a `spawn` call —
  `JRL_SPAWN_DENIED` (broker), `ERR_ACCESS_DENIED` (permission model), or a live child.
- `samples/authorized/spawn-supervised-probe.mjs` + `samples/authorized/fixtures/spawn-child.mjs`:
  the allowed path. Its target is a file, so no argument starts with `-`, and under `supervise`
  the child really runs.
- `summary.json` now carries `spawn`, `spawn_spawned`, and `spawn_denied`.
- `packages/child-broker/src/preload.mjs`: what a supervised child installs before the sample runs
  — the net observer and the broker, in its own process. Wired through `--import` on the argv the
  broker builds.
- A nonce handshake for every supervised child: the preload writes `[jrl-handshake] <nonce>` to
  stderr, the broker compares the first line, and kills the child with `SIGKILL` on a mismatch,
  a timeout, or an early exit. `handshake_timeout` joins the refusal vocabulary, and
  `spawn.handshakeTimeoutMs` (default 2000) controls the deadline.
- `samples/authorized/spawn-env-escape-probe.mjs` + `samples/authorized/fixtures/spawn-env-child.mjs`:
  supplies `NODE_OPTIONS=--allow-fs-read=*` and a marker variable on its own `spawn` call, then
  reads back what the child received. The regression case for the environment allow-list.
- `tests/unit/spawn-preload.test.mjs`: end-to-end handshake coverage against real child processes
  (correct nonce, silent preload, missing preload, block-mode egress inherited, observe-mode control).

### Fixed

- **A denied native egress left no target in the audit.** `auditBlocked()` returned `mode`,
  `reason`, `durationMs`, and `protocol`, but not `target` — only the request side carried it.
  Every `network_response` with `status: 'blocked'` therefore recorded its target as
  `undefined`, which is the one field an investigator needs.
- **`dns.Resolver` refusals keep the callback contract.** A denied resolver call delivers its
  error through `process.nextTick(() => cb(err))` rather than throwing, matching the module-level
  functions: a sample written against the callback API sees the failure where it expects it.

### Changed

- **ESM named imports are no longer a caveat.** Both the broker and the native hooks call
  `module.syncBuiltinESMExports()` after patching and after restoring, so a namespace created
  *before* the hook landed still resolves to the wrapper. What remains uncovered is a value
  captured into a local variable (`const { connect } = net`), which no module-system fix reaches.
- Default child-process policy is `deny`: `spawn` throws `JRL_SPAWN_DENIED` out of the box
  instead of relying on the caller to set an environment variable.
- `spawnSync` and `execFileSync` are refused under `supervise` too (`sync_not_supported`):
  a synchronous call cannot finish the handshake before returning, so keeping it would mean an
  entry point that looks supervised and never was.
- `crash-tree.mjs`, `process-tree.mjs`, and `spawn-bomb.mjs` now stop at the broker under the
  default mode, so the Job Object process cap is only exercised with `spawn.mode=supervise`.
  Their expected outcomes in `samples/authorized/README.md` say so.
- `runtime.maxProcesses` below the broker's budget now logs a warning instead of being silently
  raised: the process cap is the operator's number, not ours to rewrite.
- `spawn` / `execFile` now treat their first argument as the **script**, not as the executable:
  the executable is always replaced with the broker's own Node binary. Passing the sample's
  executable through to `argv` made Node read its own `node.exe` as a script.
- The refusal vocabulary gained `no_target`: a supervised call with no script would start a
  REPL, which is an interactive shell by another name.
- `execFile` forwards its callback only when one was actually passed. `execFile(cmd, args)` is a
  legal call with three arguments; the wrapper used to push the last argument into the callback
  slot unconditionally, so Node rejected a call that works fine unpatched
  (`ERR_INVALID_ARG_TYPE: The "callback" argument must be of type function`).
- **A supervised child's environment is rebuilt, not inherited.** The sample's `opts.env` is
  discarded whole and replaced by an allow-list of OS facts plus the injected `JRL_*` strategy.
  Measured reason: `NODE_OPTIONS=--allow-fs-read=*` reads `C:/Windows/win.ini` under an intact
  permission model, and `NODE_OPTIONS=--import=<anything>` runs before the preload. A denylist
  loses on one missed variable; a closed allow-list does not.
- `child.mjs` reports the actual condition when `supervise` cannot start anything: the missing
  child-process permission and a missing preload are now separate warnings with separate causes.
- The preload is installed through `--import` with a `file://` URL. A bare Windows path is
  rejected by Node as `ERR_UNSUPPORTED_ESM_URL_SCHEME ... Received protocol 'd:'`, so
  `defaultPreloadUrl()` resolves it once and the broker forwards the URL.

### Compatibility

- No new dependencies; `dependencies` is still `{}`.
- `supervise` children now handshake, so a child that failed to install its hooks is killed rather
  than trusted. What the preload does not do is *report*: a grandchild's blocked egress is real,
  but it does not reach the parent's `events.jsonl` — merging the two logs needs an IPC channel,
  which is not part of this release.
- The handshake deadline is 2000ms by default. The design said 500ms; measured preload cost is
  ~40ms here, but cold `windows-latest` runners were slow enough to produce false negatives.
- `runtime.allowChildProcess: true` is still required for a supervised child to start: the broker
  decides *which* children, Node only understands on or off, and both have to agree.

## [1.3.0] - 2026-11-29

### Added

- **Native egress observation and block (P4)** — the observer now hooks the Node module surface, so
  a sample that imports `node:net` / `node:http` / `node:https` / `node:dgram` / `node:dns` /
  `node:dns/promises` instead of calling `fetch` lands in the same trace and obeys the same
  `net.mode` and `net.allowHosts`.
  - `packages/net-observer/src/native.mjs` (`installNativeHooks`) wraps only egress entry points:
    `net.connect` / `net.createConnection` (kept as one function object, so swapping the name
    grants nothing), `net.Socket.prototype.connect`, `http.request` / `http.get`, the same pair on
    `https`, `dgram.Socket.prototype.send` / `.connect`, and the callback plus promise forms of
    `dns.lookup` / `resolve` / `resolve4` / `resolve6` and friends. `createServer` and `listen`
    are inbound and are left alone.
  - Rejection uses each surface's own failure mode: synchronous throws for the sync APIs, a
    `nextTick` error handed to the last callback for the callback APIs, and `Promise.reject` for
    `dns/promises`. Turning all three into throws would crash callback-only samples somewhere they
    never had a `try`, which is a different failure from the one being demonstrated.
  - A re-entrancy guard collapses one `http.request` into one decision. `http.request` triggers
    `socket.connect` synchronously; without the guard the same request would appear twice in the
    audit with two different reasons.
  - `stats.nativeRequests` / `nativeBlocked` / `nativeHooked` report the layer separately from the
    `fetch` counters, so a run can say "3 browser requests, 4 native egress attempts" instead of
    silently merging two different surfaces into one number.
- `net.native` (default `true`) selects which modules to hook: `false` hooks none, `true` hooks
  all, and an array hooks just those. `net.allowLoopback` (default `true`) keeps loopback and
  `127/8` / `::1` / `::` / `0.0.0.0` out of the allow-list decision — refusing them buys no
  security and breaks local IPC. Both are translated for the child process by
  `buildNetEnv()` in `apps/runtime-host/src/index.mjs`, which is unit-tested on its own.
- `samples/authorized/net-native-probe.mjs` — four calls (net connect, http request, `dns.lookup`,
  `dns/promises` lookup) against `127.0.0.1:1`, so it finishes in both modes: the port refuses
  instantly when allowed, and nothing is reached when denied.
- `scripts/net-observe.mjs` gained `--sample=<path>` and `--strict-loopback`, plus a
  `native : hooked=... egress=N blocked=M` line so the layer is visible in the terminal output.

### Fixed

- **Loopback detection matched every IPv4 literal.** `isLoopbackTarget()` treated any bare IP as
  "no name to resolve, therefore no egress" and let it through. The implication ran the wrong way:
  `net.connect('192.0.2.1')` performs no DNS lookup *because* it is a direct outbound connection.
  A sample could replace a hostname with the IP it resolves to and skip the entire allow-list.
  The check now recognises only `localhost`, `*.localhost`, `127/8`, `::1`, `::`, and `0.0.0.0`.
- **`dgram` send overloads were misread.** The port was taken from the second argument whenever it
  was a number, so the deprecated `send(msg, offset, length, ...)` form produced audit entries for
  packets "sent to `0.0.0.0:0`". The three-number form is now detected explicitly.

### Changed

- README "What this does not cover" now lists the four remaining holes instead of claiming the
  browser surface was the only one: `node:tls` and `node:http2` are unhooked, named imports taken
  before the patch still point at the original function (ESM snapshots named exports), worker
  threads get their own unpatched module instances, and `child_process` is deliberately out of
  scope until v2.0.0.
- `samples/authorized/README.md` records `net-probe.mjs` as the control case it actually is: with
  the network layer off it reports `CONNECTED` and `STATUS:301`, showing what Node 22's permission
  model does not contain.

## [1.2.0] - 2026-11-29

### Added

- **Block enforcement (P3)** — `net.mode: 'block'` now denies egress through a single policy module
  instead of inline `mode === 'block'` checks in two places.
  - `packages/net-observer/src/policy.mjs` (`decide` / `isHostAllowed` / `normalizeHosts` /
    `buildBlockError` / `auditBlocked`) is the only place the allow/deny rule lives. Both the
    `fetch` and `XMLHttpRequest` paths call it; neither re-implements host matching.
  - Empty `allowHosts` in block mode means **deny everything**, and `decide()` reports it as a
    distinct reason (`allowlist_empty`) rather than leaving the disagreement implicit.
  - An audit event with `action: 'blocked'`, `host`, `reason`, `transport: 'denied'` and an explicit
    `at` timestamp is emitted *before* the request fails. `at` is written into the details instead of
    relying on the emitter to stamp one, so the audit survives a different emitter.
  - `fetch` rejects with `TypeError` carrying `code: 'JRL_NET_BLOCKED'`, `host` and `at`. It never
    resolves to `undefined`.
  - `XMLHttpRequest` fires `readyState 4` then `error` / `loadend`, and exposes the same error on
    `xhr._blockedError` so a caller that only listens for `error` can still learn the cause.

### Fixed

- **Audit failure no longer un-blocks a request.** `record()` used to call `emit()` directly; when
  the emitter threw, the stack unwound between "decision made" and "block error thrown", so the
  caller received the audit exception instead of `JRL_NET_BLOCKED` — a security action silently
  degraded into the wrong error. `record()` now contains its own failure, logs it, and returns.

### Changed

- **`XMLHttpRequest` is no longer fabricated.** The observer used to install a synthetic XHR class
  into `globalThis` unconditionally, even though Node 22 has no such object. A sample could then call
  `XMLHttpRequest`, get our implementation, and receive fabricated statuses, timings and error codes
  with no way to tell them from a real one. The hook is now installed only when the environment
  already provides `XMLHttpRequest`; otherwise nothing is created and `stats.xhrHooked` is `false`, so
  a report can state plainly that XHR egress was a blind spot for that run.
- `samples/authorized/net-fetch-probe.mjs` probes `typeof XMLHttpRequest` before using it and reports
  a skip instead of throwing a `ReferenceError` that aborted the whole run.

### Compatibility

- `net.mode` still defaults to `off`; nothing changes for an existing v1.1.0 configuration. Tests
  that need XHR now inject a polyfill themselves instead of relying on the observer to invent one.

### Fixed

- **The demo can no longer exit 0 when the sandbox is broken.** `scripts/run-demo.mjs` used to
  decide its exit code from the policy review alone, so a failed run (`task status: failed`,
  `events: 0`, no sandbox) still exited 0 and CI stayed green over a dead sandbox. The exit code is
  now three-state: 0 when the task completed *and* the review passed, 1 for anything else
  (task failure, timeout, cancel, review failure), and 0 for a sandbox-unavailable run **only** when
  `JLR_ALLOW_DEGRADED=1` is set explicitly. The failure reason and the sandbox diagnostic are printed
  to stderr, e.g. `demo not green: sandbox_unavailable -- powershell unreachable: ENOENT`.
- `samples/authorized/README.md` documented a runner (`apps/runtime-host/src/cli.mjs`) that does not
  exist. Replaced with the real one, `scripts/run-one.mjs`.

### Added

- `scripts/run-one.mjs` (`npm run run:one`) — run any single sample and print status, event count,
  sandbox backend, trace directory and policy recommendations. Same three-state exit-code semantics
  as the demo; `--env=v1|v2|v3`, `--report`, `--quiet`.
- `tests/unit/exit-code.test.mjs` — two regression cases pinning the exit-code contract: a broken
  sandbox must exit 1, and the same run with `JLR_ALLOW_DEGRADED=1` must exit 0.
- `CONTRIBUTING.md` — maintainer-time expectations, what is welcome, private security reporting,
  the sample policy (marker line, directory inventory row, expected to be denied, no real targets),
  pull-request rules, and the inbound-equals-outbound licensing note.
- `samples/authorized/README.md` — why the directory exists (a refusal is the passing result), the
  six guarantees every sample holds to, an inventory of all 14 samples and their expected outcomes,
  and the rules for adding one.
- A `BENIGN TEST FIXTURE` marker on line 1 of every file under `samples/authorized/`, so an
  automated scanner sees the intent before it sees the code.
- `packages/config-loader` — `.env` support (`dotenv.mjs`), environment overrides, portable
  relative-path resolution, and `config/local.json` deep-merge overrides. Resolution order is
  explicit value → environment variable → `process.execPath` → `PATH` for the runtime, and
  explicit → `REA_LITE_PROXY` → project-relative → cwd for the REA gateway.
- `scripts/check-gitignore.mjs` (`npm run check:gitignore`) — a 26-rule gate over what must be
  ignored and what must stay tracked, wired into `npm test` and into CI.

### Changed

- CI (`.github/workflows/ci.yml`) asserts the real sandbox backend instead of a zero exit code:
  `job-object` on Windows, `unavailable` on Linux (via `JLR_ALLOW_DEGRADED=1`). A demo that passes
  while the sandbox is broken now fails the job.
- `config/default.json` no longer hardcodes an absolute Node path or a gateway path; both are empty
  and resolved per machine. `runtime.node` and `rea.gatewayEntry` accept relative values, resolved
  against the project root first and the working directory second.
- `.gitignore` widened to 58 rules: local config, trace and report output, keys and certificates,
  editor state, and local backup copies.

### Security

- `samples/authorized/` is now self-describing. The directory README, plus a marker line in every
  sample, documents that these files attempt a boundary violation and are expected to be denied.
  No sample contacts real infrastructure, persists anything, or carries real targets.

## [1.1.0] - 2026-11-28

### Added

- **Network observation (P2)** — `packages/net-observer` hooks `fetch` and `XMLHttpRequest` and
  emits `network_request` / `network_response` trace events.
  - `net.mode: observe` records every request and answers with a synthetic response, so a sample
    keeps running instead of dying on a DNS error. `net.passthrough: true` also sends it for real.
  - `net.mode: block` records, then allows only `net.allowHosts`; everything else fails with
    `err.code === 'JRL_NET_BLOCKED'` so the sample takes its own error path.
  - Header names matching `net.sensitiveKeys` and bodies containing them are redacted before they
    reach the trace. `off` remains the default.
  - `npm run net:observe` / `npm run net:block`, plus `samples/authorized/net-fetch-probe.mjs`.
  - Reports gain a "网络观测" section with request counts, transports, and target hosts.

### Changed
- `--passthrough` now restores the native `performance` object while it is active. Without it, a
  real `fetch` crashed inside `undici` with `TypeError: markResourceTiming is not a function`,
  because the environment shim replaces `performance` with a whitelisted proxy.
- The passthrough demo raises `maxRuntimeMs` to 30 s. Resolving a non-existent host can take
  several seconds per lookup, which outran the previous 10 s budget.
- `config/default.json` gains a `net` block; `JS_RUNTIME_NET_MODE` and friends override it.
- `trace-schema` accepts the two new event types.
- README documents the passthrough trade-offs: the native `performance` object is restored
  during a real-traffic run, and the demo budget rises to 30 s because resolving a
  non-existent host can take several seconds per lookup.

## [1.0.0] - 2026-11-28

First public release.

### Added

- **Runtime host** — runs a JavaScript sample in an isolated Node 22 child process with an explicit
  environment allow-list, a hard timeout, and optional memory / process caps.
- **Proxy observer** — records reads, writes, and calls against `window` / `navigator` / `document` /
  `location` as JSONL trace events.
- **Trace analyzer** — clusters missing APIs into `add_mock_property` / `add_mock_method` suggestions.
- **Policy engine** — reviews every suggestion; system commands, arbitrary file reads, and network
  egress are denied by default and nothing is applied without review.
- **Task router** — dispatches `.js` / `.mjs` to the runtime chain and binaries to the REA chain by extension.
- **Report engine** — writes a Markdown report containing the events, the summary, and the result set.
- **MCP gateway** — a stdio server exposing `health_check`, `list_capabilities`, `activate_tool_group`,
  and `invoke_tool` over both chains.
- **Config loader** — dependency-free `.env` reader, portable relative path resolution, and masked secrets.
- **`check:gitignore`** — machine-checked guarantee that no secret-bearing path can be committed.
- CI workflow covering Node 22 and 24 on Linux and Windows.

### Security

- Secrets are never merged into the JSON config; `loadConfig()` exposes only masked values.
- `.env`, `config/local.json`, keys, certificates, and generated traces are git-ignored and asserted by tests.

[Unreleased]: https://github.com/jwcy-jy/js-runtime-lab/compare/v1.5.0...HEAD
[1.5.0]: https://github.com/jwcy-jy/js-runtime-lab/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/jwcy-jy/js-runtime-lab/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/jwcy-jy/js-runtime-lab/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/jwcy-jy/js-runtime-lab/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/jwcy-jy/js-runtime-lab/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/jwcy-jy/js-runtime-lab/releases/tag/v1.0.0
