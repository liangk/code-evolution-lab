import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';
import type { DiagnosticCategory } from '@code-evolution/core-engine';
import packageJson from '../../package.json';
import { formatFinding, formatRecheck, formatRules, formatScan } from './format';
import { Session, ToolError } from './session';

const CATEGORIES = ['n1', 'blocking-io', 'memory', 'loop', 'index', 'resource', 'bundle', 'dom', 'payload', 'redos', 'caching'] as const;
const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

const INSTRUCTIONS = `Finds performance problems in JavaScript and TypeScript: N+1 queries, missing Prisma indexes, queries without a row limit, blocking calls, memory leaks, ReDoS and whole libraries in a bundle.

The scanner finds places. It cannot see how often code runs or how much data it gets, and between a tenth and a half of its findings are not worth changing. You can find that out, so:
1. Call scan_project on the whole project. A part is faster, but can miss what needs several files.
2. For each finding, call get_finding, read the code around it and its callers, and answer "Check first" from what you read.
3. Change only what passes the check, and keep the behaviour. Tell the user which findings you left, and why.
4. Call recheck after the changes, and run the project's tests. A finding that is gone does not show that the code still works.

This server never changes files.`;

// Nothing here writes, and nothing leaves the machine.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

type Context = { mcpReq: { signal: AbortSignal; _meta?: Record<string, unknown>; notify: (n: any) => Promise<void> } };

/** Runs a tool. A mistake of the caller comes back as a message it can act on. */
async function answer(ctx: Context, work: (signal: AbortSignal) => Promise<string>) {
  const token = ctx.mcpReq._meta?.progressToken;
  let n = 0;
  // A large project takes a minute. Clients that ask for progress know from this that the scan is alive.
  const beat = token === undefined ? undefined : setInterval(() => {
    n += 5;
    ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: token, progress: n, message: `Scanning, ${n} s` } }).catch(() => undefined);
  }, 5000);
  try {
    return { content: [{ type: 'text' as const, text: await work(ctx.mcpReq.signal) }] };
  } catch (e) {
    if (!(e instanceof ToolError)) console.error(e);
    return { content: [{ type: 'text' as const, text: e instanceof Error ? e.message : String(e) }], isError: true };
  } finally {
    clearInterval(beat);
  }
}

export function createServer(session: Session): McpServer {
  const server = new McpServer({ name: 'code-evolution-lab', version: packageJson.version }, { instructions: INSTRUCTIONS });

  server.registerTool('scan_project', {
    title: 'Scan for performance problems',
    description: 'Scan JavaScript, TypeScript and Prisma schemas for performance problems. Returns the findings by rule, with how often each rule was right on other projects and what to check before changing anything. Takes a few seconds, up to a minute for a very large project.',
    inputSchema: z.object({
      path: z.string().default('.').describe('Directory to scan, relative to the project. The whole project is best, because some findings need several files.'),
      category: z.enum(CATEGORIES).optional().describe('Only this category. Also brings in its findings that a default scan leaves out because they are seldom worth changing.'),
      severity: z.enum(SEVERITIES).optional().describe('Lowest severity to list.'),
      experimental: z.boolean().default(false).describe('Also run the rules that are wrong more often than right.'),
      limit: z.number().int().min(1).max(100).default(20).describe('How many findings to list.'),
      offset: z.number().int().min(0).default(0).describe('How many findings to skip.'),
    }),
    annotations: READ_ONLY,
  }, ({ path, category, severity, experimental, limit, offset }, ctx) => answer(ctx as Context, async (signal) => {
    const scope = { path, category: category as DiagnosticCategory | undefined, experimental };
    const last = session.lastScan;
    // The next page comes from the same scan.
    const same = offset > 0 && last && JSON.stringify(last.scope) === JSON.stringify(scope);
    return formatScan(same ? last : await session.scan(scope, signal), { severity, limit, offset });
  }));

  server.registerTool('get_finding', {
    title: 'Show one finding',
    description: 'Everything about one finding of the last scan: the code, why it was reported, what to check first, how to fix it, and suggested code if there is a rewrite that can be read from the code.',
    inputSchema: z.object({ id: z.string().describe('The id in square brackets, from scan_project or recheck.') }),
    annotations: READ_ONLY,
  }, ({ id }, ctx) => answer(ctx as Context, async (signal) => {
    const issue = session.find(id.replace(/^\[|\]$/g, ''));
    return formatFinding(issue, await session.solutions(issue, signal));
  }));

  server.registerTool('recheck', {
    title: 'Scan again and compare',
    description: 'Repeat the last scan and say which findings are gone, which are new and which are still there. Call it after changing code.',
    inputSchema: z.object({}),
    // The answer depends on what changed since the last call.
    annotations: { ...READ_ONLY, idempotentHint: false },
  }, (_args, ctx) => answer(ctx as Context, async (signal) => formatRecheck(await session.recheck(signal))));

  server.registerTool('list_rules', {
    title: 'List the rules',
    description: 'All rules, whether a default scan runs them, and how often their findings were real on other projects.',
    inputSchema: z.object({}),
    annotations: READ_ONLY,
  }, (_args, ctx) => answer(ctx as Context, async () => formatRules()));

  return server;
}

export function serve(root: string): void {
  const session = new Session(root);
  serveStdio(() => createServer(session), { onerror: (e) => console.error(e) });
  console.error(`code-evolution-lab ${packageJson.version}: MCP server for ${root}`);
}
