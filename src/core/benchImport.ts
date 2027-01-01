import type { BenchmarkMetric } from './perfEngine.ts';

/** Benchmark result formats the Arena can import. */
export type BenchFormat = 'hyperfine' | 'go' | 'criterion' | 'pytest-benchmark' | 'csv';

/** One benchmark from an imported file, with every time in milliseconds. */
export interface BenchSample {
  name: string;
  p50: number;
  p95: number;
  p99: number;
  /** Operations (runs, iterations, calls) per second. */
  opsPerSec: number;
  /** How many timings the percentiles come from (1 when the file has only summary statistics). */
  samples: number;
  /** True when p95/p99 are estimated from mean and standard deviation instead of measured timings. */
  approx: boolean;
  /** Set when the percentiles were computed here from `samples` timings. */
  measured?: true;
}

export interface BenchImport {
  format: BenchFormat;
  items: BenchSample[];
}

export class BenchImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BenchImportError';
  }
}

/** Largest input accepted, in characters (pytest-benchmark JSON with raw timings is often 10-20 MB). */
export const MAX_BENCH_INPUT_CHARS = 64_000_000;
/** Most benchmarks accepted from one file. */
export const MAX_BENCH_ITEMS = 1000;

function fail(msg: string): never {
  throw new BenchImportError(msg);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Linear-interpolated percentile (same as numpy's default) of an ascending array. */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function num(v: unknown, where: string, opts: { positive?: boolean } = {}): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${where} must be a finite number (got ${JSON.stringify(v) ?? String(v)}).`);
  const n = v as number;
  if (opts.positive ? n <= 0 : n < 0) fail(`${where} must be ${opts.positive ? 'greater than 0' : '0 or more'} (got ${n}).`);
  return n;
}

function str(v: unknown, where: string): string {
  if (typeof v !== 'string' || !v.trim()) fail(`${where} must be a non-empty string.`);
  return (v as string).trim();
}

/** Builds a sample from raw timings (in ms). */
function fromTimings(name: string, timesMs: number[], opsPerSec?: number): BenchSample {
  const sorted = [...timesMs].sort((a, b) => a - b);
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  return {
    name,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    opsPerSec: opsPerSec ?? 1000 / mean,
    samples: sorted.length,
    approx: false,
    measured: true,
  };
}

/**
 * Builds a sample from summary statistics (in ms). p95/p99 use a normal approximation
 * (mean + 1.645 / 2.326 standard deviations), kept between the median and the maximum when known.
 */
function fromSummary(name: string, s: { mean: number; median: number; stddev: number; max?: number }, opsPerSec?: number, samples = 1): BenchSample {
  const cap = (v: number) => Math.max(s.median, s.max !== undefined ? Math.min(s.max, v) : v);
  return {
    name,
    p50: s.median,
    p95: cap(s.mean + 1.645 * s.stddev),
    p99: cap(s.mean + 2.326 * s.stddev),
    opsPerSec: opsPerSec ?? 1000 / s.mean,
    samples,
    approx: true,
  };
}

function checkTimes(v: unknown, where: string, scaleToMs: number): number[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) fail(`${where} must be an array of numbers.`);
  const arr = v as unknown[];
  if (arr.length === 0) return undefined;
  return arr.map((t, i) => num(t, `${where}[${i}]`) * scaleToMs);
}

function uniqueNames(items: BenchSample[], format: string): BenchSample[] {
  if (items.length === 0) fail(`No benchmarks found in the ${format} input.`);
  if (items.length > MAX_BENCH_ITEMS) fail(`Too many benchmarks (${items.length}); the limit is ${MAX_BENCH_ITEMS}.`);
  const seen = new Set<string>();
  for (const it of items) {
    if (seen.has(it.name)) fail(`Duplicate benchmark name "${it.name}" in the ${format} input.`);
    seen.add(it.name);
  }
  return items;
}

const TIME_UNIT_TO_MS: Record<string, number> = { second: 1000, s: 1000, millisecond: 1, ms: 1, microsecond: 1e-3, us: 1e-3, nanosecond: 1e-6, ns: 1e-6 };

function unitScale(unit: unknown, where: string): number {
  if (unit === undefined) return 1000;
  const scale = typeof unit === 'string' ? TIME_UNIT_TO_MS[unit] : undefined;
  if (scale === undefined) fail(`${where} has unsupported time unit ${JSON.stringify(unit)}.`);
  return scale!;
}

/**
 * hyperfine `--export-json`, both layouts:
 * - 1.x: `{ results: [{ command, mean, stddev, median, min, max, times: [...] }] }` in seconds;
 * - 2.x (`schema_version: 2`): `{ results: [{ command, measurements: [{ time_wall_clock: { value, unit } }], summary }] }`.
 */
export function parseHyperfine(json: unknown): BenchSample[] {
  if (!isObj(json) || !Array.isArray(json.results)) fail('hyperfine JSON needs a top-level "results" array.');
  const metric = typeof (json as Record<string, unknown>).primary_metric === 'string' ? String((json as Record<string, unknown>).primary_metric) : 'time_wall_clock';
  if (!metric.startsWith('time_')) fail(`hyperfine primary_metric "${metric}" is not a time metric.`);
  const results = (json as { results: unknown[] }).results;
  const items = results.map((r, i) => {
    const at = `results[${i}]`;
    if (!isObj(r)) fail(`${at} must be an object.`);
    const o = r as Record<string, unknown>;
    const name = str(o.command, `${at}.command`);
    if (Array.isArray(o.measurements)) {
      if (o.measurements.length === 0) fail(`${at}.measurements is empty.`);
      const times = o.measurements.map((m, k) => {
        const where = `${at}.measurements[${k}].${metric}`;
        if (!isObj(m) || !isObj(m[metric])) fail(`${where} is missing.`);
        const v = (m as Record<string, Record<string, unknown>>)[metric];
        return num(v.value, `${where}.value`, { positive: true }) * unitScale(v.unit, where);
      });
      return fromTimings(name, times);
    }
    const times = checkTimes(o.times, `${at}.times`, 1000);
    if (times) {
      if (times.some((t) => t <= 0)) fail(`${at}.times must all be greater than 0.`);
      return fromTimings(name, times);
    }
    const mean = num(o.mean, `${at}.mean`, { positive: true }) * 1000;
    const median = o.median === undefined ? mean : num(o.median, `${at}.median`) * 1000;
    const stddev = o.stddev === undefined || o.stddev === null ? 0 : num(o.stddev, `${at}.stddev`) * 1000;
    const max = o.max === undefined ? undefined : num(o.max, `${at}.max`) * 1000;
    return fromSummary(name, { mean, median, stddev, max });
  });
  return uniqueNames(items, 'hyperfine');
}

/** pytest-benchmark `--benchmark-json`: `{ benchmarks: [{ name, fullname, stats: {...} }] }`, seconds. */
export function parsePytestBenchmark(json: unknown): BenchSample[] {
  if (!isObj(json) || !Array.isArray(json.benchmarks)) fail('pytest-benchmark JSON needs a top-level "benchmarks" array.');
  const list = (json as { benchmarks: unknown[] }).benchmarks;
  const names = list.map((b, i) => (isObj(b) ? str(b.name, `benchmarks[${i}].name`) : fail(`benchmarks[${i}] must be an object.`)));
  const once = new Set<string>();
  const dupes = new Set(names.filter((n) => once.size === once.add(n).size));
  const items = list.map((b, i) => {
    const at = `benchmarks[${i}]`;
    const o = b as Record<string, unknown>;
    const name = dupes.has(names[i]) && typeof o.fullname === 'string' && o.fullname.trim() ? o.fullname.trim() : names[i];
    if (!isObj(o.stats)) fail(`${at}.stats must be an object.`);
    const s = o.stats as Record<string, unknown>;
    const ops = s.ops === undefined ? undefined : num(s.ops, `${at}.stats.ops`, { positive: true });
    const times = checkTimes(s.data, `${at}.stats.data`, 1000);
    if (times) {
      if (times.some((t) => t <= 0)) fail(`${at}.stats.data must all be greater than 0.`);
      return fromTimings(name, times, ops);
    }
    const mean = num(s.mean, `${at}.stats.mean`, { positive: true }) * 1000;
    const median = num(s.median, `${at}.stats.median`) * 1000;
    const stddev = num(s.stddev, `${at}.stats.stddev`) * 1000;
    const max = s.max === undefined ? undefined : num(s.max, `${at}.stats.max`) * 1000;
    const rounds = s.rounds === undefined ? 1 : Math.max(1, Math.round(num(s.rounds, `${at}.stats.rounds`)));
    return fromSummary(name, { mean, median, stddev, max }, ops, rounds);
  });
  return uniqueNames(items, 'pytest-benchmark');
}

const CRITERION_KEYS = ['mean', 'median', 'std_dev'] as const;

function isCriterionEstimates(v: unknown): v is Record<string, unknown> {
  return isObj(v) && isObj(v.mean) && 'point_estimate' in v.mean;
}

function criterionSample(name: string, est: Record<string, unknown>, at: string): BenchSample {
  const get = (k: (typeof CRITERION_KEYS)[number], positive = false) => {
    const e = est[k];
    if (!isObj(e)) fail(`${at}.${k} must be an object with "point_estimate".`);
    return num((e as Record<string, unknown>).point_estimate, `${at}.${k}.point_estimate`, { positive }) / 1e6;
  };
  const mean = get('mean', true);
  return fromSummary(name, { mean, median: get('median'), stddev: get('std_dev') });
}

/**
 * criterion `target/criterion/<bench>/new/estimates.json` (nanoseconds). A single file becomes one
 * benchmark named "criterion"; an object mapping bench names to estimates imports several.
 */
export function parseCriterion(json: unknown, singleName = 'criterion'): BenchSample[] {
  if (isCriterionEstimates(json)) return [criterionSample(singleName, json, 'estimates')];
  if (!isObj(json) || Object.keys(json).length === 0) fail('criterion input must be an estimates.json object or a map of bench name to estimates.json.');
  const items = Object.entries(json as Record<string, unknown>).map(([name, est]) => {
    if (!isCriterionEstimates(est)) fail(`"${name}" is not a criterion estimates.json object (needs mean.point_estimate).`);
    return criterionSample(name.trim() || fail('Benchmark names must not be empty.'), est as Record<string, unknown>, `"${name}"`);
  });
  return uniqueNames(items, 'criterion');
}

const GO_LINE = /^(Benchmark\S*)\s+(\d+)\s+(\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s+ns\/op\b/;

/**
 * `go test -bench` text output. Repeated runs of the same benchmark (`-count=N`) are pooled into
 * one distribution. The `-GOMAXPROCS` suffix (e.g. `-8`) is dropped so runs on different machines match,
 * but only when every line has the same one: Go leaves it out when GOMAXPROCS is 1, and then a number
 * at the end belongs to the name (`BenchmarkX/size-1024`); with `-cpu 1,2` the suffixes tell runs apart.
 * With `./...`, benchmarks of the same name in several packages get their package in front.
 */
export function parseGoBench(text: string): BenchSample[] {
  const runs = new Map<string, { pkg: string; name: string; times: number[] }>();
  let pkg = '';
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (line.startsWith('pkg: ')) pkg = line.slice(5).trim();
    if (!line.startsWith('Benchmark')) return;
    // `go test -v` prints the bare name before the result line.
    if (!/\s/.test(line)) return;
    const m = GO_LINE.exec(line);
    if (!m) fail(`Line ${i + 1}: expected "BenchmarkName-N <iterations> <value> ns/op", got "${line.slice(0, 80)}".`);
    const name = m![1];
    const nsPerOp = Number(m![3]);
    if (!(nsPerOp > 0) || !Number.isFinite(nsPerOp)) fail(`Line ${i + 1}: ns/op must be greater than 0.`);
    if (Number(m![2]) <= 0) fail(`Line ${i + 1}: iteration count must be greater than 0.`);
    const key = `${pkg}\n${name}`;
    const run = runs.get(key) ?? { pkg, name, times: [] };
    run.times.push(nsPerOp / 1e6);
    runs.set(key, run);
  });
  if (runs.size === 0) fail('No "BenchmarkXxx  N  T ns/op" lines found in the Go benchmark output.');
  const all = [...runs.values()];
  const suffixes = new Set(all.map((r) => /-\d+$/.exec(r.name)?.[0] ?? ''));
  const cut = suffixes.size === 1 ? [...suffixes][0].length : 0;
  const packages = new Map<string, number>();
  for (const r of all) packages.set(r.name, (packages.get(r.name) ?? 0) + 1);
  return uniqueNames(all.map((r) => fromTimings(`${packages.get(r.name)! > 1 && r.pkg ? `${r.pkg}.` : ''}${r.name.slice(0, r.name.length - cut)}`, r.times)), 'go');
}

function splitCsvLine(line: string, lineNo: number): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"' && cur.trim() === '') {
      quoted = true;
      cur = '';
    } else if (c === ',') {
      out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  if (quoted) fail(`Line ${lineNo}: unterminated quoted field.`);
  out.push(cur.trim());
  return out;
}

/**
 * Simple CSV with a header row. Required columns: `name`, `p50`, `p95`, `p99` (milliseconds; `p50_ms`
 * etc. also accepted). Optional throughput column: `rps`, `ops`, `ops_per_sec` or `throughput`.
 */
export function parseBenchCsv(text: string): BenchSample[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const rows = lines.map((l, i) => ({ l, n: i + 1 })).filter((r) => r.l.trim() !== '' && !r.l.trim().startsWith('#'));
  if (rows.length === 0) fail('CSV is empty.');
  const header = splitCsvLine(rows[0].l, rows[0].n).map((h) => h.toLowerCase().replace(/^\ufeff/, '').replace(/_ms$/, ''));
  const col = (names: string[]) => header.findIndex((h) => names.includes(h));
  const iName = col(['name', 'benchmark']);
  const iP = [col(['p50']), col(['p95']), col(['p99'])];
  const iOps = col(['rps', 'ops', 'ops_per_sec', 'throughput']);
  const missing = [iName < 0 ? 'name' : '', iP[0] < 0 ? 'p50' : '', iP[1] < 0 ? 'p95' : '', iP[2] < 0 ? 'p99' : ''].filter(Boolean);
  if (missing.length) fail(`CSV header is missing column(s): ${missing.join(', ')}. Expected "name,p50,p95,p99[,rps]" (times in ms).`);
  if (rows.length === 1) fail('CSV has a header but no data rows.');
  const numCell = (cell: string, what: string, lineNo: number) => {
    if (!/^[+]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.test(cell)) fail(`Line ${lineNo}: ${what} "${cell}" is not a number.`);
    return Number(cell);
  };
  const items = rows.slice(1).map(({ l, n }) => {
    const cells = splitCsvLine(l, n);
    if (cells.length !== header.length) fail(`Line ${n}: expected ${header.length} fields, found ${cells.length}.`);
    const name = cells[iName];
    if (!name) fail(`Line ${n}: name is empty.`);
    const [p50, p95, p99] = iP.map((idx, k) => numCell(cells[idx], ['p50', 'p95', 'p99'][k], n));
    if (p50 <= 0) fail(`Line ${n}: p50 must be greater than 0.`);
    if (!(p50 <= p95 && p95 <= p99)) fail(`Line ${n}: percentiles must satisfy p50 <= p95 <= p99 (got ${p50}, ${p95}, ${p99}).`);
    const opsPerSec = iOps >= 0 && cells[iOps] !== '' ? numCell(cells[iOps], 'throughput', n) : 1000 / p50;
    if (!(opsPerSec > 0)) fail(`Line ${n}: throughput must be greater than 0.`);
    return { name, p50, p95, p99, opsPerSec, samples: 1, approx: false };
  });
  return uniqueNames(items, 'CSV');
}

/** Detects the format of a pasted or uploaded benchmark result and parses it. */
export function parseBenchmarkResults(text: string, opts: { criterionName?: string } = {}): BenchImport {
  if (text.length > MAX_BENCH_INPUT_CHARS) fail(`Input is too large (${(text.length / 1e6).toFixed(1)} MB); the limit is ${MAX_BENCH_INPUT_CHARS / 1e6} MB.`);
  const t = text.replace(/^\ufeff/, '').trim();
  if (!t) fail('Input is empty.');
  if (t.startsWith('{') || t.startsWith('[')) {
    let json: unknown;
    try {
      json = JSON.parse(t);
    } catch (e) {
      fail(`Invalid JSON: ${(e as Error).message}`);
    }
    if (isObj(json) && Array.isArray(json.results)) return { format: 'hyperfine', items: parseHyperfine(json) };
    if (isObj(json) && Array.isArray(json.benchmarks)) return { format: 'pytest-benchmark', items: parsePytestBenchmark(json) };
    if (isCriterionEstimates(json) || (isObj(json) && Object.values(json).some(isCriterionEstimates))) {
      return { format: 'criterion', items: parseCriterion(json, opts.criterionName) };
    }
    fail('Unrecognized JSON: expected hyperfine ("results"), pytest-benchmark ("benchmarks") or criterion estimates.json ("mean.point_estimate").');
  }
  if (/^\s*Benchmark\S*\s+\d+\s/m.test(t)) return { format: 'go', items: parseGoBench(t) };
  const first = t.split('\n', 1)[0].toLowerCase();
  if (first.includes(',')) return { format: 'csv', items: parseBenchCsv(t) };
  return fail('Unrecognized format. Supported: hyperfine JSON, go test -bench text, criterion estimates.json, pytest-benchmark JSON, CSV (name,p50,p95,p99[,rps]).');
}

export interface BenchPairing {
  metrics: BenchmarkMetric[];
  /** Per metric: true when either side's p95/p99 came from a normal approximation. */
  approx: boolean[];
  unmatchedBase: string[];
  unmatchedCand: string[];
}

/** Below this many timings the 99th percentile is practically the slowest one. */
const MIN_P99_SAMPLES = 100;

/** For the throughput shown on the page. Percentiles stay exact, because the gate compares them. */
const round = (v: number) => Number(v.toPrecision(4));

/** Pairs baseline and candidate benchmarks by name into comparator rows. */
export function pairBenchmarks(base: BenchSample[], cand: BenchSample[]): BenchPairing {
  const candBy = new Map(cand.map((c) => [c.name, c]));
  const baseNames = new Set(base.map((b) => b.name));
  const metrics: BenchmarkMetric[] = [];
  const approx: boolean[] = [];
  for (const b of base) {
    const c = candBy.get(b.name);
    if (!c) continue;
    const fewest = Math.min(...[b, c].map((x) => (x.measured ? x.samples : Infinity)));
    metrics.push({
      id: `imp_${metrics.length}`,
      name: b.name,
      baseP50: b.p50,
      baseP95: b.p95,
      baseP99: b.p99,
      baseRps: round(b.opsPerSec),
      candP50: c.p50,
      candP95: c.p95,
      candP99: c.p99,
      candRps: round(c.opsPerSec),
      ...(fewest < MIN_P99_SAMPLES ? { fewSamples: fewest } : {}),
    });
    approx.push(b.approx || c.approx);
  }
  const unmatchedBase = base.filter((b) => !candBy.has(b.name)).map((b) => b.name);
  const unmatchedCand = cand.filter((c) => !baseNames.has(c.name)).map((c) => c.name);
  if (metrics.length === 0) {
    fail(
      `No benchmark names match between baseline (${base.slice(0, 3).map((b) => `"${b.name}"`).join(', ')}${base.length > 3 ? ', ...' : ''}) and candidate (${cand
        .slice(0, 3)
        .map((c) => `"${c.name}"`)
        .join(', ')}${cand.length > 3 ? ', ...' : ''}).`,
    );
  }
  return { metrics, approx, unmatchedBase, unmatchedCand };
}

/** Formats a millisecond value with a unit that keeps it readable (ns, µs, ms, s). */
export function formatMs(ms: number): string {
  const fmt = (v: number) => String(Number(v.toPrecision(3)));
  if (ms >= 1000) return `${fmt(ms / 1000)}s`;
  if (ms >= 1) return `${Number(ms.toFixed(2))}ms`;
  if (ms >= 0.001) return `${fmt(ms * 1000)}µs`;
  return `${fmt(ms * 1e6)}ns`;
}
