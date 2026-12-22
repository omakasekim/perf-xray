import { describe, expect, it } from 'vitest';
import { analyzeCiPipeline, CI_PRESETS, parallelDeps, parseGithubActionsWorkflow, scheduleCiDag, type CiStep } from '../src/core/perfEngine.ts';

const step = (id: string, deps: string[], durationSec: number, extra: Partial<CiStep> = {}): CiStep => ({
  id,
  deps,
  stage: 's',
  name: id,
  startSec: 0,
  durationSec,
  cacheHit: true,
  criticalPath: false,
  ...extra,
});

const byId = (steps: CiStep[]) => Object.fromEntries(steps.map((s) => [s.id, s]));

describe('CI DAG scheduling', () => {
  it('reproduces the hand-written preset timings and critical paths from their deps', () => {
    for (const preset of CI_PRESETS) {
      const scheduled = scheduleCiDag(preset.steps);
      expect(scheduled.map((s) => [s.id, s.startSec, s.criticalPath])).toEqual(preset.steps.map((s) => [s.id, s.startSec, s.criticalPath]));
    }
  });

  it('starts a step when its slowest dependency ends, and ignores unknown ids and cycles', () => {
    const s = byId(scheduleCiDag([step('a', [], 10), step('b', [], 30), step('c', ['a', 'b', 'ghost'], 5), step('x', ['y'], 1), step('y', ['x'], 1)]));
    expect(s.c.startSec).toBe(30);
    expect([s.a.criticalPath, s.b.criticalPath, s.c.criticalPath]).toEqual([false, true, true]);
    expect(s.x.startSec + s.y.startSec).toBe(1); // one of the pair waits for the other, no infinite loop
  });

  it('matches the imported workflow schedule when nothing is optimized', () => {
    const steps = parseGithubActionsWorkflow(`jobs:
  build:
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
  lint:
    needs: build
    steps:
      - run: npm run lint
  test:
    needs: build
    steps:
      - run: npx vitest run
  deploy:
    needs: [lint, test]
    steps:
      - run: ./deploy.sh
`);
    const raw = analyzeCiPipeline(steps, false);
    expect(raw.steps).toEqual(steps);
    const s = Object.fromEntries(steps.map((x) => [x.name, x]));
    expect(s['./deploy.sh'].deps.map((d) => steps.find((x) => x.id === d)!.name)).toEqual(['npm run lint', 'npx vitest run']);
    expect(s['./deploy.sh'].startSec).toBe(22 + 78 + 52);
  });

  it('passes a needed job without steps through to its own needs', () => {
    const steps = parseGithubActionsWorkflow(`jobs:
  a:
    steps:
      - run: npm ci
  gate:
    needs: a
    runs-on: ubuntu-latest
  b:
    needs: gate
    steps:
      - run: ./ship.sh
`);
    expect(steps.find((x) => x.name === './ship.sh')!.startSec).toBe(78);
  });
});

describe('Simulate Cache + Parallel Wins', () => {
  it('recomputes the monorepo preset over its DAG: warm caches, then the critical path through the new schedule', () => {
    const opt = analyzeCiPipeline(CI_PRESETS[0].steps, true);
    const s = byId(opt.steps);
    // npm ci 94 s -> 33 s warm, Docker 132 s -> 46 s warm; tsc and Vitest both start after install.
    expect(s.c2.durationSec).toBe(33);
    expect(s.c5.durationSec).toBe(46);
    expect([s.c3.startSec, s.c4.startSec]).toEqual([51, 51]);
    expect(s.c5.startSec).toBe(129);
    expect(opt.totalWallSec).toBe(18 + 33 + 78 + 46 + 88 + 26);
    expect(opt.rawWallSec).toBe(436);
    expect(opt.savedSec).toBe(436 - 289);
    expect(opt.criticalSec).toBe(opt.totalWallSec);
    expect(opt.steps.every((x) => x.cacheHit)).toBe(true);
    expect(opt.cacheMisses).toBe(2); // misses in the input pipeline
  });

  it('lets parallelizable checks in one job run side by side, and makes the next step wait for all of them', () => {
    const steps = [
      step('checkout', [], 10),
      step('install', ['checkout'], 100, { cacheHit: false }),
      step('lint', ['install'], 40, { parallelizable: true }),
      step('typecheck', ['lint'], 30, { parallelizable: true }),
      step('test', ['typecheck'], 60, { parallelizable: true }),
      step('build', ['test'], 20),
    ];
    const deps = parallelDeps(steps);
    expect(deps(steps[4])).toEqual(['install']);
    expect(deps(steps[5]).sort()).toEqual(['install', 'lint', 'test', 'typecheck']);

    const opt = analyzeCiPipeline(steps, true);
    const s = byId(opt.steps);
    expect([s.lint.startSec, s.typecheck.startSec, s.test.startSec]).toEqual([45, 45, 45]);
    expect(s.build.startSec).toBe(105);
    expect(opt.totalWallSec).toBe(125);
    expect(opt.rawWallSec).toBe(260);
    expect(opt.steps.filter((x) => x.criticalPath).map((x) => x.id)).toEqual(['checkout', 'install', 'test', 'build']);
  });

  it('never makes a step slower and keeps a pipeline with no misses or checks unchanged', () => {
    const steps = [step('a', [], 5, { cacheHit: false }), step('b', ['a'], 7)];
    const opt = analyzeCiPipeline(steps, true);
    expect(opt.steps[0].durationSec).toBe(5); // 8 s warm floor is not applied above the cold time
    expect(opt.totalWallSec).toBe(12);
    expect(analyzeCiPipeline([step('a', [], 5), step('b', ['a'], 7)], true).savedSec).toBe(0);
  });

  it('only saves time across jobs where the DAG allows it', () => {
    const steps = parseGithubActionsWorkflow(`jobs:
  slow:
    steps:
      - run: ./long-script.sh
      - run: ./long-script-2.sh
      - run: ./long-script-3.sh
      - run: ./long-script-4.sh
  fast:
    steps:
      - run: npm ci
`);
    // The cache win shortens "fast" (78 s -> 27 s), but "slow" (88 s) is still the critical path.
    const opt = analyzeCiPipeline(steps, true);
    expect(opt.rawWallSec).toBe(88);
    expect(opt.totalWallSec).toBe(88);
    expect(opt.savedSec).toBe(0);
    expect(opt.steps.filter((x) => x.criticalPath).every((x) => x.stage === 'slow')).toBe(true);
  });
});
