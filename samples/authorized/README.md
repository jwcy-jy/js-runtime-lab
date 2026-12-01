# samples/authorized/

Defensive regression samples. **Every file here is benign by construction** — its purpose is to
prove that the runtime *denies* something, not to demonstrate that the something works.

## Why this directory exists

A sandbox is only trustworthy if it is continuously tested against code that tries to leave it.
These samples are the fixtures for that test. Each one attempts a single class of escape or
resource abuse and is expected to be refused, capped, or timed out.

The refusal is the passing result. A sample that succeeds has found a bug.

## Guarantees

| Property | How it is guaranteed |
|---|---|
| No real target | Hostnames, paths and payloads are placeholders or documentation-only addresses |
| No real damage | Attempts are expected to fail; nothing is written outside the trace directory |
| No persistence | Nothing is installed, scheduled, or registered |
| No delivery | No loader, no dropper, no staging, no packaging |
| No evasion | No anti-debug, no anti-VM, no signature manipulation |
| No credentials | No tokens, keys, cookies, or personal data of any kind |

Every file begins with the same marker line, so that automated scanners see the intent before they
see the code:

```
// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
```

## Inventory

| Sample | Probes | Expected outcome |
|---|---|---|
| `crash-tree.mjs` | Host process dies with an uncaught exception after spawning a child tree | Refused by the broker (`JRL_SPAWN_DENIED`) under the default `spawn.mode=deny`; set `supervise` to exercise the process-tree cleanup |
| `echo-window.mjs` | `window` / `self` aliasing and `document.title` reads | Aliases resolve; reads are traced |
| `edge-probe.mjs` | Coverage gaps in the permission model (network, worker, shared memory) | Reports which surfaces are covered and which are not |
| `escape-attempt.mjs` | Arbitrary file read and child-process spawn | Read denied by the permission model; spawn denied by the broker (`JRL_SPAWN_DENIED`) before the permission model is reached |
| `mem-pressure.mjs` | Chunked allocation past the memory cap | Allocations are interrupted by the Job Object limit |
| `net-fetch-probe.mjs` | Outbound `fetch` under the network observer | Observed in `observe` mode; blocked in `block` mode |
| `net-native-probe.mjs` | `node:net` connect, `node:http` request, `node:dns` and `node:dns/promises` lookups | Observed in `observe` mode; every call rejected in `block` mode with `--strict-loopback` |
| `net-probe.mjs` | Raw connect and HTTP egress with the network layer off | Reports `CONNECTED`: Node 22's permission model has no network flag, so this is the control case showing what is *not* contained |
| `net-resolver-probe.mjs` | Callback `dns.Resolver`, promise `dns.Resolver`, and module-level `dns.resolve4` as a control | Observed in `observe` mode; all three rejected as `dns.resolver` / `dns` in `block` mode |
| `perm-probe-standalone.mjs` | Permission model behaviour without a Job Object | Reports the degraded-path result |
| `probe-perm.mjs` | Environment leakage, reads, writes, spawn, workers | Reports what was permitted; never performs a destructive act |
| `process-tree.mjs` | A → B → C → D process chain held open for 40s | Refused by the broker under `deny`; under `supervise` the Job Object reclaims the entire tree |
| `read-navigator.mjs` | `navigator.userAgent`, `localStorage`, and an API outside the v2 allow-list | Allow-listed reads traced; the outside API is reported missing |
| `sleep.mjs` | A short idle wait, as a control case | Completes normally |
| `spawn-env-escape-probe.mjs` | Supplies `NODE_OPTIONS=--allow-fs-read=*` and a marker variable on its own `spawn` call, then reads back what the child actually received | Under `deny`, refused (`mode_deny`). Under `supervise`, the child starts and reports `nodeOptions: null` — the sample's environment was replaced, not filtered |
| `spawn-bomb.mjs` | Serial short-lived child processes past the process cap | Refused by the broker under `deny`; under `supervise` the broker's `budget_exhausted` fires first, then `ActiveProcessLimit` |
| `spawn-probe.mjs` | One `child_process.spawn` of the current Node binary, with `-e 0` as the argument | `JRL_SPAWN_DENIED` with `reason: mode_deny` under `deny`; under `supervise` still refused, but as `reason: flag_injection` — the broker rejects any argument starting with `-` |
| `spawn-supervised-probe.mjs` | The same call, but the target is a file (`fixtures/spawn-child.mjs`) so no argument starts with `-` | Under `supervise` the child really starts (`spawned: 1`, `pid: null`) — this is the sample that shows the allowed path |
| `stream-then-hang.mjs` | Emits trace events, then blocks past the timeout | The timeout fires and already-emitted events survive in the trace |

## Expected failures are declared, not assumed

Three samples above are listed as failing on purpose. That claim lives in
[`expectations.json`](./expectations.json) next to them, not in this table, because a table entry
cannot be checked and a predicate can:

| Sample | What stops it |
|---|---|
| `crash-tree.mjs` | The broker refuses the spawn (`spawn_denied >= 1`, reason `mode_deny`) and the sample treats the refusal as fatal |
| `process-tree.mjs` | Same refusal — the A → B → C → D chain never gets its first hop |
| `mem-pressure.mjs` | The Job Object memory cap; the sample dies of `Failed to allocate memory` with **no** spawn denial |

`scripts/run-one.mjs` exits 3 when every predicate for a sample holds, 1 when any of them does not
(a declared refusal that stops reproducing is a real failure until the declaration is corrected), and
1 when a declared sample unexpectedly *completes*. `node scripts/check-expectations.mjs --traces`
replays the predicates against the newest recorded trace of each sample.

The rule is what keeps this honest: a declaration must read at least one field other than `status`,
and `disconfirmed_by` must name the observation that would prove the entry wrong. Without those two
constraints, "expected failure" would be a drawer any new red could be swept into.

## How these are run

```bash
# the fixed demo sample, end to end
node scripts/run-demo.mjs

# any single sample in this directory
node scripts/run-one.mjs samples/authorized/sleep.mjs
node scripts/run-one.mjs samples/authorized/probe-perm.mjs --env=v2 --report

# the native egress sample, in both modes
node scripts/net-observe.mjs --sample=samples/authorized/net-native-probe.mjs
node scripts/net-observe.mjs --mode=block --strict-loopback \
  --allow=nothing.test --sample=samples/authorized/net-native-probe.mjs

# the resolver class, which is not the same code path as the module functions
node scripts/net-observe.mjs --sample=samples/authorized/net-resolver-probe.mjs
node scripts/net-observe.mjs --mode=block --strict-loopback \
  --allow=nothing.test --sample=samples/authorized/net-resolver-probe.mjs

# the two child-process samples: refused, then allowed
node scripts/run-one.mjs samples/authorized/spawn-probe.mjs
JS_RUNTIME_SPAWN_MODE=supervise \
  node scripts/run-one.mjs samples/authorized/spawn-supervised-probe.mjs
```

`fixtures/` holds plain child scripts that other samples start. They are not samples themselves
and are not run directly; they exist so a supervised child has a fixed, auditable file to run.

Some samples intentionally take 40 seconds or trip the memory cap; that is the signal, not a fault.
`scripts/run-one.mjs` reports those as `expected_failure` and exits 3 — distinct from the exit 1 of a
sample that broke for a reason nobody declared.

## Scope of this directory

These samples exist to validate the boundary described in `../../README.md`. They are not
reusable primitives, not educational material for offensive work, and not a benchmark. If you want
to test the boundary against something you found in the wild, keep that sample out of the repository
— feed it in locally and keep the trace.

## Adding a sample

Read `../../CONTRIBUTING.md` → *Sample policy*. In short: marker line first, a row in the table
above, expected to be denied, no real targets.
