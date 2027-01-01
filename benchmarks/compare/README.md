# Compare Benchmark

Real Electron end-to-end benchmark for the compare engine and compare panel.

The benchmark launches the real `oicpp` Electron app in an isolated workspace-local environment, connects to the renderer through the Chrome DevTools Protocol, and drives the real preload/renderer/IPC/main-process compare path.

## Requirements

- Node.js (uses built-in `fetch` and `WebSocket`)
- Installed Electron (`node_modules/electron`)
- A C++ compiler: `g++`, `clang++`, or `--compiler <path>`

## Run

```bash
node benchmarks/compare/run.js
```

Useful options:

```bash
node benchmarks/compare/run.js --quick --verbose
node benchmarks/compare/run.js --suite engine --threads 1,4,12 --repeats 3
node benchmarks/compare/run.js --compiler C:/path/to/g++.exe --out benchmarks/compare/results/latest.json
```

Run `node benchmarks/compare/run.js --help` for all options.

## What is measured

- `engine`: real Electron renderer calls `window.electronAPI.startCompare`; includes preload, IPC, main-process `CompareEngine`, worker threads, process spawning, comparison, and event delivery back to the renderer.
- `ui`: real `CodeComparer` panel path; includes source compilation through `compileFile`, engine execution, DOM progress/error updates, and cleanup.

Default matrix:

- `engine/match-small`: 200 tests, 1/2/4/8/12 threads
- `engine/match-large`: 100 tests (~60KB input, ~100KB output), 1/2/4/8/12 threads
- `engine/mismatch-small`: 500 tests, stop on first mismatch, 1/4/12 threads
- `engine/tle-100ms`: 100ms time limit, stop on first timeout, 1/4/12 threads
- `ui/match-small`: 100 tests, 1/4/12 threads
- `ui/mismatch-small`: 500 tests, stop on first mismatch, 1/4/12 threads

Each case runs with 1 warmup and 3 measured repeats by default. The JSON report includes raw runs, environment metadata, warning/error codes, and aggregated statistics.

## Isolation

All generated files stay under `benchmarks/compare/`:

- `.work/`: temporary session home, Electron profile, compiler output, and fixture binaries
- `results/`: JSON reports

Both directories are ignored by git. Each session overrides `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TEMP`, and `TMP` so the app uses a workspace-local fake home and temp directory.

On Windows the native `fastspawn` addon is not built and the benchmark records the expected `fastspawn_fallback` warning in its results.

## Notes

- The renderer emits an expected `fastspawn_fallback` warning on platforms/installations without the native addon. It is captured in the report and does not fail a run.
- A compile failure in the UI suite is reported as a failed run.
- Use `--keep-work` to inspect the temporary session directory.
