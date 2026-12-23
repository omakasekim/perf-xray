import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BenchImportError,
  formatMs,
  MAX_BENCH_INPUT_CHARS,
  pairBenchmarks,
  parseBenchCsv,
  parseBenchmarkResults,
  parseCriterion,
  parseGoBench,
  parseHyperfine,
  parsePytestBenchmark,
  percentile,
} from '../src/core/benchImport.ts';
import { evaluateBenchmarks } from '../src/core/perfEngine.ts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const err = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(BenchImportError);
    return (e as Error).message;
  }
  throw new Error('expected a BenchImportError');
};

describe('percentile', () => {
  it('interpolates linearly like numpy', () => {
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(percentile([10], 0.99)).toBe(10);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95)).toBeCloseTo(9.55);
  });
});

describe('hyperfine', () => {
  it('reads real hyperfine 2.x output (measurements, seconds)', () => {
    const r = parseBenchmarkResults(fixture('hyperfine-v2.json'));
    expect(r.format).toBe('hyperfine');
    expect(r.items.map((i) => i.name)).toEqual(['sleep 0.01', 'true']);
    const sleep = r.items[0];
    expect(sleep.samples).toBe(12);
    expect(sleep.approx).toBe(false);
    // The file's own summary: median 0.019049771 s.
    expect(sleep.p50).toBeCloseTo(19.049771, 4);
    expect(sleep.p50).toBeLessThanOrEqual(sleep.p95);
    expect(sleep.p95).toBeLessThanOrEqual(sleep.p99);
    expect(sleep.p99).toBeLessThanOrEqual(25.875959 + 1e-9);
  });

  it('reads hyperfine 1.x output with times, and summary-only results as approximations', () => {
    const v1 = {
      results: [
        { command: 'a', mean: 0.2, stddev: 0.01, median: 0.2, min: 0.19, max: 0.23, times: [0.19, 0.2, 0.2, 0.21, 0.23], exit_codes: [0, 0, 0, 0, 0] },
        { command: 'b', mean: 0.1, stddev: 0.01, median: 0.095, min: 0.08, max: 0.12 },
      ],
    };
    const [a, b] = parseHyperfine(v1);
    expect(a).toMatchObject({ name: 'a', p50: 200, samples: 5, approx: false });
    expect(a.p99).toBeCloseTo(229.2);
    expect(a.opsPerSec).toBeCloseTo(1000 / 206);
    expect(b.approx).toBe(true);
    expect(b.p50).toBeCloseTo(95);
    expect(b.p95).toBeCloseTo(100 + 1.645 * 10);
    expect(b.p99).toBeCloseTo(120); // 123.26 capped at max
  });

  it('rejects malformed hyperfine JSON with a clear message', () => {
    expect(err(() => parseHyperfine({ results: [{ command: '', mean: 1 }] }))).toMatch(/results\[0\]\.command must be a non-empty string/);
    expect(err(() => parseHyperfine({ results: [{ command: 'x', mean: -1 }] }))).toMatch(/results\[0\]\.mean must be greater than 0/);
    expect(err(() => parseHyperfine({ results: [{ command: 'x', times: [0.1, 'fast'] }] }))).toMatch(/times\[1\] must be a finite number/);
    expect(err(() => parseHyperfine({ results: [{ command: 'x', measurements: [{ time_wall_clock: { value: 1, unit: 'fortnight' } }] }] }))).toMatch(/unsupported time unit/);
    expect(err(() => parseHyperfine({ results: [{ command: 'x', mean: 1 }, { command: 'x', mean: 2 }] }))).toMatch(/Duplicate benchmark name "x"/);
    expect(err(() => parseHyperfine({ results: [] }))).toMatch(/No benchmarks found/);
    expect(err(() => parseHyperfine({ primary_metric: 'memory_peak_resident', results: [] }))).toMatch(/not a time metric/);
  });
});

describe('go test -bench', () => {
  it('pools -count runs per benchmark and drops the GOMAXPROCS suffix', () => {
    const r = parseBenchmarkResults(fixture('go-bench.txt'));
    expect(r.format).toBe('go');
    expect(r.items.map((i) => i.name)).toEqual(['BenchmarkJoin', 'BenchmarkSplit', 'BenchmarkSub/case_1']);
    const join = r.items[0];
    expect(join.samples).toBe(3);
    expect(join.p50).toBeCloseTo(88.79e-6, 12); // median of 101.9, 88.79, 83.08 ns
    expect(join.opsPerSec).toBeCloseTo(1e9 / ((101.9 + 88.79 + 83.08) / 3), 0);
  });

  it('ignores -v name lines and rejects malformed result lines with the line number', () => {
    expect(parseGoBench('BenchmarkA\nBenchmarkA-8 100 50 ns/op\n')[0].p50).toBeCloseTo(50e-6, 12);
    expect(err(() => parseGoBench('goos: linux\nBenchmarkA-8 100 fast\n'))).toMatch(/^Line 2: expected/);
    expect(err(() => parseGoBench('BenchmarkA-8 100 0 ns/op'))).toMatch(/Line 1: ns\/op must be greater than 0/);
    expect(err(() => parseGoBench('PASS\nok pkg 0.1s'))).toMatch(/No "BenchmarkXxx/);
  });
});

describe('criterion', () => {
  it('reads a real estimates.json (nanoseconds) as one approximated benchmark', () => {
    const r = parseBenchmarkResults(fixture('criterion-estimates.json'));
    expect(r.format).toBe('criterion');
    expect(r.items).toHaveLength(1);
    const [c] = r.items;
    expect(c.name).toBe('criterion');
    expect(c.approx).toBe(true);
    expect(c.p50).toBeCloseTo(0.7511036550640966e-6, 15);
    expect(c.p95).toBeCloseTo((0.8885112820288905 + 1.645 * 0.3041258624876763) * 1e-6, 15);
    expect(c.opsPerSec).toBeCloseTo(1e9 / 0.8885112820288905, -3);
  });

  it('reads a map of bench name to estimates and names a single file on request', () => {
    const est = JSON.parse(fixture('criterion-estimates.json'));
    expect(parseCriterion({ 'fib 20': est, 'fib 30': est }).map((i) => i.name)).toEqual(['fib 20', 'fib 30']);
    expect(parseBenchmarkResults(fixture('criterion-estimates.json'), { criterionName: 'fib 20' }).items[0].name).toBe('fib 20');
  });

  it('rejects incomplete estimates', () => {
    expect(err(() => parseCriterion({ mean: { point_estimate: 5 } }))).toMatch(/estimates\.median must be an object/);
    expect(err(() => parseCriterion({ mean: { point_estimate: 0 }, median: { point_estimate: 1 }, std_dev: { point_estimate: 1 } }))).toMatch(
      /mean\.point_estimate must be greater than 0/,
    );
    expect(err(() => parseCriterion({ a: { mean: { point_estimate: 1 } }, b: 3 }))).toMatch(/"a"|"b"/);
  });
});

describe('pytest-benchmark', () => {
  it('reads real pytest-benchmark JSON with raw timings', () => {
    const r = parseBenchmarkResults(fixture('pytest-benchmark.json'));
    expect(r.format).toBe('pytest-benchmark');
    expect(r.items.map((i) => i.name)).toEqual(['test_sum', 'test_sorted']);
    const raw = JSON.parse(fixture('pytest-benchmark.json')).benchmarks[0].stats;
    expect(r.items[0].samples).toBe(raw.data.length);
    expect(r.items[0].p50).toBeCloseTo(raw.median * 1000, 9);
    expect(r.items[0].opsPerSec).toBe(raw.ops);
    expect(r.items[0].approx).toBe(false);
  });

  it('falls back to summary stats, disambiguates duplicate names with fullname, and validates', () => {
    const stats = { min: 0.001, max: 0.004, mean: 0.002, stddev: 0.0005, median: 0.0019, rounds: 40, ops: 500 };
    const items = parsePytestBenchmark({
      benchmarks: [
        { name: 'test_x', fullname: 'a.py::test_x', stats },
        { name: 'test_x', fullname: 'b.py::test_x', stats },
      ],
    });
    expect(items.map((i) => i.name)).toEqual(['a.py::test_x', 'b.py::test_x']);
    expect(items[0]).toMatchObject({ approx: true, samples: 40, opsPerSec: 500 });
    expect(items[0].p50).toBeCloseTo(1.9);
    expect(err(() => parsePytestBenchmark({ benchmarks: [{ name: 't', stats: { ...stats, mean: 'slow' } }] }))).toMatch(
      /benchmarks\[0\]\.stats\.mean must be a finite number/,
    );
    expect(err(() => parsePytestBenchmark({ benchmarks: [{ name: 't' }] }))).toMatch(/benchmarks\[0\]\.stats must be an object/);
  });
});

describe('CSV', () => {
  it('reads name,p50,p95,p99[,rps] in milliseconds with quoting and comments', () => {
    const items = parseBenchCsv('# exported\nname,p50_ms,p95_ms,p99_ms,rps\n"GET /a, cached",1.5,3,4.25,900\nPOST /b,10,20,30,\n');
    expect(items).toEqual([
      { name: 'GET /a, cached', p50: 1.5, p95: 3, p99: 4.25, opsPerSec: 900, samples: 1, approx: false },
      { name: 'POST /b', p50: 10, p95: 20, p99: 30, opsPerSec: 100, samples: 1, approx: false },
    ]);
    expect(parseBenchmarkResults('Name,P50,P95,P99\nx,1,2,3').format).toBe('csv');
  });

  it('rejects bad headers, ragged rows, non-numbers and unordered percentiles with line numbers', () => {
    expect(err(() => parseBenchCsv('name,p50,p99\nx,1,2'))).toMatch(/missing column\(s\): p95/);
    expect(err(() => parseBenchCsv('name,p50,p95,p99\nx,1,2'))).toMatch(/Line 2: expected 4 fields, found 3/);
    expect(err(() => parseBenchCsv('name,p50,p95,p99\nx,1,2,3\ny,1,abc,3'))).toMatch(/Line 3: p95 "abc" is not a number/);
    expect(err(() => parseBenchCsv('name,p50,p95,p99\nx,5,2,3'))).toMatch(/Line 2: percentiles must satisfy p50 <= p95 <= p99/);
    expect(err(() => parseBenchCsv('name,p50,p95,p99\nx,-1,2,3'))).toMatch(/is not a number/);
    expect(err(() => parseBenchCsv('name,p50,p95,p99\nx,1,2,3\nx,1,2,3'))).toMatch(/Duplicate benchmark name "x"/);
    expect(err(() => parseBenchCsv('name,p50,p95,p99\n'))).toMatch(/no data rows/);
    expect(err(() => parseBenchCsv('name,p50,p95,p99\n"x,1,2,3'))).toMatch(/unterminated quoted field/);
  });
});

describe('format detection and limits', () => {
  it('explains what it expected', () => {
    expect(err(() => parseBenchmarkResults('   '))).toBe('Input is empty.');
    expect(err(() => parseBenchmarkResults('{"results": [1'))).toMatch(/^Invalid JSON/);
    expect(err(() => parseBenchmarkResults('{"foo": 1}'))).toMatch(/Unrecognized JSON/);
    expect(err(() => parseBenchmarkResults('hello world'))).toMatch(/Unrecognized format/);
    expect(err(() => parseBenchmarkResults('x'.repeat(MAX_BENCH_INPUT_CHARS + 1)))).toMatch(/too large/);
    const many = 'name,p50,p95,p99\n' + Array.from({ length: 1001 }, (_, i) => `b${i},1,2,3`).join('\n');
    expect(err(() => parseBenchmarkResults(many))).toMatch(/Too many benchmarks \(1001\); the limit is 1000/);
  });
});

describe('pairing baseline and candidate', () => {
  it('pairs by name, reports unmatched names, and handles nanosecond-scale and sub-1 op/s values', () => {
    const base = parseBenchCsv('name,p50,p95,p99,rps\nfast,0.00001,0.00002,0.00004,100000000\nslow,1500,1800,2000,0.5\nold,1,2,3,10');
    const cand = parseBenchCsv('name,p50,p95,p99,rps\nslow,900,1000,1100,1\nfast,0.00001,0.00002,0.00005,90000000\nnew,1,2,3,10');
    const pair = pairBenchmarks(base, cand);
    expect(pair.metrics.map((m) => m.name)).toEqual(['fast', 'slow']);
    expect(pair.unmatchedBase).toEqual(['old']);
    expect(pair.unmatchedCand).toEqual(['new']);
    const cmp = evaluateBenchmarks(pair.metrics, 10);
    expect(cmp[0]).toMatchObject({ p99DeltaPct: 25, regressed: true });
    expect(cmp[1]).toMatchObject({ p99DeltaPct: -45, rpsSpeedup: 2, improved: true });
    expect(err(() => pairBenchmarks(base, parseBenchCsv('name,p50,p95,p99\nz,1,2,3')))).toMatch(/No benchmark names match/);
  });

  it('formats milliseconds with a readable unit', () => {
    expect(formatMs(18.4)).toBe('18.4ms');
    expect(formatMs(295)).toBe('295ms');
    expect(formatMs(2500)).toBe('2.5s');
    expect(formatMs(0.0425)).toBe('42.5µs');
    expect(formatMs(0.00000075)).toBe('0.75ns');
  });
});

describe('percentiles on their way to the gate', () => {
  it('are not rounded: +9.99% passes a 10% threshold and +10.01% does not', () => {
    const times = Array.from({ length: 200 }, (_, i) => 1 + i / 1000);
    const sample = (k: number) => parseBenchmarkResults(JSON.stringify({ results: [{ command: 'c', mean: 1.1 * k, times: times.map((x) => x * k) }] })).items;
    const regressed = (k: number) => evaluateBenchmarks(pairBenchmarks(sample(1), sample(k)).metrics, 10)[0].regressed;
    expect([regressed(1.0999), regressed(1.1001)]).toEqual([false, true]);
  });
});
