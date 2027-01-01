import { existsSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import { isAbsolute, join, parse, relative, resolve } from 'path';
import { Worker } from 'worker_threads';
import type { AnalysisReport, DiagnosticCategory, DiagnosticIssue, Solution } from '@code-evolution/core-engine';
import type { Job } from './worker';

/** Something the assistant can put right. The message is what it gets to read. */
export class ToolError extends Error {}

export interface Scope { path: string; category?: DiagnosticCategory; experimental?: boolean }
export interface Scan { scope: Scope; report: AnalysisReport; seconds: number }
export interface Recheck { fixed: DiagnosticIssue[]; left: DiagnosticIssue[]; added: DiagnosticIssue[]; scan: Scan }

/** The folder that the server may read. Nothing outside of it is scanned. */
export function resolveRoot(given: string | undefined): string {
  const root = resolve(given ?? '.');
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`Not a directory: ${root}`);
  const real = realpathSync(root);
  // Desktop clients start a server wherever they like.
  if (!given && (real === parse(real).root || real === realpathSync(homedir()))) {
    throw new Error(`The server was started in ${real}, which is not a project. Name the project: code-evolution-lab mcp --root <directory>`);
  }
  return real;
}

/** One project, and the last scan of it. */
export class Session {
  private last?: Scan;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly root: string) {}

  get lastScan(): Scan | undefined { return this.last; }

  async scan(scope: Scope, signal?: AbortSignal): Promise<Scan> {
    const dir = this.inside(scope.path);
    const started = Date.now();
    const report = await this.run<AnalysisReport>({
      kind: 'scan',
      options: {
        targetPath: this.root,
        // Paths stay relative to the root, so that they mean the same in every scan.
        includePaths: dir === this.root ? undefined : [dir],
        categories: scope.category ? [scope.category] : undefined,
        includeExperimental: scope.experimental,
      },
    }, signal);
    for (const issue of report.issues) issue.file = issue.file.replace(/\\/g, '/');
    this.last = { scope, report, seconds: (Date.now() - started) / 1000 };
    return this.last;
  }

  async recheck(signal?: AbortSignal): Promise<Recheck> {
    const before = this.last;
    if (!before) throw new ToolError('There is no scan to compare with yet. Call scan_project first.');
    const scan = await this.scan(before.scope, signal);
    return { ...compareFindings(before.report.issues, scan.report.issues), scan };
  }

  find(id: string): DiagnosticIssue {
    const issue = this.last?.report.issues.find((i) => i.id === id);
    if (issue) return issue;
    throw new ToolError(this.last
      ? `The last scan has no finding "${id}". Ids change when a line moves, so take them from the latest scan_project or recheck.`
      : 'There is no scan yet. Call scan_project first.');
  }

  solutions(issue: DiagnosticIssue, signal?: AbortSignal): Promise<Solution[]> {
    return this.run<Solution[]>({ kind: 'solve', issue }, signal);
  }

  private inside(path: string): string {
    const full = isAbsolute(path) ? path : join(this.root, path);
    if (!existsSync(full)) throw new ToolError(`No such directory: ${path}. Paths are relative to ${this.root}.`);
    const real = realpathSync(full);
    const rel = relative(this.root, real);
    if (rel.split(/[\\/]/)[0] === '..' || isAbsolute(rel)) throw new ToolError(`${path} is outside of ${this.root}, the only folder this server reads.`);
    if (!statSync(real).isDirectory()) throw new ToolError(`${path} is a file. Pass the directory that holds it: many findings need more than one file.`);
    return real;
  }

  /** One job at a time. Each gets a thread of its own, which leaves nothing behind. */
  private run<T>(job: Job, signal?: AbortSignal): Promise<T> {
    const next = this.queue.then(() => new Promise<T>((done, fail) => {
      if (signal?.aborted) return fail(new ToolError('Cancelled.'));
      // stdout carries the protocol. What a rule prints goes to stderr.
      const worker = new Worker(join(__dirname, 'worker.js'), { workerData: job, stdout: true });
      worker.stdout.pipe(process.stderr, { end: false });
      const stop = () => { void worker.terminate(); fail(new ToolError('Cancelled.')); };
      signal?.addEventListener('abort', stop, { once: true });
      const end = () => signal?.removeEventListener('abort', stop);
      worker.once('message', (m: { result?: T; error?: string }) => { end(); m.error === undefined ? done(m.result as T) : fail(new Error(m.error)); });
      worker.once('error', (e) => { end(); fail(e); });
      worker.once('exit', (code) => { end(); fail(new Error(`The scan stopped with code ${code}.`)); });
    }));
    this.queue = next.catch(() => undefined);
    return next;
  }
}

/**
 * Which findings went away, and which are new. An edit moves the lines below it, and the id holds the line, so what has
 * no equal id is matched by its code, and then by its title, within the same rule and file.
 */
export function compareFindings(before: DiagnosticIssue[], after: DiagnosticIssue[]): Omit<Recheck, 'scan'> {
  const open = new Set(before);
  const fresh = new Set(after);
  const left: DiagnosticIssue[] = [];
  const code = (i: DiagnosticIssue) => (i.codeBefore ?? i.snippet ?? '').replace(/\s+/g, ' ');
  for (const key of [
    (i: DiagnosticIssue) => i.id,
    (i: DiagnosticIssue) => [i.rule, i.file, i.title, code(i)].join('\n'),
    (i: DiagnosticIssue) => [i.rule, i.file, i.title].join('\n'),
  ]) {
    const waiting = new Map<string, DiagnosticIssue[]>();
    for (const i of open) waiting.set(key(i), [...(waiting.get(key(i)) ?? []), i]);
    for (const i of [...fresh]) {
      const old = waiting.get(key(i))?.shift();
      if (!old) continue;
      open.delete(old); fresh.delete(i); left.push(i);
    }
  }
  return { fixed: [...open], left, added: [...fresh] };
}
