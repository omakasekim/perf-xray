# perf-xray

[![Live Demo](https://img.shields.io/badge/Live%20Demo-GitHub%20Pages-f59e0b?style=flat-square)](https://omakasekim.github.io/perf-xray/)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981?style=flat-square)](LICENSE)

> **Interactive 3-mode performance workbench:** CI critical-path flamegraph simulator, PostgreSQL `EXPLAIN (ANALYZE, FORMAT JSON)` query plan flow analyzer, and p50/p95/p99 latency benchmark comparator.

## Modes
1. **CI Bottleneck Flamegraph** — Visualize pipeline stages on a timeline, highlight critical-path delays and cache misses, and simulate parallelization + caching speedups. Every pipeline is a dependency DAG (each step lists the steps it waits for). "Simulate Cache + Parallel Wins" gives each cache-miss step its warm-cache time (35% of the cold time, at least 8 s), lets steps marked parallelizable (tests, lint, type checks) stop waiting for one another so they start once the setup they sit behind is done, makes the next non-parallel step wait for all of them, and then recomputes the whole schedule and the critical path over that DAG. Pasted GitHub Actions workflows are scheduled the way Actions runs them: jobs start in parallel unless they declare `needs:` (inline, `[a, b]` or block lists), and only the longest job chain is marked critical. Step durations are estimates from each step's name, `run` and `uses` (install or build ~78 s, test/lint ~52 s, other ~22 s), and the page marks them as such. An install counts as a cache miss unless its job sets up a cache (`actions/cache`, `Swatinem/rust-cache`, or a `cache:` / `cache-from:` input); then it gets the warm-cache time.
2. **SQL `EXPLAIN` Flow** — Convert JSON query plans into row-volume scaled trees with row-estimate drift alerts and copyable `CREATE INDEX CONCURRENTLY` hints. Seq Scan hints count rows scanned (`Actual Rows` plus `Rows Removed by Filter`, times `Actual Loops`), so a selective filter on a large table is flagged. Identifiers are quoted where SQL needs it. No index is proposed for filters a single-column index cannot serve (`lower(email)`, `<>`, `OR`, `LIKE '%x'`, `a = b`) or that keep more than half of the rows. Row estimates are not flagged for nodes that never ran or that `LIMIT`, `EXISTS` or a join stopped early. A plan made without `ANALYZE` is shown as estimates only. `psql` output can be pasted with its header and `+` line ends.
3. **Benchmark Arena** — Compare p50/p95/p99 latency distributions and throughput speedups with configurable regression thresholds and SVG/PNG/JSON/PR Markdown export. It opens on a built-in sample set; **Import Results** compares your own baseline and candidate runs (paste or pick a file for each side; benchmarks are matched by name):

   | Format | What to give it | Percentiles from |
   | :--- | :--- | :--- |
   | hyperfine | `--export-json` output (1.x and 2.x layouts) | every run's wall-clock time |
   | Go | `go test -bench` text; `-count=N` runs are pooled, the `-8` GOMAXPROCS suffix is dropped when all lines share it; names found in several packages get their package in front | the runs' ns/op |
   | criterion | `target/criterion/<bench>/new/estimates.json` (or `base/` for the baseline); a single file is named `criterion`, or paste `{"name": {estimates}}` for several | median, and mean + 1.645 / 2.326 standard deviations (marked "approx") |
   | pytest-benchmark | `--benchmark-json` output | `stats.data` when saved, otherwise median and mean + standard deviations capped at max (marked "approx") |
   | CSV | header `name,p50,p95,p99` plus optional `rps`/`ops` column, times in ms | the file |

   Input is validated strictly (numbers, units, duplicate names, `p50 <= p95 <= p99`, CSV field counts with line numbers), and each error says which side and field is wrong. Limits: 64 MB and 1,000 benchmarks per file. Imported throughput is shown as ops/s (from the file, else 1 / mean time; for CSV 1 / p50). With fewer than 100 timings a p99 is close to the slowest run, and the page and the PR table say so.

## Quickstart

Requires Node.js 22.12 or newer.

```bash
npm install
npm run dev
```

### Gate in CI

The same comparison runs from a clone without installing or building anything (Node.js 22.18 or newer):

```bash
node src/cli/gate.ts baseline.json candidate.json --threshold 10
```

It prints the PR Markdown table. Exit code 0: no regression; 1: a p99 grew by more than the threshold; 2: bad arguments or unreadable input.

## Architecture
- Pure TypeScript analytics engines in `src/core/perfEngine.ts` and the result importers in `src/core/benchImport.ts` (zero backend, zero API keys; files are read in the browser).
- Dark engineering workbench UI built with React 18, TypeScript, Tailwind CSS, and Vite (`base: './'` for static GitHub Pages deployment).

## Changelog
See [CHANGELOG.md](CHANGELOG.md).
