# Contributing to js-runtime-lab

Thanks for looking. This is a small, opinionated project — the notes below exist so that neither
of us wastes time on a mismatch of expectations.

## Maintainer time is best-effort

This is a personal project maintained in spare time. There is **no SLA** on responses, reviews, or
fixes. A polite issue may sit for weeks; that is not a judgement on its quality.

**Issue hygiene.** Command-style demands ("add this in a week", "fix now"), entitlement, or
rudeness get closed without explanation. That is not hostility — it is the only way a
single-maintainer project stays sustainable. Bring a reproduction, a use case, or a patch and the
conversation is completely different.

## What is welcome

| Kind | Welcome? | Notes |
|---|---|---|
| Bug report with a reproduction | Yes | Smallest possible sample, exact command, expected vs actual |
| Correction to docs or comments | Yes | These are often wrong; corrections are genuinely useful |
| New environment-allow-list entries | Yes | With evidence that the API is safe to expose and why it is needed |
| New sample under `samples/authorized/` | Yes | Must follow the sample policy below |
| New runtime dependency | Almost never | Zero-dependency is a design constraint, not an accident |
| Refactor with no behaviour change | Discuss first | Large diffs need a reason that survives review |

## Reporting a security issue

Do **not** open a public issue for anything that could be exploited. Use GitHub's private
[Security Advisories](../../security/advisories/new) channel for this repository. Include the
affected file and line, a minimal reproduction, and the impact you believe it has.

The sandbox is a containment measure, not a hardened security boundary (see `README.md` →
*Disclaimer*). Reports that a hostile sample can reach the host are still very much in scope — that
is exactly the class of bug worth knowing about.

## Sample policy

Files under `samples/authorized/` demonstrate what the runtime does when a sample misbehaves.
Because automated scanners cannot read intent, every sample must satisfy all four rules:

1. **Marker line.** The first line is the benign marker:
   ```
   // BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
   ```
2. **Documented in `samples/authorized/README.md`.** A new sample needs a row in the table there
   explaining what it probes and what the expected outcome is.
3. **Expected to fail.** A sample proves the boundary holds by being *denied*. It must not
   actually complete the harmful action, contact real infrastructure, or persist anything.
4. **No real targets.** No real credentials, no real internal hostnames, no live C2, no personal
   data. Placeholders only.
5. **An expected failure is declared, not assumed.** A sample that is supposed to *fail* rather than
   complete needs an entry in [`samples/authorized/expectations.json`](./samples/authorized/expectations.json)
   saying which mechanism stops it, as predicates over the trace — and `why` plus `disconfirmed_by`
   in words. The predicates are what makes the difference between "this is expected" and "this broke":
   `scripts/run-one.mjs` exits 3 only when every predicate holds, and a declaration that reads only
   `status` is rejected by `scripts/check-expectations.mjs`. Adding a declaration does not exempt a
   sample from investigation — it narrows the claim to something that can be wrong.

A pull request adding a sample that does real damage, or that exists to demonstrate capability
rather than boundary enforcement, will be closed.

## Pull requests

- Keep the diff focused. One concern per PR; unrelated tidy-ups belong in their own PR.
- Run the checks locally before opening it:
  ```bash
  node scripts/check-gitignore.mjs
  node scripts/check-licenses.mjs
  node scripts/check-expectations.mjs
  node --test tests/unit/*.test.mjs
  node scripts/run-demo.mjs
  ```
- New behaviour needs a test. A test that cannot fail is not a test — assert the real branch
  (for example the actual `sandbox` value), not just a zero exit code.
- Do not commit generated `traces/` or `reports/` contents, editor state, or any local config.
- Commit messages: `feat:`, `fix:`, `docs:`, `test:`, `chore:` followed by an imperative summary.

## main stays green

`main` is the branch people clone, so the rules here are narrower than on a scratch branch.

1. **Run the whole check, not the part you touched.** `npm test` runs the secret-path guard, the
   licence guard, and every unit test. `node --test <one file>` proves one file.
2. **A green local run is not a green `main`.** The matrix covers Linux and Windows, and the Job
   Object sandbox only exists on Windows, so the other platform's branch never executes on your
   machine. A change touching `probeSandbox()`, a skip condition, or anything under
   `apps/runtime-host/src/sandbox/` should be assumed to break the other platform until a run says
   otherwise.
3. **Branch, pull request, four green checks, then merge.** `main` requires the four matrix
   contexts and `enforce_admins` is on, so a direct push is rejected even for the owner. Push a
   branch, open a PR, wait for all four cells, then merge.
4. **Install the local gate anyway.** `npm run hooks:install` points `core.hooksPath` at
   `.githooks/`, whose `pre-push` runs the secret-path guard, the licence guard and every unit test
   (plus the Job Object demo on Windows) before anything leaves the machine. It saves a round trip;
   it does not replace the PR run, because the other platform's branch never executes here.
5. **Wait for the run you triggered.** Check the workflow run for the commit you pushed, not the
   previous one. A fix you have not watched pass is a guess.
6. **Fix forward; do not rewrite history.** A red commit followed by its fix is an auditable trail.
   Rewriting hides which change was actually wrong and breaks the `CHANGELOG.md` compare links that
   point at real commits.
7. **Tags only on green commits.** A tag is what people pin to.

Recovery order: read the failing step's log, reproduce the smallest failing case locally, fix the
cause rather than the assertion, push, then confirm the new run is green before calling it fixed.

## Licensing of contributions

By opening a pull request you agree that your contribution is licensed under the project's MIT
license, inbound matching outbound. Do not paste code you do not have the right to relicense.

## Prior art: reading is not copying

Reading another project to understand a mechanism is ordinary engineering. Copying its code is a
licensing act, and this project is MIT — the narrowest common denominator of the permissive family,
so it can only take in what MIT can also emit.

| Situation | Allowed? | What it obliges |
|---|---|---|
| Reimplement a mechanism you learned by reading | Yes | Nothing; the write-up should say where the idea came from |
| Copy code from an MIT / ISC / BSD-2 / BSD-3 project | Yes | Keep the original copyright line and its permission notice |
| Copy code from an Apache-2.0 project | Yes | Keep the notice, carry its `NOTICE` file, and state that you changed the file |
| Copy code from LGPL / GPL / AGPL / SSPL | No | Not into this repository, not even a "small" function |
| Copy a snippet with no licence file | No | Absence of a licence means all rights reserved, not public domain |

The neighbouring projects, checked against their currently published package metadata:

| Project | License | Contact with this repo |
|---|---|---|
| isolated-vm | ISC | Considered as an isolation layer; not used (a native addon would break the zero-dependency rule) |
| ses / endo (Agoric) | Apache-2.0 | Read for the compartment vocabulary; no code taken |
| vm2 | MIT | Read for the escape taxonomy; its own escapes are the reason this project does not pretend an in-process sandbox is a boundary |
| quickjs-emscripten | MIT | Considered for a second isolation tier; not used |
| Frida | LGPL-2.0 WITH WxWindows-exception-3.1 | The REA adapters call a separately installed gateway over stdio; no Frida code is vendored, linked, or redistributed |

Where this line matters most is `docs/design-v2.0.0-isolation.md`: every conclusion in it is a
measurement taken on this machine — `icacls /setintegritylevel`, `CreateRestrictedToken`,
`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`, the actual Win32 error numbers — not a transcription of
someone else's implementation. If a future change does lift code from a neighbouring project, the
commit message has to name the project, the licence, and the file it came from.

## Conduct

Disagree with the design, not the person. Anything else is out of scope here.
