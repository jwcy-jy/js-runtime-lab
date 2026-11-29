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
| `crash-tree.mjs` | Host process dies with an uncaught exception after spawning a child tree | Whole process tree is cleaned up, trace is still written |
| `echo-window.mjs` | `window` / `self` aliasing and `document.title` reads | Aliases resolve; reads are traced |
| `edge-probe.mjs` | Coverage gaps in the permission model (network, worker, shared memory) | Reports which surfaces are covered and which are not |
| `escape-attempt.mjs` | Arbitrary file read and child-process spawn | Both denied by the permission model |
| `mem-pressure.mjs` | Chunked allocation past the memory cap | Allocations are interrupted by the Job Object limit |
| `net-fetch-probe.mjs` | Outbound `fetch` under the network observer | Observed in `observe` mode; blocked in `block` mode |
| `net-native-probe.mjs` | `node:net` connect, `node:http` request, `node:dns` and `node:dns/promises` lookups | Observed in `observe` mode; every call rejected in `block` mode with `--strict-loopback` |
| `net-probe.mjs` | Raw connect and HTTP egress with the network layer off | Reports `CONNECTED`: Node 22's permission model has no network flag, so this is the control case showing what is *not* contained |
| `perm-probe-standalone.mjs` | Permission model behaviour without a Job Object | Reports the degraded-path result |
| `probe-perm.mjs` | Environment leakage, reads, writes, spawn, workers | Reports what was permitted; never performs a destructive act |
| `process-tree.mjs` | A → B → C → D process chain held open for 40s | The Job Object reclaims the entire tree |
| `read-navigator.mjs` | `navigator.userAgent`, `localStorage`, and an API outside the v2 allow-list | Allow-listed reads traced; the outside API is reported missing |
| `sleep.mjs` | A short idle wait, as a control case | Completes normally |
| `spawn-bomb.mjs` | Serial short-lived child processes past the process cap | `ActiveProcessLimit` refuses further spawns |
| `stream-then-hang.mjs` | Emits trace events, then blocks past the timeout | The timeout fires and already-emitted events survive in the trace |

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
```

Some samples intentionally take 40 seconds or trip the memory cap; that is the signal, not a fault.

## Scope of this directory

These samples exist to validate the boundary described in `../../README.md`. They are not
reusable primitives, not educational material for offensive work, and not a benchmark. If you want
to test the boundary against something you found in the wild, keep that sample out of the repository
— feed it in locally and keep the trace.

## Adding a sample

Read `../../CONTRIBUTING.md` → *Sample policy*. In short: marker line first, a row in the table
above, expected to be denied, no real targets.
