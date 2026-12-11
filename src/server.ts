import { McpServer } from '@modelcontextprotocol/server';
import { createRequire } from 'node:module';
import { executeStreamTool } from './tools/execute-stream.js';
import { generateMarbleTool } from './tools/marble-diagram.js';
import { analyzeOperatorsTool } from './tools/analyze-operators.js';
import { detectMemoryLeakTool } from './tools/memory-leak.js';
import { suggestPatternTool } from './tools/suggest-pattern.js';
import { lintRxjsTool } from './tools/lint-rxjs.js';
import { ToolImplementation, RXJS_VERSION_TAG } from './types.js';

// Read version from package.json (single source of truth)
const require = createRequire(import.meta.url);
const { version } = require('../package.json') as { version: string };

export const SERVER_NAME = 'rxjs-mcp';
export const SERVER_VERSION = version;

/**
 * Environment variable that turns `execute_stream` on.
 *
 * `execute_stream` evaluates the caller's snippet with `new Function` inside a
 * worker thread. A worker thread shares the process's permissions, and the
 * names hidden from the snippet (`process`, `globalThis`, …) are reachable
 * again through `Function` itself (`Object.constructor('return process')()`),
 * so the snippet can read and write files, read environment variables, start
 * processes and open network connections as the user running this server.
 * The tool is therefore not registered unless this variable is exactly `1`.
 */
export const EXECUTE_STREAM_ENV = 'RXJS_MCP_ENABLE_EXECUTE_STREAM';

/** Whether `execute_stream` is enabled by the given environment. */
export function isExecuteStreamEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[EXECUTE_STREAM_ENV] === '1';
}

export interface CreateServerOptions {
  /**
   * Register `execute_stream`. Defaults to `isExecuteStreamEnabled()`, which
   * reads `RXJS_MCP_ENABLE_EXECUTE_STREAM` from the environment.
   */
  enableExecuteStream?: boolean;
}

/**
 * Returned to the client in the `initialize` response, so it is read before
 * any tool is chosen — earlier than the README and earlier than any tool
 * description. What it has to prevent is this server being read as an
 * authority on the caller's project: `lint_rxjs` and `detect_memory_leak`
 * match text rather than types, and the operator data is a bundled snapshot
 * rather than a live view of rxjs.dev. When `execute_stream` is enabled it
 * also has to say plainly that the snippet is not sandboxed.
 */
function buildInstructions(enableExecuteStream: boolean): string {
  const executeLine = enableExecuteStream
    ? `- execute_stream is NOT a sandbox. It evaluates the snippet in a Node.js worker thread with the same permissions as this server process: the snippet can read and write files, read environment variables, start processes and use the network. Only pass code you would run yourself. Snippets that import from the caller's project will not run, because the worker loads RxJS ${RXJS_VERSION_TAG} and nothing else from the project.`
    : `- execute_stream is disabled. It runs code with this server's permissions, so it is only registered when the server is started with ${EXECUTE_STREAM_ENV}=1.`;
  return [
    'This server inspects RxJS snippets. It does NOT run the caller\'s project.',
    '',
    'What it does NOT do:',
    executeLine,
    '- lint_rxjs and detect_memory_leak match source text with regular expressions. They have no type information, so they do not replace running eslint-plugin-rxjs-x in the project, and a result with no findings is not evidence that the code is correct.',
    `- analyze_operators and suggest_pattern read a bundled dataset pinned to RxJS ${RXJS_VERSION_TAG}. An operator this server does not report is an operator the dataset does not carry, NOT an operator that does not exist in RxJS.`,
    '- It does not fetch rxjs.dev at call time. The Official / Source / Guide links in the output are built from the operator name.',
    '',
    'Tool results carry links to rxjs.dev (authoritative, for humans), the pinned GitHub source (JSDoc and implementation, readable by a model), and a bilingual guide. Follow the source link when the exact semantics of an operator decide the answer.',
  ].join('\n');
}

/**
 * Every tool this server can expose, in the order they are advertised.
 * `execute_stream` is filtered out unless enabled.
 */
const tools: ToolImplementation[] = [
  executeStreamTool,
  generateMarbleTool,
  analyzeOperatorsTool,
  detectMemoryLeakTool,
  suggestPatternTool,
  lintRxjsTool,
];

/**
 * Create and configure the MCP server.
 *
 * This is the factory the stdio entry point hands to `serveStdio`, and the
 * same factory the protocol tests drive in-process through `createMcpHandler`.
 */
export function createServer(options: CreateServerOptions = {}): McpServer {
  const enableExecuteStream = options.enableExecuteStream ?? isExecuteStreamEnabled();

  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    { instructions: buildInstructions(enableExecuteStream) },
  );

  for (const { definition, handler } of tools) {
    if (definition.name === executeStreamTool.definition.name && !enableExecuteStream) {
      continue;
    }
    server.registerTool(
      definition.name,
      {
        description: definition.description,
        inputSchema: definition.inputSchema,
        annotations: definition.annotations,
      },
      async (args) => handler(args),
    );
  }

  return server;
}
