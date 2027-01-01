import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { pairBenchmarks, parseBenchmarkResults } from '../core/benchImport.ts';
import { evaluateBenchmarks, formatBenchmarkPrComment } from '../core/perfEngine.ts';

const USAGE = `Usage: node src/cli/gate.ts <baseline> <candidate> [--threshold <percent>]

Compares two benchmark result files (hyperfine, go test -bench, criterion, pytest-benchmark or CSV)
and prints the PR Markdown table. Exit code 0: no regression; 1: a p99 grew by more than the
threshold (default 10); 2: bad arguments or unreadable input. Nothing is written or sent.`;

export function runGate(argv: string[], print: (s: string) => void = console.log): number {
  const paths: string[] = [];
  let threshold = 10;
  try {
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--help' || argv[i] === '-h') {
        print(USAGE);
        return 0;
      }
      if (argv[i] === '--threshold') {
        const value = argv[++i] ?? '';
        if (!/^\d+(\.\d+)?$/.test(value)) throw new Error('--threshold needs a number of percent, for example 10.');
        threshold = Number(value);
      } else if (argv[i].startsWith('-')) throw new Error(`Unknown option ${argv[i]}.`);
      else paths.push(argv[i]);
    }
    if (paths.length !== 2) throw new Error('Give a baseline and a candidate file. See --help.');
    const [base, cand] = paths.map((path) => {
      try {
        return parseBenchmarkResults(readFileSync(path, 'utf8')).items;
      } catch (err) {
        throw new Error(`${path}: ${(err as Error).message}`);
      }
    });
    const pair = pairBenchmarks(base, cand);
    const results = evaluateBenchmarks(pair.metrics, threshold);
    print(formatBenchmarkPrComment(pair.metrics, results, threshold));
    const alone = [...pair.unmatchedBase.map((n) => `${n} (baseline only)`), ...pair.unmatchedCand.map((n) => `${n} (candidate only)`)];
    if (alone.length > 0) print(`Not compared: ${alone.join(', ')}`);
    return results.some((r) => r.regressed) ? 1 : 0;
  } catch (err) {
    print(`perf-xray gate: ${(err as Error).message}`);
    return 2;
  }
}

// Node gives the real path here and the typed one in argv: through a linked folder they differ.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = runGate(process.argv.slice(2));
