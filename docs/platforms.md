# Platform support

One question decides everything on this page: **does this platform have an isolation provider at all?**

There are two, and they are peers — same envelope, different mechanism:

| Platform | Provider | What it needs |
| --- | --- | --- |
| Windows | Job Object, driven by `apps/runtime-host/src/sandbox/job-host.ps1` | PowerShell 5.1+ (present on any supported Windows) |
| Linux | [bubblewrap](https://github.com/containers/bubblewrap) namespaces + cgroup v2 | `sudo apt install bubblewrap`, and a live `systemd --user` for the memory cap |

Nothing else has a provider. On macOS, `probeSandbox()` returns `supported: false` and every run
reports `sandbox: unavailable`. That is the whole story — there is no fallback, and no bare spawn.

## supported vs available

`probeSandbox()` answers two different questions, and the fields are deliberately separate:

| Output | Meaning | What to do |
| --- | --- | --- |
| `{ supported: true, available: true, provider: 'bwrap' }` | Namespaces really work | Nothing |
| `{ supported: true, available: false, reason: ... }` | This platform has a provider; it is missing or broken here | Read `reason` — usually one install away |
| `{ supported: false, available: false, reason: 'platform darwin not supported' }` | No provider exists for this platform | Move to Windows or Linux |

`available` is a boolean, not an object: `{ available: false }` is truthy, and testing the object
instead of the field is exactly how the ubuntu CI jobs stayed red for two runs.

## What a run does when there is no provider

It does not silently degrade:

- `scripts/run-one.mjs` exits **4** (`not_measurable`) for a sample that has a declared expectation.
  Not green, not red — the predicates were never tested.
- `scripts/run-demo.mjs` exits **1**, unless `JLR_ALLOW_DEGRADED=1`, which turns it into exit 0 and
  says in the same breath that the *degraded path* passed, not the sandbox.
- `summary.sandbox` reads `unavailable`, and `summary.sandbox_read_error` carries the reason.

## See also

- [docs/run-on-linux.md](./run-on-linux.md) — the four faces of Linux isolation and who provides each
- [docs/design-v2.0.0-isolation.md](./design-v2.0.0-isolation.md) — why the boundary sits at the OS
