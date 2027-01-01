import { join } from 'path';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import { existsSync } from 'fs';

export interface ReplayOptions {
  quick?: boolean;
}

interface StudyMeta {
  id: string;
  name: string;
  description: string;
  requiresDb: boolean;
  nodeFlags: string[];
  quickArgs: string[];
  /** Package the study needs that the npm package does not install. */
  needs?: string;
}

const STUDIES: Record<string, StudyMeta> = {
  '01': {
    id: '01',
    name: 'N+1 Queries',
    description: 'Prisma/PostgreSQL N+1 query benchmarks (requires live DB)',
    requiresDb: true,
    needs: 'prisma',
    nodeFlags: [],
    quickArgs: [],
  },
  '02': {
    id: '02',
    name: 'Blocking I/O',
    description: 'Node.js sync I/O vs async benchmarks',
    requiresDb: false,
    needs: 'express',
    nodeFlags: [],
    quickArgs: ['--duration', '5', '--concurrency', '25'],
  },
  '03': {
    id: '03',
    name: 'Memory Leaks',
    description: 'Simulated memory leak patterns in React, Vue, Angular',
    requiresDb: false,
    nodeFlags: ['--expose-gc'],
    quickArgs: ['--quick'],
  },
  '04': {
    id: '04',
    name: 'Loop Performance',
    description: 'CPU-bound loop anti-patterns: regex, JSON, nested loops, chained array methods',
    requiresDb: false,
    nodeFlags: [],
    quickArgs: ['--trials', '5', '--warmup', '10'],
  },
  '05': {
    id: '05',
    name: 'Missing Index',
    description: 'PostgreSQL query performance with/without indexes (requires live DB)',
    requiresDb: true,
    needs: 'prisma',
    nodeFlags: [],
    quickArgs: [],
  },
};

/** The package that the study needs and that is not installed, if any. */
function missingPackage(entrypoint: string, meta: StudyMeta): string | undefined {
  if (!meta.needs) return undefined;
  try {
    createRequire(entrypoint).resolve(`${meta.needs}/package.json`);
    return undefined;
  } catch {
    return meta.needs;
  }
}

function resolveReplayEntrypoint(studyKey: string): string {
  // In the published package, the suites are in replay/ next to dist/.
  const packaged = join(__dirname, '..', '..', 'replay', `study${studyKey}`, 'run-all.js');
  if (existsSync(packaged)) return packaged;

  // Fallback for monorepo/dev usage
  return join(__dirname, '..', '..', '..', 'replay', 'dist', `study${studyKey}`, 'run-all.js');
}

export async function replayCommand(studyArg: string | undefined, options: ReplayOptions): Promise<void> {
  console.log('\n=== Code Evolution Lab — Replay Framework ===\n');

  if (!studyArg) {
    console.log('Available studies:\n');
    for (const [id, meta] of Object.entries(STUDIES)) {
      const dbNote = meta.requiresDb ? ' [requires PostgreSQL]' : '';
      const cloneNote = missingPackage(resolveReplayEntrypoint(id), meta) ? ' [only from a clone]' : '';
      console.log(`  ${id}  ${meta.name.padEnd(22)} ${meta.description}${dbNote}${cloneNote}`);
    }
    console.log('\nUsage:   code-evolution-lab replay <study-number> [--quick]');
    console.log('Example: code-evolution-lab replay 03 --quick');
    console.log('         code-evolution-lab replay 04 --quick\n');
    console.log('Flag --quick: runs a reduced-workload replay (shorter duration/concurrency where supported).\n');
    return;
  }

  const key = studyArg.padStart(2, '0');
  const meta = STUDIES[key];
  if (!meta) {
    console.error(`Unknown study: ${studyArg}. Available: ${Object.keys(STUDIES).join(', ')}`);
    process.exit(1);
  }

  const entrypoint = resolveReplayEntrypoint(key);
  const missing = missingPackage(entrypoint, meta);
  if (missing) {
    console.error(`Study ${key} (${meta.name}) needs ${missing}, which code-evolution-lab does not install.`);
    console.error('Run it from a clone of the repository:\n');
    console.error('  git clone https://github.com/liangk/code-evolution-lab.git');
    console.error('  cd code-evolution-lab/packages');
    console.error('  npm install');
    console.error('  npm run build');
    console.error(`  node cli/bin/code-evolution-lab.js replay ${key}\n`);
    process.exit(1);
  }

  if (meta.requiresDb) {
    console.log(`Study ${key} (${meta.name}) requires a live PostgreSQL database.`);
    console.log('You will be prompted for a DB name before the study runs.\n');
  }

  const baseResultsDir = process.env.CODE_EVOLUTION_LAB_RESULTS_DIR || join(process.cwd(), 'results');
  const resultsDir = join(baseResultsDir, `study${key}`);

  console.log(`Replaying: Study ${key} — ${meta.name}`);
  console.log(`Runner:    ${entrypoint}`);
  console.log(`Working:   ${process.cwd()}`);
  console.log(`Results:   ${resultsDir}`);
  if (options.quick) console.log('Mode:      Quick (reduced trials)');
  console.log('');

  const nodeArgs = [
    ...meta.nodeFlags,
    entrypoint,
    ...(options.quick ? meta.quickArgs : []),
  ];

  const result = spawnSync(process.execPath, nodeArgs, {
    stdio: 'inherit',
    cwd: process.cwd(),
    env: process.env,
  });

  if (result.status !== 0) {
    console.error(`\n✗ Replay failed for Study ${key}`);
    process.exit(result.status ?? 1);
  }

  console.log(`\n✓ Replay complete for Study ${key}\n`);
}
