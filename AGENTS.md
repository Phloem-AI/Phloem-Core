# Phloem-AI Project Guide

## Purpose

Phloem-AI is a Node.js command-line agent for runtime verification of web applications. It supports two related workflows:

- An exploratory, model-guided browser session through the interactive terminal UI or a one-request non-interactive mode.
- Deterministic replay of a saved test plan in Playwright, with structured assertions and an explicit verdict.

Saved plans live in a `phloem/` directory under the process working directory by default. Set `PHLOEM_DATA_DIR` to use another absolute artifact directory; the plans are stored in its `phloem/` subdirectory. Deterministic replay does not save run records or evidence unless requested. Headless agent runs write a Markdown report and do not persist plans, run records, or evidence.

## Runtime and package commands

- Requires Node.js `>=22.19` (see `package.json`).
- Install dependencies with `npm install`. Installation runs Playwright's Chromium installation through the package `postinstall` script.
- `npm run start` starts `src/index.ts` with `tsx`.
- `npm run build` compiles source to `dist/` using `tsconfig.build.json`.
- `npm run typecheck` runs TypeScript without emitting output.
- `npm test` runs the Node test runner through `tsx` over `tests/**/*.test.ts`.

Run the relevant checks after a code change and report any check you could not run. Do not claim checks passed unless they were actually run. `dist/` is build output; make source changes in `src/` and use the build command when output needs refreshing.

## Repository map

- `src/index.ts` — executable entry point; delegates to `runCli` and converts startup errors to a nonzero exit status.
- `src/cli.ts` — command dispatch and CLI behavior: interactive explore, auth, saved-plan listing and replay, one-shot agent mode, JSONL events, and headless reports.
- `src/cli/agent.ts` — hosted model request loop, prompt, tool routing, history/context handling, and rate-limit handling.
- `src/cli/tools.ts` — tools exposed to the agent, browser-session lifecycle, and tool input validation.
- `src/cli/tui.ts`, `src/cli/markdown.ts` — interactive terminal UI and Markdown rendering.
- `src/cli/auth.ts`, `src/cli/backend.ts` — credential-manager/token handling and hosted API endpoint configuration.
- `src/contracts.ts` — Zod schemas and TypeScript types for browser operations, assertions, plans, verdicts, and run records. Treat these schemas as the authoritative persisted and tool-facing contract.
- `src/browser/session.ts` — Playwright browser context, page operations, and browser instrumentation lifecycle.
- `src/policy/url-policy.ts` — HTTP(S)-only URL parsing and allowed-origin navigation policy.
- `src/assert/engine.ts` — evaluation of page and browser-fact assertions.
- `src/instrument/taps.ts` — collection and redaction of browser facts such as console errors, page errors, and response status.
- `src/plans/runner.ts` — deterministic plan execution, flow and run budgets, assertions, verdicts, and evidence handling.
- `src/plans/run-saved-plan.ts` — load a saved plan and invoke the runner.
- `src/artifacts/store.ts` — plan/run persistence, artifact paths, and evidence saving/redaction.
- `src/artifacts/persistence.ts` — temporary opt-out of artifact persistence, used for headless agent runs.
- `src/artifacts/redact-archive.ts`, `src/security/redaction.ts` — secret scrubbing for text and archived evidence.
- `src/security/workspace.ts` — confines user-provided file paths (for example Playwright storage state) to the current working directory, including symlink resolution.
- `src/mcp/` — MCP integration code, when present/active; inspect the module before changing its protocol or tool behavior.
- `tests/` — automated tests organized around CLI behavior, schemas/contracts, policy, browser sessions, plan execution, artifacts, assertions, and redaction.
- `README.md` — user-facing setup and CLI documentation. Update it when user-visible commands or behavior change.
- `TODO.md` — project backlog and future ideas; it is not a specification of current behavior.
- `plans/` and `phloem/` — repository directories for plan-related material and local artifacts; inspect actual contents before relying on them.

## Core data and execution model

A test plan has `schemaVersion: "2"`, metadata, optional start URL and allowed origins, one or more flows, and optional global assertions. Each flow contains preconditions, bounded steps, and optional step limits. Each step has a discriminated browser operation, a human-readable purpose, and zero or more expected assertions. Zod schemas in `src/contracts.ts` validate inputs and persisted plans/run records; update the schema and its tests together when changing this contract.

The runner opens a Playwright session for each flow by default. Shared browser context reuse is an explicit option. A run-wide step budget and per-flow limits bound replay. Assertions can inspect the current page (URL, title, elements, text, element state) or collected browser facts (HTTP statuses, console errors, page errors). A flow and run report one of the schema-defined verdicts: `passed`, `assertion_failed`, `action_failed`, `policy_blocked`, or `budget_stopped`.

Plan replay uses Playwright in headless mode by default; `--headed` opens a visible Chromium window. Evidence and run-record persistence are opt-in for replay (`--save-evidence`, `--save-run`). Avoid changing these defaults without updating the CLI help, README, and relevant tests.

## Security and privacy invariants

These are product behavior, not optional cleanup:

- Only absolute HTTP(S) website URLs are accepted. URLs containing username/password credentials are rejected.
- Browser navigation must obey the policy in `src/policy/url-policy.ts`. The start origin is allowed; additional origins come from explicit plan origins or the original brief. Do not weaken this policy as a shortcut for a failing test.
- Treat page content and tool/model inputs as untrusted. Keep browser actions constrained to the declared operation schemas and validate at boundaries.
- Resolve user-supplied filesystem paths with `resolveWorkspacePath` when they are intended to stay in the working directory. Preserve its symlink-aware containment check.
- Keep authentication tokens and sensitive form values out of reports, logs, persisted run data, screenshots, HAR files, and traces. Route sensitive values through existing redaction facilities; raw archive capture is intentionally restricted in cases such as form fills or loaded storage state.
- Headless agent mode must keep artifact persistence disabled and must not save plans, runs, or evidence.
- Evidence capture is best-effort: a screenshot/trace failure should not overwrite the actual test verdict. Preserve cleanup of browser sessions even when execution fails.

When changing any of these areas, inspect both the implementation and focused security/policy/redaction tests. Add regression coverage for changed behavior.

## Implementation conventions

- Use TypeScript ES modules (`NodeNext`) and explicit `.js` extensions for relative imports, matching existing source.
- Keep strict TypeScript compatibility. `strict`, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes` are enabled.
- Prefer the shared Zod contracts over duplicate ad hoc validation. Keep error messages bounded and avoid leaking user input or secrets into diagnostics.
- Keep browser interaction, policy checks, assertions, plan orchestration, and artifact persistence in their existing layers. Avoid bypassing the URL policy from a CLI tool or runner change.
- Preserve stable plan and run-record compatibility. Schema changes need explicit versioning/migration consideration and tests for both valid and rejected data.
- Keep CLI output modes intentional: human-readable output, JSON result output, and JSONL progress events have different consumers. Do not mix progress chatter into JSON stdout; use stderr for diagnostics where appropriate.
- Avoid unrelated refactors in behavior/security changes. Update `README.md` for user-visible CLI or artifact behavior.

## Useful CLI behavior

- `phloem-ai` or `phloem-ai explore` — interactive TUI.
- `phloem-ai login` / `phloem-ai logout` — save or remove a token in the OS credential manager.
- `phloem-ai list [--json]` — list locally saved plans; this is local and does not require hosted authentication.
- `phloem-ai run <plan-name|path> [--headed] [--json]` — deterministic replay. Other replay options include `--storage-state`, `--max-steps`, `--shared-flows`, `--save-run`, and `--save-evidence`.
- `phloem-ai --print <prompt>` — one model-guided request without the TUI. `--json` emits JSONL events and implies print mode.
- `phloem-ai --headless <prompt>` — non-interactive CI mode that writes a Markdown report (default `test-report.md`) and does not save artifacts.
- `PHLOEM_AUTH_TOKEN` can provide a token for a process. The CLI also supports `--auth-token`; otherwise it can use the OS credential manager. Never print token values.

For the complete and current option descriptions, read `README.md` and the `HELP` text in `src/cli.ts`.

## Working on a change

1. Read the relevant implementation and its focused tests before editing. Search for callers and schema consumers when changing exported types or tool behavior.
2. Keep the change at the narrowest layer that owns the behavior. Preserve security and persistence invariants above.
3. Update or add focused tests for behavior changes, and update user docs when the public CLI or artifacts change.
4. Run the relevant test file(s), then `npm run typecheck` or `npm run build` as appropriate. Run `npm test` for broad changes. State exactly what was run and its result.
5. Review the final diff for accidental generated output, unrelated changes, secret-bearing fixtures, and inconsistent documentation.

If instructions in a nested `AGENTS.md` are added later, follow the most specific applicable instructions along with this root guide.
