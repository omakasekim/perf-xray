import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseGoBench } from '../src/core/benchImport.ts';
import { extractFilterColumn, parseGithubActionsWorkflow, parseSqlExplainJson } from '../src/core/perfEngine.ts';

type Plan = Record<string, unknown>;
const node = (type: string, planRows: number, actualRows: number, more: Plan = {}): Plan => ({ 'Node Type': type, 'Plan Rows': planRows, 'Actual Rows': actualRows, 'Actual Loops': 1, ...more });
const explain = (plan: Plan) => parseSqlExplainJson(JSON.stringify([{ Plan: plan }]));
const scan = (filter: string, rows: number, removed: number) => node('Seq Scan', rows, rows, { 'Relation Name': 't', Filter: filter, 'Rows Removed by Filter': removed });
const hint = (filter: string, rows = 10, removed = 49_990) => explain(scan(filter, rows, removed)).indexHints[0];

// The plan shapes and filter texts below are those of PostgreSQL 16.
describe('index hints', () => {
  it('are not given where a plain index does not serve the filter', () => {
    for (const filter of [
      "(name ~~ '%99%'::text)", "(name ~~ '_9%'::text)", '(name ~~ $1)', '(a = b)', '(t.a = t.b)', '(a = (b + 1))',
      "(r <@ '[5,500)'::int4range)", "(r << '[500,501)'::int4range)", "((p <-> '(0,0)'::point) < '5'::double precision)",
      "(p <-> '(0,0)'::point) < 5", "(((d ->> 'k'::text))::integer = 5)",
    ]) expect(hint(filter), filter).toBeUndefined();
  });

  it('are given where it does', () => {
    const on = (column: string) => `CREATE INDEX CONCURRENTLY idx_t_${column.split(' ')[0]} ON t (${column});`;
    expect(hint("(org = ANY ('{1,2}'::integer[]))")).toBe(on('org'));
    expect(hint("(org = '-5'::integer)")).toBe(on('org'));
    expect(hint('(name = CURRENT_USER)')).toBe(on('name'));
    expect(hint('((x.org = o.id) AND (x.b = x.a))')).toBe(on('org'));
    expect(hint("(ts > (now() - '00:30:00'::interval))")).toBe(on('ts'));
    // Without this operator class an index serves LIKE only in the C locale.
    expect(hint("(name ~~ 'n99%'::text)")).toBe(on('name text_pattern_ops'));
    expect(extractFilterColumn("((name ~~ 'a%'::text) AND (org = 5))")).toBe('org');
  });

  it('are not given when the filter keeps most of the table', () => {
    expect(hint("(status = 'x'::text)", 49_000, 1000)).toBeUndefined();
    expect(hint("(status = 'x'::text)", 1000, 49_000)).toBeDefined();
    expect(explain(scan("(status = 'x'::text)", 49_000, 1000)).driftAlerts[0].warning).toMatch(/^Full Sequential Scan reading 50,000 rows/);
  });
});

describe('row estimates', () => {
  const drift = (plan: Plan) => explain(plan).driftAlerts.filter((n) => n.warning!.startsWith('Row-estimate')).map((n) => n.nodeType);
  const under = (type: string, more: Plan, ...plans: Plan[]) => node(type, 10, 10, { ...more, Plans: plans });
  const short = (more: Plan = {}) => node('Index Scan', 50_000, 1, more);

  it('of a combined bitmap are not judged: PostgreSQL always reports 0 rows there', () => {
    expect(drift(under('Bitmap Heap Scan', {}, node('BitmapOr', 2076, 0), node('BitmapAnd', 900, 0)))).toEqual([]);
  });

  it('are not judged where EXISTS or a join stops the scan early', () => {
    expect(drift(under('Result', {}, short({ 'Parent Relationship': 'InitPlan' })))).toEqual([]);
    expect(drift(under('Seq Scan', {}, short({ 'Parent Relationship': 'SubPlan' })))).toEqual([]);
    expect(drift(under('Nested Loop', { 'Join Type': 'Semi' }, short({ 'Parent Relationship': 'Inner' })))).toEqual([]);
    expect(drift(under('Nested Loop', { 'Join Type': 'Semi' }, short({ 'Parent Relationship': 'Outer' })))).toEqual(['Index Scan']);
    expect(drift(under('Merge Join', {}, short()))).toEqual([]);
  });

  it('below LIMIT are judged when a sort or a hash in between reads everything', () => {
    expect(drift(under('Limit', {}, short()))).toEqual([]);
    expect(drift(under('Limit', {}, under('Sort', {}, short())))).toEqual(['Index Scan']);
    expect(drift(under('Limit', {}, under('Hash Join', {}, short(), under('Hash', {}, node('Seq Scan', 50_000, 1)))))).toEqual(['Seq Scan']);
    expect(drift(under('Limit', {}, under('Aggregate', { Strategy: 'Sorted' }, short())))).toEqual([]);
    expect(drift(under('Limit', {}, under('Aggregate', { Strategy: 'Hashed' }, short())))).toEqual(['Index Scan']);
  });
});

it('the gate also runs through a linked folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perf-xray-'));
  try {
    symlinkSync(process.cwd(), join(dir, 'link'));
    writeFileSync(join(dir, 'a.csv'), 'name,p50,p95,p99\nx,1,2,3\n');
    writeFileSync(join(dir, 'b.csv'), 'name,p50,p95,p99\nx,1,2,30\n');
    const run = spawnSync(process.execPath, [join(dir, 'link/src/cli/gate.ts'), join(dir, 'a.csv'), join(dir, 'b.csv')], { encoding: 'utf8' });
    expect(run.stdout).toContain('REGRESSION');
    expect(run.status).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('Go benchmarks of the same name in two packages stay apart', () => {
  const out = 'pkg: x/a\nBenchmarkP-4 \t 2000 \t 0.5 ns/op\nBenchmarkOnly-4 \t 10 \t 7 ns/op\nPASS\npkg: x/b\nBenchmarkP-4 \t 2000 \t 2000 ns/op\nBenchmarkP-4 \t 2000 \t 2100 ns/op\n';
  expect(parseGoBench(out).map((b) => [b.name, b.samples])).toEqual([['x/a.BenchmarkP', 1], ['BenchmarkOnly', 1], ['x/b.BenchmarkP', 2]]);
});

it('a comment after a workflow step is not part of its name', () => {
  const yaml = 'jobs:\n  a:\n    steps:\n      - name: "Build it" # fast\n        run: make\n      - run: echo $- # options\n      - name: \'C# tests\'\n        run: x\n';
  expect(parseGithubActionsWorkflow(yaml).map((s) => s.name)).toEqual(['Build it', 'echo $-', 'C# tests']);
});
