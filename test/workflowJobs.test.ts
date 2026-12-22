import { describe, expect, it } from 'vitest';
import { parseGithubActionsWorkflow, parseSqlExplainJson } from '../src/core/perfEngine.ts';

const WORKFLOW = `name: CI
on: [push]
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install dependencies
        run: npm ci
      - name: Lint
        run: npm run lint
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install dependencies
        run: npm ci
      - name: Unit tests
        run: npx vitest run
  deploy:
    needs: [lint, test]
    runs-on: ubuntu-latest
    steps:
      - name: Publish
        run: ./publish.sh
`;

describe('GitHub Actions workflow import', () => {
  it('classifies a named step by its run command, not only its name', () => {
    const steps = parseGithubActionsWorkflow(WORKFLOW);
    const install = steps.find((s) => s.stage === 'lint' && s.name === 'Install dependencies')!;
    expect(install.cacheHit).toBe(false);
    expect(install.durationSec).toBe(78);
  });

  it('starts jobs without needs at t=0 and dependent jobs after the jobs they need', () => {
    const steps = parseGithubActionsWorkflow(WORKFLOW);
    const firstOf = (job: string) => steps.find((s) => s.stage === job)!;
    const endOf = (job: string) => Math.max(...steps.filter((s) => s.stage === job).map((s) => s.startSec + s.durationSec));
    expect(firstOf('lint').startSec).toBe(0);
    expect(firstOf('test').startSec).toBe(0);
    expect(firstOf('deploy').startSec).toBe(Math.max(endOf('lint'), endOf('test')));
  });

  it('marks only the longest chain of jobs as the critical path', () => {
    const steps = parseGithubActionsWorkflow(WORKFLOW);
    // lint and test both take 152 s; one of them plus deploy forms the critical chain.
    const critJobs = [...new Set(steps.filter((s) => s.criticalPath).map((s) => s.stage))];
    expect(critJobs).toContain('deploy');
    expect(critJobs.length).toBe(2);
  });

  it('accepts block-list needs', () => {
    const steps = parseGithubActionsWorkflow(
      ['jobs:', '  a:', '    steps:', '      - run: npm ci', '  b:', '    needs:', '      - a', '    steps:', '      - run: echo hi'].join('\n'),
    );
    expect(steps.find((s) => s.stage === 'b')!.startSec).toBe(78);
  });
});

describe('SQL EXPLAIN index hints', () => {
  it('flags a selective Seq Scan by rows scanned (returned + removed by filter, times loops)', () => {
    const plan = JSON.stringify([
      {
        Plan: {
          'Node Type': 'Seq Scan',
          'Relation Name': 'orders',
          Filter: '(org_id = 42)',
          'Plan Rows': 10,
          'Actual Rows': 12,
          'Actual Loops': 1,
          'Rows Removed by Filter': 4_999_988,
          'Actual Total Time': 812.4,
        },
      },
    ]);
    const r = parseSqlExplainJson(plan);
    expect(r.indexHints).toEqual(['CREATE INDEX CONCURRENTLY idx_orders_org_id ON orders (org_id);']);
    expect(r.nodes[0].warning).toContain('5,000,000');
  });
});
