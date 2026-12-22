# Changelog

## 1.2.0 - 2026-12-22

### Added
- Benchmark Arena: **Import Results** compares your own baseline and candidate runs instead of only the built-in sample set. Formats: hyperfine JSON (1.x `times` and 2.x `measurements`), `go test -bench` text (pooled `-count` runs), criterion `estimates.json`, pytest-benchmark JSON, and CSV `name,p50,p95,p99[,rps]`. Format is detected automatically; input is validated strictly with field paths or line numbers in every error; unmatched names are listed; p95/p99 estimated from summary statistics are marked "approx". Limits: 64 MB, 1,000 benchmarks per file. Tested on real hyperfine 2.0, Go 1.x, criterion 0.5 and pytest-benchmark output.
- Times display with a unit that fits (ns, µs, ms, s) in cards, the SVG/PNG chart and PR Markdown; the built-in sample set renders as before.

### Changed
- "Simulate Cache + Parallel Wins" was a single-chain heuristic (shift later steps by the time saved on critical steps, start parallelizable steps 35% earlier). It is now a recomputation over the pipeline's dependency DAG: every step has `deps`; the Actions importer builds them from `needs:` (a needed job without steps passes its own needs through), and the presets declare theirs. Cache misses get their warm time, parallelizable checks stop waiting for each other, and start times, wall time and the critical path are recomputed. Monorepo preset: 436 s -> 289 s (-147 s), critical path 289 s.

### Fixed
- p99 delta and throughput speedup clamped the baseline to at least 0.01 ms and 1 op/s, which broke nanosecond-scale and slower-than-1-op/s benchmarks. Only zero is guarded now.
- Benchmark names are escaped in the exported SVG and the PR Markdown table (`|`, backticks, newlines).

## 1.1.0 - 2026-12-22

### Fixed
- GitHub Actions import laid every job end to end, although Actions runs jobs in parallel unless they declare `needs:`, and it marked every step as critical, so "Critical path" was the sum of all steps and could exceed the wall time. Jobs now start when the jobs they `need` finish (inline, `[a, b]`, block and multi-line flow lists), and only the longest job chain is critical. On a real 10-job workflow the final `ci` job now starts at 430 s instead of after every other job.
- A step written as `- name: Install dependencies` + `run: npm ci` was classified by its name only, so installs and tests behind descriptive names got the 22 s default and no cache-miss flag. Steps are now classified by their name, `run` and `uses` together.
- Steps that start with another key (for example `- id: deployment` then `uses: actions/deploy-pages@v4`) were dropped, so the `deploy` job of the standard Pages workflow vanished.
- Pasting YAML with no recognizable steps did nothing; it now says what it expected.
- SQL `EXPLAIN`: the Seq Scan index hint looked only at `Actual Rows` (rows returned per loop). A selective filter that scans 5,000,000 rows to return 12 got no hint. Rows scanned now count `Rows Removed by Filter` and `Actual Loops`. The two built-in plans produce identical output.

### Changed
- Toolchain: Vite 5 -> 8, Vitest 2 -> 5, @vitejs/plugin-react 4 -> 6. `npm audit`: 6 findings (3 critical) -> 0. JS bundle 175.5 -> 171.6 kB, CSS 15.6 -> 14.2 kB. Node.js 22.12+ is now required (CI uses Node 24).
- README: the Benchmark Arena compares a built-in sample set; it has no import for your own results.

## 1.0.0

- CI flamegraph, SQL EXPLAIN flow, benchmark arena; index hints from real filter columns since 2026-12-20.
