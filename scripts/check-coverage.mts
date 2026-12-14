import { readFileSync } from 'node:fs';

const metrics = ['lines', 'statements', 'functions', 'branches'] as const;

interface CoverageCounts {
  readonly covered: number;
  readonly total: number;
}

function readCounts(value: unknown): CoverageCounts {
  if (typeof value !== 'object' || value === null ||
      !('covered' in value) || typeof value.covered !== 'number' || !Number.isSafeInteger(value.covered) ||
      !('total' in value) || typeof value.total !== 'number' || !Number.isSafeInteger(value.total) ||
      value.total <= 0 || value.covered < 0 || value.covered > value.total) {
    throw new Error('Missing or invalid coverage counts');
  }
  return { covered: value.covered, total: value.total };
}

const report: unknown = JSON.parse(readFileSync(new URL('../coverage/coverage-summary.json', import.meta.url), 'utf8'));
if (typeof report !== 'object' || report === null || !('total' in report) ||
    typeof report.total !== 'object' || report.total === null) {
  throw new Error('Missing total coverage summary');
}

for (const metric of metrics) {
  const counts = Reflect.get(report.total, metric) as unknown;
  const { covered, total } = readCounts(counts);
  console.log(`${metric} ${covered}/${total} (${(100 * covered / total).toFixed(2)}%)`);
  if (100 * covered <= 95 * total) {
    console.error(`${metric} coverage must exceed 95%`);
    process.exitCode = 1;
  }
}
