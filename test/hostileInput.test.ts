import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import * as bench from '../src/core/benchImport.ts';
import * as engine from '../src/core/perfEngine.ts';

const { parseGoBench, parsePytestBenchmark, pairBenchmarks, parseBenchmarkResults } = bench;
const { DEMO_BENCHMARKS, evaluateBenchmarks, extractFilterColumn, formatBenchmarkPrComment, parseGithubActionsWorkflow, parseSqlExplainJson } = engine;

const plan = (p: Record<string, unknown>, extra: Record<string, unknown> = {}) => parseSqlExplainJson(JSON.stringify([{ Plan: p, ...extra }]));
const seq = (over: Record<string, unknown>) => plan({ 'Node Type': 'Seq Scan', 'Relation Name': 'orders', 'Plan Rows': 9000, 'Actual Rows': 9000, 'Actual Loops': 1, 'Actual Total Time': 5, ...over });

describe('benchmark gate', () => {
  it('compares the exact change with the threshold, not the rounded one', () => {
    const [r] = evaluateBenchmarks([{ ...DEMO_BENCHMARKS[0], baseP99: 100, candP99: 110.04 }], 10);
    expect(r.p99DeltaPct).toBe(10);
    expect(r.regressed).toBe(true);
  });

  it('keeps Go sub-benchmarks apart when their names end in a number', () => {
    const one = parseGoBench('BenchmarkX/size-1024 \t 100\t 10 ns/op\nBenchmarkX/size-2048 \t 100\t 20 ns/op');
    expect(one.map((i) => i.name)).toEqual(['BenchmarkX/size-1024', 'BenchmarkX/size-2048']);
    const cpus = parseGoBench('BenchmarkX \t 100\t 10 ns/op\nBenchmarkX-2 \t 100\t 20 ns/op');
    expect(cpus.map((i) => i.name)).toEqual(['BenchmarkX', 'BenchmarkX-2']);
    const many = parseGoBench('BenchmarkX/size-1024-8 \t 100\t 10 ns/op\nBenchmarkX/size-2048-8 \t 100\t 20 ns/op');
    expect(many.map((i) => i.name)).toEqual(['BenchmarkX/size-1024', 'BenchmarkX/size-2048']);
  });

  it('says when a p99 rests on too few timings to be more than the slowest run', () => {
    const go = parseGoBench('BenchmarkX-8 \t 100\t 10 ns/op');
    const pair = pairBenchmarks(go, go);
    expect(pair.metrics[0].fewSamples).toBe(1);
    expect(formatBenchmarkPrComment(pair.metrics, evaluateBenchmarks(pair.metrics), 10)).toMatch(/p99 from only 1 timing/);
    const csv = parseBenchmarkResults('name,p50,p95,p99\na,1,2,3').items;
    expect(pairBenchmarks(csv, csv).metrics[0].fewSamples).toBeUndefined();
  });

  it('refuses a huge benchmark list quickly', () => {
    const benchmarks = Array.from({ length: 120_000 }, (_, i) => ({ name: `t${i}`, stats: { mean: 1, median: 1, stddev: 0 } }));
    const t = performance.now();
    expect(() => parsePytestBenchmark({ benchmarks })).toThrow(/Too many/);
    expect(performance.now() - t).toBeLessThan(1500);
  });

  it('writes well-formed SVG whatever the benchmark is called', () => {
    const items = [{ ...DEMO_BENCHMARKS[0], name: '</text><script>x</script>&"\u0000\u001b\ud800' }];
    const svg = engine.buildBenchmarkSvg(items, evaluateBenchmarks(items), 'ops/s');
    expect(svg).not.toContain('<script');
    // eslint-disable-next-line no-control-regex
    expect(svg).not.toMatch(/[\u0000-\u0008\u000b-\u001f\ud800-\udfff]/);
  });
});

describe('SQL index hints', () => {
  it('quotes identifiers, so a plan cannot smuggle in SQL and mixed case works', () => {
    expect(seq({ 'Relation Name': 'x (a); DROP TABLE users; --', Filter: '(org_id = 1)' }).indexHints).toEqual([
      'CREATE INDEX CONCURRENTLY "idx_x (a); DROP TABLE users; --_org_id" ON "x (a); DROP TABLE users; --" (org_id);',
    ]);
    expect(seq({ 'Relation Name': 'user', Schema: 'Shop', Filter: '("orgId" = 1)' }).indexHints).toEqual(['CREATE INDEX CONCURRENTLY "idx_user_orgId" ON "Shop"."user" ("orgId");']);
    expect(seq({ 'Relation Name': 'a"b', Filter: '(c = 1)' }).indexHints[0]).toContain('ON "a""b" (c)');
  });

  it('proposes no index a filter could not use', () => {
    for (const f of ["(lower(email) = 'x'::text)", '(status <> 3)', "((a = 1) OR (b = 2))", "(lower(x) = 'y = z'::text)"]) expect(extractFilterColumn(f), f).toBeUndefined();
    expect(extractFilterColumn('(o.org_id = 42)')).toBe('org_id');
    expect(extractFilterColumn("((name)::character varying(20) = 'x'::text)")).toBe('name');
  });

  it('stays fast on a hostile filter', () => {
    const t = performance.now();
    extractFilterColumn(`a::${' '.repeat(60_000)}`);
    extractFilterColumn('a'.repeat(100_000));
    expect(performance.now() - t).toBeLessThan(500);
  });
});

describe('SQL plan numbers', () => {
  it('does not present estimates as measurements when the plan has no ANALYZE data', () => {
    const r = plan({ 'Node Type': 'Seq Scan', 'Relation Name': 'orders', 'Plan Rows': 9000, 'Total Cost': 10, Filter: '(a = 1)' });
    expect(r.analyzed).toBe(false);
    expect(r.nodes[0]).toMatchObject({ actualRows: null, actualTimeMs: null, driftRatio: null });
    expect(r.nodes[0].warning).toBeUndefined();
  });

  it('reports Execution Time, loops and total rows', () => {
    const r = plan({ 'Node Type': 'Nested Loop', 'Plan Rows': 1, 'Actual Rows': 1, 'Actual Loops': 1, 'Actual Total Time': 9, Plans: [{ 'Node Type': 'Index Scan', 'Plan Rows': 2, 'Actual Rows': 2, 'Actual Loops': 500, 'Actual Total Time': 0.01 }] }, { 'Execution Time': 12.5 });
    expect(r.totalTimeMs).toBe(12.5);
    expect(r.nodes[1]).toMatchObject({ loops: 500, totalRows: 1000 });
  });

  it('does not call a node that never ran, or was cut short by LIMIT, a bad estimate', () => {
    expect(seq({ 'Actual Rows': 0, 'Actual Loops': 0 }).nodes[0].warning).toBeUndefined();
    const r = plan({ 'Node Type': 'Limit', 'Plan Rows': 10, 'Actual Rows': 10, 'Actual Loops': 1, Plans: [{ 'Node Type': 'Index Scan', 'Relation Name': 'o', 'Plan Rows': 90000, 'Actual Rows': 10, 'Actual Loops': 1 }] });
    expect(r.driftAlerts).toEqual([]);
    expect(seq({ 'Plan Rows': 100000, 'Actual Rows': 40 }).nodes[0]).toMatchObject({ driftRatio: 0.0004 });
  });

  it('reads psql output with its header and "+" line ends, and rejects JSON without a plan', () => {
    const psql = '                QUERY PLAN\n------------------------------\n [                           +\n   {                         +\n     "Plan": {               +\n       "Node Type": "Result",+\n       "Plan Rows": 1        +\n     }                       +\n   }                         +\n ]\n(1 row)\n';
    expect(parseSqlExplainJson(psql).nodes[0].nodeType).toBe('Result');
    for (const bad of ['[]', '{}', 'null', '[{"Plan":"x"}]']) expect(() => parseSqlExplainJson(bad), bad).toThrow(/Plan/);
  });
});

describe('GitHub Actions import', () => {
  const names = (y: string) => parseGithubActionsWorkflow(y).map((s) => s.name);

  it('reads step lists that are not indented, four-space files and trailing comments', () => {
    expect(names('jobs: # all\n  build: # main\n    steps:\n    - uses: actions/checkout@v4\n    - name: T\n      run: npm test')).toEqual(['actions/checkout@v4', 'T']);
    expect(names('jobs:\n    build:\n        needs: x\n        steps:\n            - run: npm ci\n    x:\n        steps:\n            - run: echo')).toEqual(['npm ci', 'echo']);
  });

  it('classifies by command words, not by parts of words or by "with" values', () => {
    const s = parseGithubActionsWorkflow('jobs:\n  b:\n    steps:\n      - run: ./deploy.sh image@latest\n      - uses: actions/upload-artifact@v4\n        with:\n          name: test-results\n      - run: yarn install --immutable');
    expect(s.map((x) => x.durationSec)).toEqual([22, 22, 78]);
  });

  it('does not report a cache miss for a job that sets up a cache', () => {
    const y = (cache: string) => `jobs:\n  b:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 24\n${cache}      - run: npm ci`;
    const cached = parseGithubActionsWorkflow(y('          cache: npm\n'))[1];
    expect(cached).toMatchObject({ cacheHit: true, durationSec: 27 });
    expect(parseGithubActionsWorkflow(y('          cache: false\n'))[1].cacheHit).toBe(false);
  });
});

describe('gate command', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perf-xray-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = (n: string, t: string) => {
    writeFileSync(join(dir, n), t);
    return join(dir, n);
  };
  it('exits 0 on pass, 1 on regression, 2 on bad input', async () => {
    const { runGate } = await import('../src/cli/gate.ts');
    const a = file('a.csv', 'name,p50,p95,p99\nq,1,2,10');
    const b = file('b.csv', 'name,p50,p95,p99\nq,1,2,12\nnew,1,1,1');
    const run = (args: string[]) => {
      const out: string[] = [];
      return { code: runGate(args, (s) => out.push(s)), text: out.join('\n') };
    };
    expect(run([a, a]).code).toBe(0);
    expect(run([a, b])).toMatchObject({ code: 1, text: expect.stringContaining('REGRESSION') });
    expect(run([a, b]).text).toContain('Not compared: new (candidate only)');
    expect(run([a, b, '--threshold', '25']).code).toBe(0);
    for (const bad of [[a], [a, join(dir, 'nope')], [a, b, '--threshold', 'x'], [a, b, '--wat'], [file('e.csv', ''), a]]) expect(run(bad).code, bad.join(' ')).toBe(2);
  });
});
