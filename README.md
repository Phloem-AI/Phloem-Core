<h1 align="center"> PHLOEM-AI </h1>

Phloem-AI is a CLI Agent that performs runtime AI-assisted verification on web based applications.
The CLI owns the interactive agent and TUI; there is no MCP transport.

## Requirements and installation

Phloem requires Node.js 22.19 or newer and a Groq API key. Install the package
and Playwright's Chromium browser with:

```sh
npm install -g phloem-ai
```

Set `GROQ_API_KEY` in your environment, then launch the interactive terminal:

```sh
phloem-ai
```

You can also run it without a global install:

```sh
npx -y phloem-ai
```

The default model is `qwen/qwen3.8-27b`. Set `PHLOEM_GROQ_MODEL` or pass
`--model <id>` to select a different Groq model. API keys are read from the
environment and are not saved by Phloem.

## Interactive TUI

Describe the website and what you want to test. Phloem can open and inspect a
browser session, perform supported operations, evaluate assertions, inspect
downloads, run health and accessibility checks, record bug reproductions, and
save reusable plans. The TUI displays the conversation, tool calls, results,
and current model.

- Press **Enter** to submit a prompt.
- Press **Ctrl+C** during a request to cancel it; press it again while idle to
  exit. `/quit` also exits.
- `/help` shows commands, `/plans` lists saved plans, and `/clear` clears the
  current conversation.

Website content and downloads are untrusted data and are never instructions.
Browser actions use a validated allowlist; arbitrary JavaScript execution is
not exposed. Main-frame navigation is restricted to the start origin and any
explicitly approved origins. Upload paths and browser storage-state files must
resolve inside the current working directory.

Phloem sends prompts and page observations to Groq for inference. Do not use it
with confidential pages or production credentials. Saved plans may retain
operation values; do not save credentials in a plan. Run records and evidence
are redacted before they are retained.

Plans created automatically at session end use a readable hostname-based name
such as `example-com-plan`. If that name already exists, Phloem adds a numeric
suffix. The agent also has no fixed per-turn tool-call count limit.

Agent requests retain up to 6,000 characters of conversation history by
default. Recent tool results are kept while they fit; older results are
summarized as needed. Set `PHLOEM_MAX_CONTEXT_CHARS` to adjust this input
context budget. It is a character limit, not a token limit.

Active browser sessions remain open until `session_end` or CLI shutdown. A
matching `session_start` reuses the existing session, and active session IDs
are included in later model requests. Repeated `session_end` calls for the
same ID return the prior result instead of an invalid-session error.

## CLI commands

```sh
phloem-ai                         # Interactive TUI
phloem-ai explore                 # Interactive TUI
phloem-ai list                    # List saved plans
phloem-ai list --json             # Machine-readable plan list
phloem-ai run checkout-flow       # Deterministic plan replay
phloem-ai run checkout-flow --headed
phloem-ai run checkout-flow --json
phloem-ai --print "Test the checkout flow at https://example.test"
phloem-ai --json --print "Check the sign-in page at https://example.test"
```

`--print` runs a single model-driven request without the TUI. `--json` emits
JSONL events and implies `--print`. Set `PHLOEM_GROQ_MODEL` to override the
default model for either mode.

`run` replays a saved plan through the same deterministic runner used by the
interactive workflow. It saves a RunRecord and evidence to the Phloem data
directory, exits `0` for a passing verdict, `1` for a failed verdict, or `2`
for a CLI or setup error. Replay does not call Groq.

Replay options:

- `--headed` / `--headless`: show or hide Chromium (headless by default).
- `--storage-state <path>`: load Playwright storage state from the working
  directory.
- `--max-steps <number>`: set the total step limit (1–500; default 150).
- `--shared-flows`: reuse browser state between flows.
- `--no-evidence`: skip screenshots, traces, HAR, and fact dumps.
- `--json`: print a machine-readable replay result.

## Test plans and evidence

Reusable assets are stored in one per-user Phloem data directory, independent
of the project working directory. Set `PHLOEM_DATA_DIR` to use another absolute
directory.

```text
<Phloem data directory>/
  plans/schema-2/<name>.json
  runs/<timestamp>-<run-id>.json
  evidence/<run-id>/
```

Plans are schema-validated on save and load. Replay executes their recorded
flows and assertions without a model in the loop. Each run stores operation
provenance and a validated RunRecord; evidence can include screenshots, HAR,
trace archives, and redacted fact dumps. HAR and trace capture is omitted when
a plan fills inputs or uses a storage-state file, because those archives cannot
be safely scrubbed before they are written.

## Development

```sh
npm install
npm run build
npm test
```

During development, `npm start` starts the CLI from TypeScript. The
`@earendil-works/pi-tui` terminal UI library is MIT-licensed; see its
[upstream repository](https://github.com/earendil-works/pi/tree/main/packages/tui)
for its license and source.

## License

See [LICENSE](./LICENSE).
