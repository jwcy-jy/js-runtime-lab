# Running on Linux

Windows runs every sample inside a Job Object. That mechanism has no Linux equivalent, so the Linux
provider is [bubblewrap](https://github.com/containers/bubblewrap), with cgroup v2 for the caps.
This page records what was measured, what each face of the isolation actually is, and what the report
will say when a face is missing.

## What you need

```bash
sudo apt install bubblewrap        # Debian / Ubuntu / Kali
systemd-run --user --scope -q -p MemoryMax=64M true   # should exit 0
```

`systemd-run --user` needs a live user manager. On a headless box where `loginctl enable-linger` was
never set, `systemd --user` may be absent; the sandbox still works, but the memory cap reads
`unsupported` instead of pretending it applied.

## Check it

```bash
node -e "import('./apps/runtime-host/src/sandbox/runner.mjs').then(m => m.probeSandbox()).then(console.log)"
```

Three shapes come back, and the difference matters:

| Output | Meaning |
| --- | --- |
| `{ supported: true, available: true, provider: 'bwrap', ... }` | Namespaces really work; samples run contained |
| `{ supported: true, available: false, provider: 'none', reason: ... }` | The platform has a provider, this machine could not start it; `run-one` exits 4 for declared samples, `run-demo` fails unless `JLR_ALLOW_DEGRADED=1` |
| `{ supported: false, available: false, reason: 'platform darwin not supported (see docs/platforms.md)' }` | There is no provider for this platform at all — a different answer from "bwrap is missing" |
| `{ available: null }` (MCP `health_check` without `probe: true`) | Not checked. That is not the same as checked-and-failed |

`available` is a boolean on purpose. Returning an object and letting callers test it for truthiness is how
the ubuntu jobs stayed red for two CI runs: `{ available: false }` is truthy.

## The four faces, and who really provides each

| Face | Mechanism | Field it writes | Not provided when |
| --- | --- | --- | --- |
| Writes | `--ro-bind / /` plus one writable `--bind <traceDir>` | `isolation.write = 'ro-bind'` | never, once bwrap runs |
| Process tree | `--unshare-pid --die-with-parent --new-session` | `isolation.pid = 'namespace'` | never, once bwrap runs |
| Network | `--unshare-net` while `net.mode` is `off` | `isolation.net = 'namespace'` / `'hooks-only'` | `net.mode` is on: only observer hooks remain |
| Memory / pids | `systemd-run --user --scope -p MemoryMax=..M -p MemorySwapMax=0 [-p TasksMax=N]` | `isolation.memory = 'systemd-scope'` / `'unsupported'` | the user scope is unavailable |

`hooks-only` and `unsupported` are the two words that keep a report honest. A sample that reached the
network under `hooks-only` was recorded, not blocked. A run whose memory cap was `unsupported` says
nothing about what the sample would do under a cap.

## Order matters in the argv

`--ro-bind / /` must come before `--bind <traceDir>`. Reversed, the read-only root shadows the writable
mount and the sample cannot write `summary.json` — the failure then shows up as an EROFS inside the
sample's own log, which reads like a bug in the sample.

The cgroup has to wrap bwrap, not the other way round: a cap applied to a process that then execs out of
it is not a cap. `systemd-run --user --scope ... -- bwrap ... node ...` is the shape that holds.

## Why `prlimit --as` is not used

V8 reserves a large address-space range at startup. Measured at 150 MB / 250 MB / 400 MB, node died
during boot with the stack still inside `_start` — a cap that kills the process before the sample runs is
not a memory limit, it is a startup failure. cgroup v2 measures what was actually touched, so it is the
only mechanism here that produces a real allocation failure the sample can see (`exit 137`, and the
runtime host records `status: resource_limit`).

## Process-tree reclamation, measured

```bash
bwrap --ro-bind / / --dev /dev --proc /proc --unshare-pid --die-with-parent sh -c 'sleep 300 & sleep 300'
kill -9 <parent>
pgrep -c -f 'sleep 300'   # 0 within ~2s
```

Without `--unshare-pid` the orphans survive, which is exactly the D-02 finding the Windows Job Object
closed on the other platform.

## What the report shows

A Linux run renders `- 沙箱：bwrap` and one isolation line:

```
- 沙箱：bwrap
- 隔离：写=ro-bind｜进程树=namespace｜网络=namespace｜内存=systemd-scope
```

`job_assigned` is `false` on Linux because there is no Job Object; the report omits that line rather than
rendering it as `⚠ 未挂上`, which would describe a normal bwrap run as an isolation failure.

## Two failure modes that look identical from the outside

Both were measured on a real box, and both used to be filed as "the sample failed":

**The launcher's environment is not the sample's environment.** `buildChildEnv` hands the sample a
curated whitelist, which is correct — but `systemd-run` is our process, not the sample's. Without
`XDG_RUNTIME_DIR` / `DBUS_SESSION_BUS_ADDRESS` it exits 1 with "Failed to connect to user scope bus via
local transport". The run then reads `failed, exit_code 1, total_events 0` while the probe (which ran with
the real environment) says `memoryScope: true`. `runInBwrap` now builds the launcher environment
separately and files that stderr as `sandbox_read_error: isolation launcher failed: ...` instead of
letting it masquerade as the sample dying.

**A trace has to say which sample it is.** `summary.sample` is recorded now. Before it, replaying
declarations against existing traces had to guess by directory name, and `demo-<ms>` directories do not
carry one — so a `completed` trace belonging to a different sample could be read as proof that an
expected failure had gone stale.

## Pointing the probe at nothing

`JRL_BWRAP` overrides the bwrap executable, the same way `JRL_POWERSHELL` does on Windows. Point it at a
path that does not exist and the provider reports itself unavailable — that is how the degraded-path tests
run on a machine where the sandbox normally works.

## Explaining a failure that differs per provider

`samples/authorized/expectations.json` accepts `mechanism_by_sandbox` when the two providers really do
die differently. `mem-pressure` is the case: the Job Object makes `Buffer.alloc` throw (`failed`,
`exit 1`, `error_text` matches `Failed to allocate memory`), while a cgroup SIGKILLs the process
(`resource_limit`, `exit 137`, `isolation.memory = systemd-scope`). One shared list would match neither
platform. A provider with no branch counts as a **real failure**, not as "not applicable" — otherwise
changing platform silently turns the declaration into an empty assertion.

## CI

The ubuntu jobs in `.github/workflows/ci.yml` try to install bubblewrap, then run the probe and compare
the trace against its answer: with bwrap the demo must report `sandbox: bwrap`, without it
`sandbox: unavailable` under `JLR_ALLOW_DEGRADED=1`. Unit tests that need a namespace skip with a reason
instead of passing vacuously. A green ubuntu job therefore means "whatever this runner allowed was
reported correctly", not "container CI always has namespaces". The windows jobs assert
`sandbox: job-object`.
