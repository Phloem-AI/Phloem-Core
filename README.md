<h1 align="center"> PHLOEM-AI </h1>

Phloem-AI is a CLI Agent that performs runtime AI-assisted verification on web based applications.
The CLI can be run in headless mode in the [CI](#Run-in-CI).

Verified tests are saved in the `phloem/` directory for later reruns. Run records
and visual evidence are not saved unless explicitly requested.

## Requirements and installation

Phloem requires Node.js 22.19 or newer. Install the package:

```sh
npm install -g phloem-ai --allow-scripts=phloem-ai
```

Start the Phloem agent:

```sh
phloem-ai
```

On startup, Phloem checks the operating-system credential manager for a saved
auth token. On Linux, a Secret Service provider must be installed and unlocked.

## CLI commands

```sh
phloem-ai                         # Interactive TUI
phloem-ai explore                 # Interactive TUI
phloem-ai login                   # Paste or replace the auth token
phloem-ai logout                  # Remove the saved auth token
phloem-ai list                    # List saved plans
phloem-ai list --json             # Machine-readable plan list
phloem-ai run "plan-name"         # Deterministic plan replay
phloem-ai run "plan-name" --headed
phloem-ai run "plan-name" --json
```

`run` deterministically replays a saved test. Run records and evidence are off
by default; pass `--save-run` and/or `--save-evidence` to retain them.

Tests are saved under `phloem/` in the directory where Phloem is run. Set
`PHLOEM_DATA_DIR` to use another absolute data directory; plans are stored in
its `phloem/` subdirectory.

### Headless CLI mode

```sh
phloem-ai --print "Test sign-in flow at 'website-URL'"
phloem-ai --json --print "Test sign-in flow at 'website-URL'"
phloem-ai --headless "Test sign-in flow at 'website-URL'"
```

`--print` runs a single model-driven request without the TUI. `--json` emits
JSONL events and implies `--print`. 

`--headless` writes the output to *test-report.md* instead of printing it in
the CLI. It does not save plans, run records, or evidence.

## Run in CI

```sh
phloem-ai --headless --auth-token "$PHLOEM_PAT" "Test the changes at $URL"
```

It writes a Markdown report (default `test-report.md`) without saving plans,
run records, or evidence. Headless mode does not save new tests; save a verified
test from an interactive run for later CI replays.

Both the report path and the Phloem PAT can be supplied explicitly with `--report <path>` and
`--auth-token <token>`. If no token flag is given, Phloem reads
`PHLOEM_AUTH_TOKEN` before falling back to the saved OS credential. Local plan
listing and deterministic replay do not require authentication.

### GitHub Actions

Use the [phloem-action](https://github.com/Phloem-AI/phloem-action) to integrate Phloem AI in your github actions CI.

## Development

Clone the repository & configure your backend base URL in `src/cli/backend.ts`. Then run:

```sh
npm install
npm run build
npm test
```

During development, `npm start` starts the CLI from TypeScript.

## License

The `@earendil-works/pi-tui` terminal UI library is MIT-licensed; see its
[upstream repository](https://github.com/earendil-works/pi/tree/main/packages/tui)
for its license and source.

See this project's [LICENSE](./LICENSE).
