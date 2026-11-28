# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[1.0.0]: https://github.com/jwcy-jy/js-runtime-lab/releases/tag/v1.0.0
