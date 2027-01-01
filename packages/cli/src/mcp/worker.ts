import { parentPort, workerData } from 'worker_threads';
import { RuleRegistry, getAllRules, analyzeDirectory, generateSolutionsFor } from '@code-evolution/core-engine';
import type { DiagnosticIssue, ScanOptions } from '@code-evolution/core-engine';

/** A scan or a rewrite keeps the thread busy for seconds, so neither runs where the server answers. */
export type Job = { kind: 'scan'; options: ScanOptions } | { kind: 'solve'; issue: DiagnosticIssue };

async function run(job: Job): Promise<unknown> {
  if (job.kind === 'solve') return generateSolutionsFor(job.issue);
  const registry = new RuleRegistry();
  registry.registerAll(getAllRules());
  return analyzeDirectory(job.options, registry);
}

run(workerData as Job).then(
  (result) => parentPort!.postMessage({ result }),
  (error) => parentPort!.postMessage({ error: error instanceof Error ? error.message : String(error) }),
);
