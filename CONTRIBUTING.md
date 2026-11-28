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

A pull request adding a sample that does real damage, or that exists to demonstrate capability
rather than boundary enforcement, will be closed.

## Pull requests

- Keep the diff focused. One concern per PR; unrelated tidy-ups belong in their own PR.
- Run the checks locally before opening it:
  ```bash
  node scripts/check-gitignore.mjs
  node --test tests/unit/*.test.mjs
  node scripts/run-demo.mjs
  ```
- New behaviour needs a test. A test that cannot fail is not a test — assert the real branch
  (for example the actual `sandbox` value), not just a zero exit code.
- Do not commit generated `traces/` or `reports/` contents, editor state, or any local config.
- Commit messages: `feat:`, `fix:`, `docs:`, `test:`, `chore:` followed by an imperative summary.

## Licensing of contributions

By opening a pull request you agree that your contribution is licensed under the project's MIT
license, inbound matching outbound. Do not paste code you do not have the right to relicense.

## Conduct

Disagree with the design, not the person. Anything else is out of scope here.
