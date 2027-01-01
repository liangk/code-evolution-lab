import { resolveRoot } from '../mcp/session';

/** Everything for people goes to stderr: stdout belongs to the protocol. */
export function mcpCommand(options: { root?: string }): void {
  const fail = (message: string) => { console.error(message); process.exitCode = 1; };
  // The rest of the command line tool runs on Node 18, the MCP SDK does not.
  if (Number(process.versions.node.split('.')[0]) < 20) return fail(`The MCP server needs Node.js 20 or later. This is ${process.version}.`);

  let root: string;
  try { root = resolveRoot(options.root); } catch (e) { return fail((e as Error).message); }

  let server: typeof import('../mcp/server');
  try {
    server = require('../mcp/server');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw e;
    return fail('The MCP SDK is not installed. It is an optional dependency, so an install with --omit=optional leaves it out. Install again without that.');
  }
  server.serve(root);
}
