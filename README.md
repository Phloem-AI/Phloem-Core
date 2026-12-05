<h1 align="center"> PHLOEM-AI </h1>

Phloem-AI is a CLI Agent that performs runtime AI-assisted verification on web based applications.
The CLI can be run in headless mode in the [CI](#Run-in-CI).

Tests get saved for later reruns. Visual evidence for bugs are also persisted. 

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

`run` saves run records and evidence for deterministic plan replay; use `--no-evidence` to skip evidence capture.

Reusable assets are saved under the directory where Phloem is run. Set `PHLOEM_DATA_DIR` to use another absolute directory.

### Headless CLI mode

```sh
phloem-ai --print "Test sign-in flow at 'website-URL'"
phloem-ai --json --print "Test sign-in flow at 'website-URL'"
phloem-ai --headless "Test sign-in flow at 'website-URL'"
```

`--print` runs a single model-driven request without the TUI. `--json` emits
JSONL events and implies `--print`. 

`--headless` saves the output in *test-report.md* file, instead of printing it in CLI.

## Run in CI

```sh
phloem-ai --headless --auth-token "$PHLOEM_PAT" "Test the changes at $URL"
```

It writes a Markdown report (default `test-report.md`) instead
of saving plans, run records, or evidence. 

Both the report path and the Phloem PAT can be supplied explicitly with `--report <path>` and
`--auth-token <token>`. If no token flag is given, Phloem reads
`PHLOEM_AUTH_TOKEN` before falling back to the saved OS credential. Local plan
listing and deterministic replay do not require authentication.

Non-interactive agent runs never persist test plans, run records, or evidence,
so a CI checkout stays clean. 

### GitHub Actions

A typical pull-request workflow replays committed plans deterministically, then
runs an advisory headless exploration of the changed files:

```sh
phloem-ai --headless \
  --auth-token "$PHLOEM_AUTH_TOKEN" \
  --report "$RUNNER_TEMP/phloem-report.md" \
  "Test the web app at http://localhost:3000. Focus on changes to: $CHANGED_FILES"
```

The command never writes plans, runs, or evidence; it only writes the
report file. That report can be posted to the pull request with
`gh pr comment --body-file "$RUNNER_TEMP/phloem-report.md"`.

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
