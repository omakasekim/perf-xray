import { formatMs } from './benchImport.ts';

export interface CiStep {
  id: string;
  stage: string;
  name: string;
  startSec: number;
  durationSec: number;
  cacheHit: boolean;
  criticalPath: boolean;
  /** Ids of the steps that must finish before this one starts (the pipeline's dependency DAG). */
  deps: string[];
  parallelizable?: boolean;
  optimizationHint?: string;
}

export interface CiPipelinePreset {
  id: string;
  name: string;
  steps: CiStep[];
}

/** Duration a cache-miss step is assumed to take once its cache is warm: 35% of the cold time, at least 8 s. */
export const warmCacheSec = (coldSec: number) => Math.max(8, Math.round(coldSec * 0.35));

/**
 * Schedules steps over their dependency DAG: each step starts when every step in `deps` has finished
 * (unknown ids and cycles are ignored). The critical path is traced back from the step that ends last,
 * through the dependency that finished last at each hop.
 */
export function scheduleCiDag(steps: CiStep[], depsOf: (s: CiStep) => string[] = (s) => s.deps): CiStep[] {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const start = new Map<string, number>();
  const via = new Map<string, string | null>();
  const visiting = new Set<string>();
  const endOf = (id: string): number => {
    const s = byId.get(id)!;
    if (!start.has(id)) {
      visiting.add(id);
      let t = 0;
      let from: string | null = null;
      for (const d of depsOf(s)) {
        if (!byId.has(d) || visiting.has(d)) continue;
        const e = endOf(d);
        if (e > t) {
          t = e;
          from = d;
        }
      }
      visiting.delete(id);
      start.set(id, t);
      via.set(id, from);
    }
    return start.get(id)! + s.durationSec;
  };
  let last: string | null = null;
  let lastEnd = -1;
  for (const s of steps) {
    const e = endOf(s.id);
    if (e > lastEnd) {
      lastEnd = e;
      last = s.id;
    }
  }
  const critical = new Set<string>();
  for (let cur = last; cur && !critical.has(cur); cur = via.get(cur) ?? null) critical.add(cur);
  return steps.map((s) => ({ ...s, startSec: start.get(s.id) ?? 0, criticalPath: critical.has(s.id) }));
}

/**
 * Dependencies after the "parallel" optimization: checks marked `parallelizable` (tests, lint, type
 * checks) stop waiting for one another and start as soon as the non-parallelizable work they sit behind
 * (checkout, install, build) is done, as if each ran in its own job. A non-parallelizable step still
 * waits for every check in the run of checks right before it.
 */
export function parallelDeps(steps: CiStep[]): (s: CiStep) => string[] {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const hoist = (ids: string[], seen: Set<string>): string[] =>
    ids.flatMap((d) => {
      const dep = byId.get(d);
      if (!dep || seen.has(d)) return dep ? [] : [d];
      seen.add(d);
      return dep.parallelizable ? hoist(dep.deps, seen) : [d];
    });
  const collect = (ids: string[], seen: Set<string>): string[] =>
    ids.flatMap((d) => {
      const dep = byId.get(d);
      if (!dep || seen.has(d)) return dep ? [] : [d];
      seen.add(d);
      return dep.parallelizable ? [d, ...collect(dep.deps, seen)] : [d];
    });
  return (s) => [...new Set(s.parallelizable ? hoist(s.deps, new Set()) : collect(s.deps, new Set()))];
}

/**
 * Analyzes a pipeline. With `applyOptimizations`, every cache-miss step gets its warm-cache duration
 * and independent checks run in parallel (see `parallelDeps`); the schedule and critical path are then
 * recomputed over the dependency DAG.
 */
export function analyzeCiPipeline(steps: CiStep[], applyOptimizations = false) {
  const raw = scheduleCiDag(steps);
  const adjusted = applyOptimizations
    ? scheduleCiDag(
        steps.map((s) => (s.cacheHit ? s : { ...s, durationSec: Math.min(s.durationSec, warmCacheSec(s.durationSec)), cacheHit: true })),
        parallelDeps(steps),
      )
    : raw;

  const wall = (list: CiStep[]) => list.reduce((max, s) => Math.max(max, s.startSec + s.durationSec), 1);
  const totalWallSec = wall(adjusted);
  const rawWallSec = wall(raw);
  const cacheMisses = steps.filter((s) => !s.cacheHit).length;
  const criticalSec = adjusted.filter((s) => s.criticalPath).reduce((a, s) => a + s.durationSec, 0);

  return {
    steps: adjusted,
    totalWallSec,
    rawWallSec,
    savedSec: Math.max(0, rawWallSec - totalWallSec),
    cacheMisses,
    criticalSec,
  };
}

export const CI_PRESETS: CiPipelinePreset[] = [
  {
    id: 'monorepo-ci',
    name: 'Monorepo Fullstack CI',
    steps: [
      { id: 'c1', deps: [], stage: 'Setup', name: 'Checkout + Setup Node', startSec: 0, durationSec: 18, cacheHit: true, criticalPath: true },
      { id: 'c2', deps: ['c1'], stage: 'Install', name: 'npm ci (lockfile cache miss)', startSec: 18, durationSec: 94, cacheHit: false, criticalPath: true, optimizationHint: 'Enable npm/pnpm store caching keyed on lockfile hash (~62s saved).' },
      { id: 'c3', deps: ['c2'], stage: 'Verify', name: 'TypeScript tsc --noEmit', startSec: 112, durationSec: 46, cacheHit: true, criticalPath: false, parallelizable: true },
      { id: 'c4', deps: ['c2'], stage: 'Verify', name: 'Vitest Unit + Integration Suite', startSec: 112, durationSec: 78, cacheHit: true, criticalPath: true, optimizationHint: 'Shard Vitest across 4 runners (--shard=1/4) to cut wall time by 65%.' },
      { id: 'c5', deps: ['c3', 'c4'], stage: 'Build', name: 'Docker Multi-Stage Image Build', startSec: 190, durationSec: 132, cacheHit: false, criticalPath: true, optimizationHint: 'Mount BuildKit cache (type=cache) & separate deps layer.' },
      { id: 'c6', deps: ['c5'], stage: 'E2E', name: 'Playwright Chromium Smoke', startSec: 322, durationSec: 88, cacheHit: true, criticalPath: true, parallelizable: true, optimizationHint: 'Run against preview artifact in parallel with Docker push.' },
      { id: 'c7', deps: ['c6'], stage: 'Deploy', name: 'Upload & Deploy Pages', startSec: 410, durationSec: 26, cacheHit: true, criticalPath: true },
    ],
  },
  {
    id: 'rust-wasm',
    name: 'Rust + WASM Release Pipeline',
    steps: [
      { id: 'r1', deps: [], stage: 'Setup', name: 'Rustup + wasm32 Target', startSec: 0, durationSec: 24, cacheHit: true, criticalPath: true },
      { id: 'r2', deps: ['r1'], stage: 'Compile', name: 'cargo build --release (cold sccache)', startSec: 24, durationSec: 168, cacheHit: false, criticalPath: true, optimizationHint: 'Enable Swatinem/rust-cache or sccache to cut cold build to ~45s.' },
      { id: 'r3', deps: ['r2'], stage: 'Test', name: 'cargo nextest run', startSec: 192, durationSec: 52, cacheHit: true, criticalPath: true },
      { id: 'r4', deps: ['r2'], stage: 'WASM', name: 'wasm-opt -O3 + gzip', startSec: 192, durationSec: 34, cacheHit: true, criticalPath: false, parallelizable: true },
      { id: 'r5', deps: ['r3', 'r4'], stage: 'Publish', name: 'Sign Checksums & Release', startSec: 244, durationSec: 20, cacheHit: true, criticalPath: true },
    ],
  },
];

export interface SqlPlanNode {
  id: string;
  parentId: string | null;
  nodeType: string;
  relation?: string;
  planRows: number;
  /** Rows per loop; null when the plan was made without ANALYZE. */
  actualRows: number | null;
  /** How often the node ran (0: never executed). */
  loops: number;
  /** Rows over all loops. */
  totalRows: number | null;
  totalCost: number;
  /** Time per loop, as PostgreSQL reports it. */
  actualTimeMs: number | null;
  driftRatio: number | null;
  warning?: string;
  indexHint?: string;
  depth: number;
}

export interface SqlPlanResult {
  nodes: SqlPlanNode[];
  /** False for a plan without ANALYZE: it holds only the planner's estimates. */
  analyzed: boolean;
  /** `Execution Time` when the plan has it, else the root node's time; null without ANALYZE. */
  totalTimeMs: number | null;
  driftAlerts: SqlPlanNode[];
  indexHints: string[];
}

/** A column that an index could serve, and whether the filter is a LIKE pattern with a fixed beginning. */
export interface IndexCandidate {
  column: string;
  prefixPattern: boolean;
}

/**
 * Picks an index candidate column from a PostgreSQL plan `Filter` string such as
 * `(org_id = 42)` or `((status)::text = 'paid'::text)`. Equality predicates are
 * preferred over range predicates. Returns undefined when a plain index on one
 * column would not serve the filter: expressions (`lower(email)`), `<>`, `OR`,
 * two columns of the same row, LIKE patterns with an open beginning, and
 * operators of ranges, points and JSON.
 */
export function extractIndexCandidate(filter: string): IndexCandidate | undefined {
  if (filter.length > 10_000) return undefined;
  const literals: string[] = [];
  const bare = filter
    .replace(/'((?:[^']|'')*)'/g, (_, text: string) => `'${literals.push(text) - 1}'`)
    .replace(/::"?[a-z_]\w*"?(?: varying| precision)?(?:\(\d+(?:,\d+)?\))?(?: with(?:out)? time zone)?(?:\[\])*/gi, '');
  if (/\bOR\b/.test(bare)) return undefined;
  // A column on its own, or in parentheses that are not a function call; the alias in front is kept apart.
  // PostgreSQL writes a space after every operator, which tells "<" from "<@", "<<" and "<->".
  const re = /(?:(?<![\w"])\((?:(\w+)\.)?("[^"]+"|[a-z_]\w*)\)|(?<![\w".])(?:(\w+)\.)?("[^"]+"|[a-z_]\w*))\s?(=|<=|>=|<|>|~~)\s/gi;
  let fallback: IndexCandidate | undefined;
  for (const m of bare.matchAll(re)) {
    const column = (m[2] ?? m[4]).replace(/^"|"$/g, '');
    const right = bare.slice(m.index + m[0].length, m.index + m[0].length + 200);
    const other = /^\(*(?:(\w+)\.)?("[^"]+"|[a-z_]\w*)(?![\w.]*\s?\()/i.exec(right);
    const isColumn = other !== null && !/^(?:true|false|null|any|all|array|session_user|user|current_\w+|localtime(?:stamp)?)$/i.test(other[2]);
    if (isColumn && other[1] === (m[1] ?? m[3])) continue;
    if (m[5] === '~~') {
      const pattern = /^\(*'(\d+)'/.exec(right);
      if (pattern && !/^(?:[%_]|$)/.test(literals[Number(pattern[1])])) fallback ??= { column, prefixPattern: true };
    } else if (m[5] === '=') return { column, prefixPattern: false };
    else fallback ??= { column, prefixPattern: false };
  }
  return fallback;
}

export const extractFilterColumn = (filter: string): string | undefined => extractIndexCandidate(filter)?.column;

// Reserved words that people do use as table or column names.
const RESERVED = new Set(['all', 'analyse', 'analyze', 'array', 'case', 'check', 'column', 'constraint', 'default', 'desc', 'end', 'from', 'grant', 'group', 'in', 'limit', 'not', 'offset', 'on', 'order', 'primary', 'references', 'select', 'table', 'then', 'to', 'union', 'unique', 'user', 'using', 'when', 'where', 'window', 'with']);

/** Quotes an SQL identifier unless it is safe bare. Plans are pasted from anywhere, and the hint gets run. */
const sqlIdent = (name: string) => (/^[a-z_][a-z0-9_]*$/.test(name) && !RESERVED.has(name) ? name : `"${name.replace(/\0/g, '').replace(/"/g, '""')}"`);

/** Takes the JSON out of psql's table layout: a header line, and "+" at the end of each wrapped line. */
function stripPsqlLayout(raw: string): string {
  if (!/^\s*QUERY PLAN\s*$/m.test(raw)) return raw;
  return raw.slice(raw.indexOf('['), raw.lastIndexOf(']') + 1).replace(/[ \t]*\+$/gm, '');
}

/** Parses `EXPLAIN (ANALYZE, FORMAT JSON)` output. Throws when it is not JSON or has no plan. */
export function parseSqlExplainJson(raw: string): SqlPlanResult {
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  const parsed: unknown = JSON.parse(stripPsqlLayout(raw));
  const top: unknown = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!isObj(top) || !isObj(top.Plan)) throw new Error('No "Plan" object found.');
  const rootPlan = top.Plan;
  const finite = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : fallback);
  const analyzed = typeof rootPlan['Actual Rows'] === 'number' || typeof rootPlan['Actual Loops'] === 'number';
  const nodes: SqlPlanNode[] = [];

  // `partial`: something above may stop this node before it has returned all its rows.
  const walk = (p: Record<string, unknown>, parentId: string | null, depth: number, partial: boolean) => {
    const id = `q_${nodes.length}`;
    const nodeType = String(p['Node Type'] ?? 'Unknown');
    const relation = typeof p['Relation Name'] === 'string' ? p['Relation Name'] : undefined;
    const planRows = finite(p['Plan Rows'], 1);
    const loops = finite(p['Actual Loops'], 1);
    const actualRows = analyzed ? finite(p['Actual Rows'], 0) : null;
    const totalRows = actualRows === null ? null : Math.round(actualRows * loops);
    // PostgreSQL always reports 0 rows for these two: they build a bitmap and return no rows.
    const countsRows = nodeType !== 'BitmapAnd' && nodeType !== 'BitmapOr';
    const ratio = actualRows === null || loops === 0 || !countsRows ? null : Math.max(actualRows, 1) / Math.max(planRows, 1);

    let warning: string | undefined;
    let indexHint: string | undefined;
    // Rows below the estimate are expected where LIMIT, EXISTS or a join stops the scan early.
    if (ratio !== null && (ratio >= 8 || (ratio <= 0.12 && !partial))) {
      warning = `Row-estimate drift (${planRows.toLocaleString()} est vs ${actualRows!.toLocaleString()} actual — ${Number(ratio.toPrecision(3))}x). Run ANALYZE ${relation ?? 'on the tables below this node'}.`;
    }
    // "Actual Rows" is per loop and counts only rows that passed the filter; a selective
    // filter on a big table (few rows out, millions removed) is the classic missing index.
    const removed = finite(p['Rows Removed by Filter'], 0);
    const rowsScanned = Math.round(((actualRows ?? 0) + removed) * loops);
    // When the filter keeps most rows, reading the whole table is the faster way.
    const selective = typeof p['Rows Removed by Filter'] !== 'number' || (actualRows ?? 0) <= removed;
    if (nodeType === 'Seq Scan' && rowsScanned >= 5000 && relation) {
      const candidate = selective ? extractIndexCandidate(typeof p['Filter'] === 'string' ? p['Filter'] : '') : undefined;
      const table = `${typeof p['Schema'] === 'string' ? `${sqlIdent(p['Schema'])}.` : ''}${sqlIdent(relation)}`;
      // Outside the C locale only text_pattern_ops makes an index usable for LIKE.
      if (candidate) indexHint = `CREATE INDEX CONCURRENTLY ${sqlIdent(`idx_${relation}_${candidate.column}`)} ON ${table} (${sqlIdent(candidate.column)}${candidate.prefixPattern ? ' text_pattern_ops' : ''});`;
      warning = warning ?? `Full Sequential Scan reading ${rowsScanned.toLocaleString()} rows on "${relation}".`;
    }
    if (nodeType === 'Sort' && (totalRows ?? 0) >= 10000) {
      warning = warning ?? `Large in-memory/disk Sort (${totalRows!.toLocaleString()} rows) — consider composite ORDER BY index.`;
    }

    nodes.push({
      id,
      parentId,
      nodeType,
      relation,
      planRows,
      actualRows,
      loops,
      totalRows,
      totalCost: finite(p['Total Cost'], 0),
      actualTimeMs: analyzed ? finite(p['Actual Total Time'], 0) : null,
      driftRatio: ratio === null ? null : Number(ratio.toPrecision(3)),
      warning,
      indexHint,
      depth,
    });

    const children = Array.isArray(p['Plans']) ? p['Plans'].filter(isObj) : [];
    // These read all of their input before they return the first row.
    const readsAll = /^(?:Sort|Hash|ModifyTable|BitmapAnd|BitmapOr|Bitmap Heap Scan)$/.test(nodeType) || (/^(?:Aggregate|SetOp)$/.test(nodeType) && p['Strategy'] !== 'Sorted');
    for (const child of children) {
      const role = child['Parent Relationship'];
      // EXISTS and scalar subqueries take one row; so does a join that needs at most one match.
      const oneRow = role === 'InitPlan' || role === 'SubPlan' || (nodeType === 'Nested Loop' && role === 'Inner' && (p['Inner Unique'] === true || /^(?:Semi|Anti)$/.test(String(p['Join Type']))));
      walk(child, id, depth + 1, nodeType === 'Limit' || nodeType === 'Merge Join' || oneRow || (partial && !readsAll));
    }
  };

  walk(rootPlan, null, 0, false);

  return {
    nodes,
    analyzed,
    totalTimeMs: analyzed ? finite(top['Execution Time'], nodes[0].actualTimeMs ?? 0) : null,
    driftAlerts: nodes.filter((n) => Boolean(n.warning)),
    indexHints: [...new Set(nodes.map((n) => n.indexHint).filter((x): x is string => Boolean(x)))],
  };
}

export const SQL_EXPLAIN_PRESETS = [
  {
    id: 'slow-seq',
    name: 'Slow Seq Scan + Drift Alert',
    raw: JSON.stringify(
      [
        {
          Plan: {
            'Node Type': 'Sort',
            'Plan Rows': 1200,
            'Actual Rows': 28400,
            'Total Cost': 48920.4,
            'Actual Total Time': 412.6,
            Plans: [
              {
                'Node Type': 'Hash Join',
                'Plan Rows': 1200,
                'Actual Rows': 28400,
                'Total Cost': 31200.2,
                'Actual Total Time': 294.1,
                Plans: [
                  {
                    'Node Type': 'Seq Scan',
                    'Relation Name': 'invoices',
                    Filter: '(org_id = 42)',
                    'Plan Rows': 1400,
                    'Actual Rows': 42800,
                    'Total Cost': 22410.0,
                    'Actual Total Time': 198.4,
                  },
                  {
                    'Node Type': 'Hash',
                    'Plan Rows': 850,
                    'Actual Rows': 850,
                    'Total Cost': 412.0,
                    'Actual Total Time': 11.2,
                    Plans: [
                      {
                        'Node Type': 'Index Scan',
                        'Relation Name': 'customers',
                        'Plan Rows': 850,
                        'Actual Rows': 850,
                        'Total Cost': 412.0,
                        'Actual Total Time': 8.6,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ],
      null,
      2,
    ),
  },
  {
    id: 'fast-index',
    name: 'Optimized Covering Index Plan',
    raw: JSON.stringify(
      [
        {
          Plan: {
            'Node Type': 'Limit',
            'Plan Rows': 50,
            'Actual Rows': 50,
            'Total Cost': 142.8,
            'Actual Total Time': 4.2,
            Plans: [
              {
                'Node Type': 'Nested Loop',
                'Plan Rows': 50,
                'Actual Rows': 50,
                'Total Cost': 142.8,
                'Actual Total Time': 4.1,
                Plans: [
                  {
                    'Node Type': 'Index Only Scan',
                    'Relation Name': 'invoices',
                    'Plan Rows': 50,
                    'Actual Rows': 50,
                    'Total Cost': 28.4,
                    'Actual Total Time': 1.3,
                  },
                  {
                    'Node Type': 'Index Scan',
                    'Relation Name': 'customers',
                    'Plan Rows': 1,
                    'Actual Rows': 1,
                    'Total Cost': 2.2,
                    'Actual Total Time': 0.05,
                  },
                ],
              },
            ],
          },
        },
      ],
      null,
      2,
    ),
  },
] as const;

export interface BenchmarkMetric {
  id: string;
  name: string;
  baseP50: number;
  baseP95: number;
  baseP99: number;
  baseRps: number;
  candP50: number;
  candP95: number;
  candP99: number;
  candRps: number;
  /** Timings behind the percentiles of the smaller side, when that is too few for a meaningful p99. */
  fewSamples?: number;
}

export interface BenchmarkComparison {
  id: string;
  name: string;
  p99DeltaPct: number;
  rpsSpeedup: number;
  regressed: boolean;
  improved: boolean;
}

export function evaluateBenchmarks(items: BenchmarkMetric[], regressionThresholdPct = 10): BenchmarkComparison[] {
  return items.map((b) => {
    // Imported results can be nanosecond-scale or below 1 op/s, so only guard against zero.
    const exactPct = ((b.candP99 - b.baseP99) / Math.max(1e-12, b.baseP99)) * 100;
    const p99DeltaPct = Number(exactPct.toFixed(1));
    const rpsSpeedup = Number((b.candRps / Math.max(1e-12, b.baseRps)).toFixed(2));
    return {
      id: b.id,
      name: b.name,
      p99DeltaPct,
      rpsSpeedup,
      regressed: exactPct > regressionThresholdPct,
      improved: exactPct < -5,
    };
  });
}

export const DEMO_BENCHMARKS: BenchmarkMetric[] = [
  { id: 'b1', name: 'POST /v2/auth/verify (Keyring)', baseP50: 4.8, baseP95: 11.2, baseP99: 18.4, baseRps: 4200, candP50: 3.1, candP95: 6.4, candP99: 9.8, candRps: 6850 },
  { id: 'b2', name: 'GET /v2/invoices (Covering Idx)', baseP50: 34.0, baseP95: 128.0, baseP99: 295.0, baseRps: 740, candP50: 5.2, candP95: 11.4, candP99: 18.2, candRps: 3920 },
  { id: 'b3', name: 'POST /v2/search (Hybrid Rerank)', baseP50: 19.5, baseP95: 48.2, baseP99: 74.0, baseRps: 1280, candP50: 24.8, candP95: 69.5, candP99: 108.4, candRps: 940 },
  { id: 'b4', name: 'WASM Lockfile Graph Parser', baseP50: 8.1, baseP95: 14.5, baseP99: 21.0, baseRps: 2150, candP50: 4.4, candP95: 8.2, candP99: 11.6, candRps: 4120 },
];

interface WorkflowJob {
  name: string;
  needs: string[];
  steps: Array<{ label: string; text: string }>;
  /** The job sets up a dependency or build cache. */
  cached: boolean;
}

function parseNeedsValue(value: string): string[] {
  const v = value.trim().replace(/^\[|\]$/g, '');
  return v
    .replace(/[\[\]]/g, ',')
    .split(',')
    .map((x) => x.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

/**
 * Imports a GitHub Actions workflow as estimated CI steps. Jobs run in parallel unless they
 * declare `needs:`, so each job starts when the jobs it needs have finished; steps inside a
 * job run in order. Step durations are heuristics from the step's name, `run` and `uses`;
 * an install in a job without any cache setup counts as a cache miss.
 * Only the longest chain of jobs is marked as the critical path.
 */
export function parseGithubActionsWorkflow(yaml: string): CiStep[] {
  const lines = yaml.replace(/\r\n/g, '\n').split('\n');
  const jobs: WorkflowJob[] = [];
  const indentOf = (line: string) => line.search(/\S/);
  const isBlank = (line: string) => !line.trim() || line.trim().startsWith('#');
  const withoutComment = (text: string) => text.replace(/\s+#.*$/, '');
  let inJobs = false;
  let job: WorkflowJob | null = null;
  // Indentation of the job names and of the keys inside a job, taken from the first of each.
  let jobIndent = -1;
  let keyIndent = -1;
  let inSteps = false;
  let step: { label: string; text: string; indent: number; keyCol: number; keys: Record<string, string>; textKey: boolean } | null = null;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const raw = lines[lineIdx];
    if (isBlank(raw)) continue;
    const indent = indentOf(raw);
    const trimmed = raw.trim();
    if (step && indent <= step.indent) step = null;
    if (indent === 0) {
      inJobs = withoutComment(trimmed) === 'jobs:';
      job = null;
      jobIndent = -1;
      continue;
    }
    if (!inJobs) continue;
    if (jobIndent < 0) jobIndent = indent;
    if (indent === jobIndent && withoutComment(trimmed).endsWith(':')) {
      job = { name: withoutComment(trimmed).slice(0, -1).replace(/^(['"])(.*)\1$/, '$2'), needs: [], steps: [], cached: false };
      jobs.push(job);
      keyIndent = -1;
      inSteps = false;
      step = null;
      continue;
    }
    if (!job) continue;
    if (keyIndent < 0) keyIndent = indent;
    const isItem = trimmed.startsWith('- ');
    if (indent === keyIndent && !isItem) {
      inSteps = withoutComment(trimmed) === 'steps:';
      if (trimmed.startsWith('needs:')) {
        // `needs: a`, `needs: [a, b]`, or a block / multi-line flow list on the following lines.
        let value = withoutComment(trimmed.slice('needs:'.length));
        for (;;) {
          const next = lines[lineIdx + 1];
          if (next === undefined || !(isBlank(next) || indentOf(next) > indent || (indentOf(next) === indent && next.trim().startsWith('- ')))) break;
          lineIdx++;
          if (!isBlank(next)) value += ` ${withoutComment(next.trim()).replace(/^-\s+/, ',')}`;
        }
        job.needs = parseNeedsValue(value);
      }
      continue;
    }
    if (!inSteps) continue;
    if (isItem && !step) {
      step = { label: '', text: '', indent, keyCol: indent + trimmed.length - trimmed.slice(1).trimStart().length, keys: {}, textKey: false };
      job.steps.push(step);
    } else if (!step) continue;
    const isStepKey = indent === step.keyCol || (isItem && indent === step.indent);
    const content = isItem && indent === step.indent ? trimmed.slice(1).trimStart() : trimmed;
    if (/^uses:\s*['"]?(actions\/cache|swatinem\/rust-cache)\b/i.test(content) || /^cache(-from)?:\s*(?!false\b|''|""|#)\S/.test(content)) job.cached = true;
    // Only the name, the command and the action say what a step does; `with:` and `env:` values do not.
    if (isStepKey) step.textKey = /^(name|run|uses):/.test(content);
    if (step.textKey) step.text += `\n${content}`;
    const key = isStepKey ? /^(name|run|uses|id):\s*(.*)$/.exec(content) : null;
    if (key && !(key[1] in step.keys)) {
      const quoted = /^(['"])(.*?)\1\s*(?:#.*)?$/.exec(key[2]);
      let value = quoted ? quoted[2] : withoutComment(key[2]);
      if (/^[|>][+-]?$/.test(value)) {
        // YAML block scalar (`run: |`): use the first line of the script as the label.
        let next = lineIdx + 1;
        while (next < lines.length && !lines[next].trim()) next++;
        value = next < lines.length && indentOf(lines[next]) > step.indent ? lines[next].trim() : 'run';
      }
      step.keys[key[1]] = value;
      step.label = step.keys.name ?? step.keys.run ?? step.keys.uses ?? step.keys.id ?? '';
    }
  }
  if (jobs.reduce((n, j) => n + j.steps.length, jobs.length) > 3000) throw new Error('This workflow has more than 3,000 jobs and steps; that is too many to draw.');

  // Schedule jobs: each starts when everything it needs has finished (unknown or cyclic needs are ignored).
  const byName = new Map(jobs.map((j) => [j.name, j]));
  const durOf = (text: string, cached: boolean) => {
    const isInstall = /\b(npm (ci|install|i)|pnpm (install|i)|yarn install|bun install|cargo build|pip3? install|uv sync|poetry install|bundle install|docker (buildx )?build)\b|docker\/build-push-action/i.test(text);
    const isTest = /\b(tests?|testing|vitest|pytest|jest|playwright|nextest|(es)?lint|clippy|tsc|type-?check)\b/i.test(text);
    return { isInstall, isTest, dur: isInstall ? (cached ? warmCacheSec(78) : 78) : isTest ? 52 : 22 };
  };
  // Needs that are kept (unknown and cycle-closing needs are dropped), resolved depth-first.
  const needsOf = new Map<string, string[]>();
  const visiting = new Set<string>();
  const resolve = (name: string) => {
    if (needsOf.has(name)) return;
    visiting.add(name);
    const kept: string[] = [];
    for (const need of byName.get(name)!.needs) {
      if (!byName.has(need) || visiting.has(need) || kept.includes(need)) continue;
      resolve(need);
      kept.push(need);
    }
    visiting.delete(name);
    needsOf.set(name, kept);
  };
  for (const j of jobs) resolve(j.name);

  // Step-level DAG: steps of a job run in order; a job's first step waits for the last step of each
  // job it needs (a needed job without steps passes its own needs through).
  const steps: CiStep[] = [];
  const lastStepIds = new Map<string, string[]>();
  const tailOf = (name: string): string[] => lastStepIds.get(name) ?? [];
  const order: string[] = [];
  const placed = new Set<string>();
  const place = (name: string) => {
    if (placed.has(name)) return;
    placed.add(name);
    for (const n of needsOf.get(name)!) place(n);
    order.push(name);
  };
  for (const j of jobs) place(j.name);
  const built = new Map<string, CiStep[]>();
  for (const name of order) {
    const j = byName.get(name)!;
    let prev = [...new Set(needsOf.get(name)!.flatMap(tailOf))];
    const list: CiStep[] = [];
    for (const s of j.steps) {
      if (!s.label) continue;
      const { isInstall, isTest, dur } = durOf(s.text, j.cached);
      const id = `gh_${name}_${list.length}`;
      list.push({
        id,
        deps: prev,
        stage: j.name,
        name: s.label.slice(0, 48),
        startSec: 0,
        durationSec: dur,
        cacheHit: !isInstall || j.cached,
        criticalPath: false,
        parallelizable: isTest,
        optimizationHint: isInstall && !j.cached
          ? 'Enable dependency/layer caching for faster cold starts.'
          : isTest
            ? 'Candidate for matrix runner sharding.'
            : undefined,
      });
      prev = [id];
    }
    lastStepIds.set(name, prev);
    built.set(name, list);
  }
  for (const j of jobs) steps.push(...built.get(j.name)!);
  // Ids in document order, then times and the critical path from the DAG.
  const rename = new Map(steps.map((s, i) => [s.id, `gh_${i}`]));
  const renamed = steps.map((s) => ({ ...s, id: rename.get(s.id)!, deps: s.deps.map((d) => rename.get(d)!) }));
  return scheduleCiDag(renamed);
}

export function formatBenchmarkPrComment(
  items: BenchmarkMetric[],
  results: BenchmarkComparison[],
  thresholdPct: number,
): string {
  const regCount = results.filter((r) => r.regressed).length;
  const verdict = regCount > 0 ? `FAIL (${regCount} regression(s) > +${thresholdPct}% p99)` : `PASS (0 regressions > +${thresholdPct}% p99)`;
  const lines = [
    `### perf-xray Benchmark Gate: **${verdict}**`,
    '',
    '| Benchmark | Base p99 | Cand p99 | Delta | Throughput | Status |',
    '| :--- | ---: | ---: | ---: | ---: | :---: |',
    ...items.map((b, i) => {
      const r = results[i];
      const status = r.regressed ? 'REGRESSION' : r.improved ? 'FASTER' : 'OK';
      const name = b.name.replace(/[`|\r\n]/g, (c) => (c === '|' ? '\\|' : c === '`' ? "'" : ' '));
      return `| \`${name}\` | ${formatMs(b.baseP99)} | ${formatMs(b.candP99)} | ${r.p99DeltaPct > 0 ? '+' : ''}${r.p99DeltaPct}% | ${r.rpsSpeedup}x | ${status} |`;
    }),
  ];
  const few = items.filter((b) => b.fewSamples !== undefined);
  if (few.length > 0) {
    const n = Math.min(...few.map((b) => b.fewSamples!));
    lines.push('', `Note: p99 from only ${n} timing${n === 1 ? '' : 's'}${few.length > 1 ? ` (the fewest of ${few.length} benchmarks with under 100)` : ''}; it is close to the slowest run.`);
  }
  return lines.join('\n') + '\n';
}

/** Text for SVG: markup is escaped, and characters XML does not allow at all are dropped. */
// eslint-disable-next-line no-control-regex
const xmlText = (v: string) => v.replace(/\p{Surrogate}/gu, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Bar chart of the comparison as a standalone SVG document. */
export function buildBenchmarkSvg(items: BenchmarkMetric[], results: BenchmarkComparison[], throughputUnit: string): string {
  const w = 780;
  const rowH = 68;
  const h = 76 + items.length * rowH;
  const maxP99 = items.reduce((max, b) => Math.max(max, b.baseP99, b.candP99), 1e-12);
  const rows = items.map((b, i) => {
    const y = 58 + i * rowH;
    const bw = Math.max(2, (b.baseP99 / maxP99) * 440);
    const cw = Math.max(2, (b.candP99 / maxP99) * 440);
    const cmp = results[i];
    const cFill = cmp.regressed ? '#f43f5e' : '#10b981';
    return `<g transform="translate(24,${y})">
        <text x="0" y="14" fill="#e2e8f0" font-family="monospace" font-size="12" font-weight="700">${xmlText(b.name)}</text>
        <rect x="0" y="22" width="${bw.toFixed(1)}" height="12" rx="4" fill="#475569" />
        <text x="${(bw + 8).toFixed(1)}" y="32" fill="#94a3b8" font-family="monospace" font-size="10">Base p99: ${formatMs(b.baseP99)}</text>
        <rect x="0" y="38" width="${cw.toFixed(1)}" height="12" rx="4" fill="${cFill}" />
        <text x="${(cw + 8).toFixed(1)}" y="48" fill="${cFill}" font-family="monospace" font-size="10">Cand p99: ${formatMs(b.candP99)} (${cmp.p99DeltaPct > 0 ? '+' : ''}${cmp.p99DeltaPct}% · ${cmp.rpsSpeedup}x ${xmlText(throughputUnit)})</text>
      </g>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
      <rect width="100%" height="100%" fill="#090D16" />
      <text x="24" y="32" fill="#f8fafc" font-family="sans-serif" font-size="16" font-weight="700">perf-xray — p99 Latency &amp; Throughput Comparison</text>
      ${rows.join('\n')}
    </svg>`;
}
