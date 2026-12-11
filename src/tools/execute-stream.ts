import { z } from 'zod';
import { Worker } from 'worker_threads';
import { fileURLToPath } from 'url';
import path from 'path';
import {
  ToolImplementation,
  ToolResponse,
  StreamExecutionResult,
  WorkerMessage,
} from '../types.js';

// Get the directory of this file
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Determine the worker path - handle both src (vitest) and dist (production) scenarios.
 *
 * Cross-platform: uses `path.sep` so that the check works on both POSIX (`/src/`)
 * and Windows (`\src\`). Splitting `__dirname` by `path.sep` and looking for
 * a `src` segment is more robust than substring matching against a hard-coded
 * `/src/` literal, which silently fails on Windows.
 */
function getWorkerPath(): string {
  const segments = __dirname.split(path.sep);
  if (segments.includes('src')) {
    // Running from src (e.g. vitest) — look for compiled worker in dist
    return path.resolve(__dirname, '..', '..', 'dist', 'tools', 'execute-stream-worker.js');
  }
  // Running from dist
  return path.join(__dirname, 'execute-stream-worker.js');
}

// Input schema
const inputSchema = z.object({
  code: z.string().describe('RxJS code to execute. Should return an Observable.'),
  takeCount: z.number().optional().default(10).describe('Maximum number of values to take from the stream'),
  timeout: z.number().optional().default(5000).describe('Timeout in milliseconds'),
  captureTimeline: z.boolean().optional().default(true).describe('Whether to capture emission timeline'),
  captureMemory: z.boolean().optional().default(false).describe('Whether to capture memory usage'),
});

/**
 * Create an empty/error result
 */
function createErrorResult(error: string, executionTime = 0): StreamExecutionResult {
  return {
    values: [],
    errors: [error],
    completed: false,
    timeline: [],
    executionTime,
    memoryUsage: { before: 0, after: 0, peak: 0 },
  };
}

/**
 * Execute RxJS code in a Worker thread.
 *
 * The worker keeps timers, infinite loops and heap growth away from the main
 * thread and lets the hard timeout terminate them. It is NOT a permission
 * boundary: the worker has the same file system, network, process and
 * environment access as the server.
 */
async function executeRxJSCodeInWorker(
  code: string,
  takeCount: number,
  timeoutMs: number
): Promise<StreamExecutionResult> {
  return new Promise((resolve) => {
    const workerPath = getWorkerPath();

    const worker = new Worker(workerPath, {
      workerData: { code, takeCount, timeoutMs },
    });

    // Set a hard timeout that will kill the worker
    const hardTimeout = setTimeout(() => {
      worker.terminate().then(() => {
        resolve(createErrorResult(
          `Execution forcefully terminated after ${timeoutMs}ms timeout`,
          timeoutMs
        ));
      });
    }, timeoutMs + 1000); // Give 1 extra second for graceful completion

    worker.on('message', (message: WorkerMessage) => {
      clearTimeout(hardTimeout);

      if (message.success && message.result) {
        const result = message.result;
        resolve({
          values: result.values,
          errors: result.errors,
          completed: result.completed && !result.hasError,
          timeline: result.timeline,
          executionTime: result.executionTime,
          memoryUsage: result.memoryUsage,
        });
      } else {
        resolve(createErrorResult(message.error || 'Unknown worker error'));
      }

      worker.terminate();
    });

    // The listener argument is typed `unknown` from @types/node 26 onward — the
    // EventEmitter overloads no longer promise an Error — so the message is read
    // through a narrowing check instead of off the parameter. This also holds on
    // @types/node 20, where the parameter was already an Error.
    worker.on('error', (error: unknown) => {
      clearTimeout(hardTimeout);
      const message = error instanceof Error ? error.message : String(error);
      resolve(createErrorResult(message || 'Worker execution error'));
      worker.terminate();
    });

    worker.on('exit', (code) => {
      clearTimeout(hardTimeout);
      if (code !== 0) {
        resolve(createErrorResult(`Worker stopped with exit code ${code}`));
      }
    });
  });
}

/**
 * Format execution result for display
 */
function formatResult(
  result: StreamExecutionResult,
  captureTimeline: boolean,
  captureMemory: boolean
): string {
  const parts: string[] = [];
  const hasErrors = result.errors.length > 0;

  // Execution summary
  parts.push('## Stream Execution Result\n');

  // Status
  if (hasErrors && !result.completed) {
    parts.push('**Status:** ❌ Error');
  } else if (hasErrors && result.completed) {
    parts.push('**Status:** ⚠️ Completed with errors');
  } else if (result.completed) {
    parts.push('**Status:** ✅ Completed');
  } else {
    parts.push('**Status:** ⚠️ Not completed');
  }

  parts.push(`**Execution Time:** ${result.executionTime}ms`);
  parts.push(`**Values Emitted:** ${result.values.length}`);
  if (hasErrors) {
    parts.push(`**Errors:** ${result.errors.length}`);
  }
  parts.push('');

  // Emitted values
  if (result.values.length > 0) {
    parts.push('### Emitted Values');
    parts.push('```json');
    parts.push(JSON.stringify(result.values, null, 2));
    parts.push('```');
    parts.push('');
  }

  // Errors
  if (hasErrors) {
    parts.push('### Errors');
    result.errors.forEach((error, i) => {
      parts.push(`${i + 1}. ${error}`);
    });
    parts.push('');
  }

  // Timeline
  if (captureTimeline && result.timeline.length > 0) {
    parts.push('### Emission Timeline');
    parts.push('```');
    result.timeline.forEach(event => {
      const marker = event.type === 'next' ? '→' : event.type === 'error' ? '✗' : '|';
      const value = event.value !== undefined ? ` ${JSON.stringify(event.value)}` : '';
      parts.push(`${event.time.toString().padStart(5)}ms ${marker}${value}`);
    });
    parts.push('```');
    parts.push('');
  }

  // Memory usage
  if (captureMemory && result.memoryUsage) {
    parts.push('### Memory Usage');
    const beforeMB = (result.memoryUsage.before / 1024 / 1024).toFixed(2);
    const afterMB = (result.memoryUsage.after / 1024 / 1024).toFixed(2);
    const deltaMB = ((result.memoryUsage.after - result.memoryUsage.before) / 1024 / 1024).toFixed(2);
    parts.push(`- Before: ${beforeMB} MB`);
    parts.push(`- After: ${afterMB} MB`);
    parts.push(`- Delta: ${deltaMB} MB`);
  }

  return parts.join('\n');
}

// Tool implementation
export const executeStreamTool: ToolImplementation = {
  definition: {
    name: 'execute_stream',
    description: 'Execute an RxJS snippet and capture the stream emissions, timeline, and performance metrics. WARNING: this is not a sandbox. The snippet runs in a Node.js worker thread with the same permissions as this server process, so it can read and write files, read environment variables, start processes and use the network. Only pass code you would run yourself.',
    inputSchema: inputSchema,
    // The snippet is arbitrary code with the server's permissions, so none of
    // the read-only / idempotent promises hold. Clients use these hints to
    // decide whether to ask the user before a call.
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  handler: async (args: unknown): Promise<ToolResponse> => {
    const input = inputSchema.parse(args);

    try {
      const result = await executeRxJSCodeInWorker(
        input.code,
        input.takeCount,
        input.timeout
      );

      const formatted = formatResult(result, input.captureTimeline, input.captureMemory);

      return {
        content: [{ type: 'text', text: formatted }],
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      return {
        content: [{
          type: 'text',
          text: `## Execution Error\n\n${errorMessage}\n\n### Troubleshooting\n- Check syntax errors in the code\n- Ensure the code returns an Observable\n- Verify operator usage and imports`,
        }],
      };
    }
  },
};
