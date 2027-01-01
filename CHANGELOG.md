# Changelog

## 1.3.1 - 2027-01-02

### Fixed
- The CI gate did nothing and exited with 0, as if it had passed, when it was started through a linked folder (`/tmp` on macOS is one).
- SQL: indexes were proposed that cannot help: for `LIKE '%text%'`, for two columns of the same row (`a = b`), for range and point operators (`<@`, `<<`, `<->`; on a point column the statement even fails), and for filters that keep most of the table. For `LIKE 'text%'` the index now gets `text_pattern_ops`, without which PostgreSQL does not use it in most locales. Checked on PostgreSQL 16: the planner uses every index proposed in the test queries.
- SQL: false "Row-estimate drift" on `BitmapAnd` and `BitmapOr`, which always report 0 rows, and on scans that `EXISTS`, a semi join or a merge join stops early. Real drift below `ORDER BY ... LIMIT` was passed over, although the sort reads everything.
- Go results of `go test -bench ./...`: benchmarks of the same name in different packages were pooled into one distribution. They now carry their package.
- GitHub Actions import: a comment after a step's name or command was shown as part of it.

## 1.3.0 - 2026-12-24

### Added
- `node src/cli/gate.ts <baseline> <candidate> --threshold 10`: the p99 gate for CI, with an exit code.
- A p99 that rests on fewer than 100 timings is marked on the page and in the PR table.
- SQL: `psql` output can be pasted as it is; `Execution Time` and loop counts are shown.

### Fixed
- Regression gate compared the rounded change: +10.04% passed a 10% threshold. Imported percentiles were rounded to four digits first, so +9.99% could fail. "0.8x FASTER" could appear when p99 fell but throughput did too.
- Go results: with GOMAXPROCS=1, or `-cpu 1,2`, different benchmarks such as `size-1024` and `size-2048` were pooled into one distribution.
- SQL index hints did not quote identifiers: mixed-case names gave a broken statement, and a crafted plan could put its own SQL into the hint. Hints were also given for `lower(email)`, `<>` and `OR` filters, which such an index does not serve.
- SQL: a plan without ANALYZE showed its estimates as actual rows; nodes that never ran or that LIMIT stopped were reported as bad estimates; small drift ratios were shown as 0x; bar widths ignored loops.
- GitHub Actions import: step lists at the same indentation as `steps:`, files with four-space indentation, and comments after keys were not read. `image@latest` counted as a test, and `with:` values influenced the estimate. Jobs with a cache set up were reported as cache misses.
- A hostile filter string or a very long pytest-benchmark list froze the page (a list of 120,000 names took 13 s to be refused).
- Benchmark names with control characters made the SVG invalid and the PNG export do nothing.

### Changed
- Durations of an imported workflow are labelled as estimates.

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
