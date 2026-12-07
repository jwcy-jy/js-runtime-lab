# Security policy

## What this project is

js-runtime-lab runs untrusted JavaScript inside an OS-level boundary and records what the sample
tried to touch. Two providers, one envelope:

| Platform | Boundary |
| --- | --- |
| Windows | Job Object (`apps/runtime-host/src/sandbox/job-host.ps1`) |
| Linux | bubblewrap namespaces + cgroup v2 (`apps/runtime-host/src/sandbox/bwrap.mjs`) |

There is no third path and no bare spawn. When neither provider is available the run reports
`sandbox: unavailable` and `scripts/run-one.mjs` exits 4 — it does not fall back. See
[docs/platforms.md](./docs/platforms.md).

## What counts as a vulnerability

- A sample escaping the boundary: writing outside the trace directory, spawning outside the process
  tree, or reaching the network while `net.mode` is `off`.
- `summary.isolation` claiming a face (write / pid / net / memory) that the run did not actually get.
  A report that overstates containment is the failure mode this project exists to prevent.
- A trace that can be made to look like a different sample's trace, or a `summary.json` that passes
  the schema while disagreeing with the events on disk.
- Environment or filesystem leakage into the child (`buildChildEnv` handing over anything outside
  its whitelist).
- A declared expectation in `samples/authorized/expectations.json` that can be satisfied without the
  mechanism it names — i.e. a predicate that can pass for the wrong reason.

## What does not

- A sample that crashes, hangs, or exhausts a limit. That is the lab doing its job; the status field
  will say `failed` / `timeout` / `resource_limit`.
- `sandbox: unavailable` on macOS. There is no provider for that platform, by design.
- Missing hardening on a provider that is absent from the machine.

## Reporting

Use GitHub's private vulnerability reporting on this repository (Security → Report a vulnerability).
Please do not open a public issue for an escape or an isolation-claim mismatch.

Include the platform, the provider line from
`node -e "import('./apps/runtime-host/src/sandbox/runner.mjs').then(m => m.probeSandbox()).then(console.log)"`,
the sample (or a minimal one), and the `traces/<taskId>` directory if it can be shared.

## Supported versions

The project is pre-1.5 and ships from `main`. Fixes land on `main`; there are no maintained
release branches. Check `CHANGELOG.md` for what changed in each entry.
