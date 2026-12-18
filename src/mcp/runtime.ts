import * as fs from 'fs';
import * as path from 'path';
import { fork, ChildProcess } from 'child_process';
import { McpToolCallResult } from './types';
import { WorkerExecuteRequest, WorkerExecuteResponse } from './worker';

export const DEFAULT_EXECUTION_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_HEAP_MB = 128;
export const DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 250;

/**
 * Accurate security status of a tool execution runtime.
 *
 * - 'fault-isolated': Separate child process with stripped env, piped stdio, and timeouts,
 *   but NO filesystem, child-process, worker-thread, or network restrictions.
 * - 'permission-restricted': Child process hardened with Node.js Permission Model
 *   (restricted FS read, denied FS write, denied child_process, denied worker_threads),
 *   plus V8 heap limit and execution timeout. Still NOT an OS-level security sandbox and
 *   does NOT restrict network access.
 */
export type ExecutionSecurityStatus = 'fault-isolated' | 'permission-restricted';

export type ExecutionRuntimeMode = 'auto' | 'permission-restricted' | 'fault-isolated';

export interface ExecutionRuntimeConfig {
  /** Runtime selection mode. Defaults to 'auto'. */
  mode?: ExecutionRuntimeMode;
  /** Maximum execution duration in milliseconds before the worker process is terminated. */
  timeoutMs?: number;
  /** Maximum V8 old-space heap size in megabytes (--max-old-space-size). */
  maxHeapMb?: number;
}

export interface ExecutionRuntimeCapabilities {
  permissionModelSupported: boolean;
  permissionFlag: '--permission' | '--experimental-permission' | null;
  maxOldSpaceSizeSupported: boolean;
}

export interface ResolvedExecutionLimits {
  timeoutMs: number;
  maxHeapMb: number;
}

export interface ExecutionRuntime {
  readonly name: string;
  readonly securityStatus: ExecutionSecurityStatus;
  execute(
    toolName: string,
    packagePath: string,
    requestPayload: WorkerExecuteRequest,
    limits: ResolvedExecutionLimits
  ): Promise<McpToolCallResult>;
}

/**
 * Detects runtime capabilities from actual Node environment flags rather than
 * hardcoded version assumptions.
 */
export function detectRuntimeCapabilities(
  allowedFlags: ReadonlySet<string> = process.allowedNodeEnvironmentFlags
): ExecutionRuntimeCapabilities {
  let permissionFlag: '--permission' | '--experimental-permission' | null = null;

  if (allowedFlags.has('--permission') && allowedFlags.has('--allow-fs-read')) {
    permissionFlag = '--permission';
  } else if (
    allowedFlags.has('--experimental-permission') &&
    allowedFlags.has('--allow-fs-read')
  ) {
    permissionFlag = '--experimental-permission';
  }

  return {
    permissionModelSupported: permissionFlag !== null,
    permissionFlag,
    maxOldSpaceSizeSupported: allowedFlags.has('--max-old-space-size'),
  };
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * Terminates the worker process (and its process group on POSIX platforms).
 *
 * On POSIX platforms (`process.platform !== 'win32'`), workers are spawned with
 * `detached: true` so they lead their own process group; signaling `-child.pid`
 * terminates the worker along with any grandchild processes spawned by package code.
 *
 * Windows does not support POSIX negative-PID process-group signaling via `process.kill`,
 * so it falls back to `child.kill('SIGKILL')` on the direct worker PID (grandchild
 * processes spawned in `fault-isolated` mode on Windows are not automatically terminated).
 */
function forceKillWorker(child: ChildProcess | undefined): void {
  if (!child) {
    return;
  }

  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // Fall through to direct child.kill if process group already exited or signaling failed
    }
  }

  if (!child.killed && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Best-effort process cleanup
    }
  }
}

/**
 * Shared child-process launcher for tool execution workers.
 * Provides process-level fault isolation, stripped environment, piped stdio,
 * graceful result shutdown with bounded SIGKILL fallback, timeout enforcement, and crash recovery.
 */
function runWorkerProcess(
  toolName: string,
  packagePath: string,
  requestPayload: WorkerExecuteRequest,
  timeoutMs: number,
  execArgv: string[],
  shutdownGraceMs: number = DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS
): Promise<McpToolCallResult> {
  const workerPath = path.join(__dirname, 'worker.js');
  const cwdPath = safeRealpath(packagePath);

  return new Promise((resolve) => {
    let settled = false;
    let awaitingGracefulExit = false;
    let timer: NodeJS.Timeout | undefined;
    let shutdownTimer: NodeJS.Timeout | undefined;
    let child: ChildProcess | undefined;

    const cleanupListenersAndTimers = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (shutdownTimer) {
        clearTimeout(shutdownTimer);
        shutdownTimer = undefined;
      }
      if (child) {
        child.removeAllListeners('message');
        child.removeAllListeners('error');
        child.removeAllListeners('exit');
      }
    };

    const finishImmediate = (result: McpToolCallResult) => {
      if (settled) return;
      settled = true;
      cleanupListenersAndTimers();
      forceKillWorker(child);
      resolve(result);
    };

    const finishAfterResult = (result: McpToolCallResult) => {
      if (settled || awaitingGracefulExit) return;
      awaitingGracefulExit = true;

      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (!child || child.exitCode !== null || child.signalCode !== null) {
        finishImmediate(result);
        return;
      }

      child.removeAllListeners('message');
      child.removeAllListeners('error');
      child.removeAllListeners('exit');

      child.once('exit', () => {
        if (settled) return;
        settled = true;
        cleanupListenersAndTimers();
        resolve(result);
      });

      shutdownTimer = setTimeout(() => {
        finishImmediate(result);
      }, shutdownGraceMs);
    };

    try {
      child = fork(workerPath, [], {
        cwd: cwdPath,
        env: { NODE_ENV: 'production' },
        execArgv,
        silent: true,
        detached: process.platform !== 'win32',
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      finishImmediate({
        content: [
          {
            type: 'text',
            text: `Error spawning execution worker for tool "${toolName}": ${message}`,
          },
        ],
        isError: true,
      });
      return;
    }

    // Drain child stdio pipes to prevent backpressure stalls while keeping host stdout clean
    child.stdout?.on('data', () => {});
    child.stderr?.on('data', () => {});

    timer = setTimeout(() => {
      if (settled || awaitingGracefulExit) return;
      finishImmediate({
        content: [
          {
            type: 'text',
            text: `Error executing tool "${toolName}": Execution timed out after ${timeoutMs}ms and worker was terminated.`,
          },
        ],
        isError: true,
      });
    }, timeoutMs);

    child.on('message', (msg: unknown) => {
      if (!msg || typeof msg !== 'object') return;
      const resp = msg as WorkerExecuteResponse;
      if (resp.type !== 'result') return;

      if (resp.ok) {
        finishAfterResult({
          content: [{ type: 'text', text: resp.resultText ?? 'undefined' }],
          isError: false,
        });
      } else {
        finishAfterResult({
          content: [
            {
              type: 'text',
              text: `Error executing tool "${toolName}": ${resp.errorMessage ?? 'Unknown execution error'}`,
            },
          ],
          isError: true,
        });
      }
    });

    child.on('error', (err: Error) => {
      finishImmediate({
        content: [
          {
            type: 'text',
            text: `Error executing tool "${toolName}": Worker process error: ${err.message}`,
          },
        ],
        isError: true,
      });
    });

    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      finishImmediate({
        content: [
          {
            type: 'text',
            text: `Error executing tool "${toolName}": Worker process exited unexpectedly (code: ${code}, signal: ${signal}).`,
          },
        ],
        isError: true,
      });
    });

    try {
      child.send(requestPayload);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      finishImmediate({
        content: [
          {
            type: 'text',
            text: `Error sending payload to execution worker for "${toolName}": ${message}`,
          },
        ],
        isError: true,
      });
    }
  });
}

/**
 * Baseline child-process runtime providing fault isolation without Node permission flags.
 */
export class ChildProcessExecutionRuntime implements ExecutionRuntime {
  readonly name = 'child-process';
  readonly securityStatus: ExecutionSecurityStatus = 'fault-isolated';
  private readonly capabilities: ExecutionRuntimeCapabilities;

  constructor(capabilities: ExecutionRuntimeCapabilities = detectRuntimeCapabilities()) {
    this.capabilities = capabilities;
  }

  execute(
    toolName: string,
    packagePath: string,
    requestPayload: WorkerExecuteRequest,
    limits: ResolvedExecutionLimits
  ): Promise<McpToolCallResult> {
    const execArgv: string[] = [];
    if (this.capabilities.maxOldSpaceSizeSupported && limits.maxHeapMb > 0) {
      execArgv.push(`--max-old-space-size=${Math.floor(limits.maxHeapMb)}`);
    }
    return runWorkerProcess(toolName, packagePath, requestPayload, limits.timeoutMs, execArgv);
  }
}

/**
 * Child-process runtime hardened with the Node.js Permission Model.
 *
 * Enforces:
 * - Read-only filesystem access limited to the worker script and extracted packagePath
 * - Denied filesystem writes (no --allow-fs-write)
 * - Denied child-process spawning (no --allow-child-process)
 * - Denied worker-thread creation (no --allow-worker)
 * - Denied FFI and WASI (no --allow-ffi / --allow-wasi)
 * - V8 old-space heap limit (--max-old-space-size) and execution timeout
 *
 * Limitations:
 * - Does NOT restrict network access (Node Permission Model has no network isolation)
 * - Does NOT cap non-V8 native/Buffer memory or OS-level syscalls from native addons
 * - NOT an OS-level security sandbox
 */
export class HardenedNodeExecutionRuntime implements ExecutionRuntime {
  readonly name = 'node-permission-child-process';
  readonly securityStatus: ExecutionSecurityStatus = 'permission-restricted';
  private readonly capabilities: ExecutionRuntimeCapabilities;

  constructor(capabilities: ExecutionRuntimeCapabilities = detectRuntimeCapabilities()) {
    if (!capabilities.permissionModelSupported || !capabilities.permissionFlag) {
      throw new Error('Node.js Permission Model is not supported by the current runtime.');
    }
    this.capabilities = capabilities;
  }

  execute(
    toolName: string,
    packagePath: string,
    requestPayload: WorkerExecuteRequest,
    limits: ResolvedExecutionLimits
  ): Promise<McpToolCallResult> {
    const workerPath = safeRealpath(path.join(__dirname, 'worker.js'));
    const canonicalPkgPath = path.resolve(packagePath);
    const realPkgPath = safeRealpath(canonicalPkgPath);

    const execArgv: string[] = [
      this.capabilities.permissionFlag!,
      `--allow-fs-read=${workerPath}`,
      `--allow-fs-read=${realPkgPath}`,
    ];

    if (canonicalPkgPath !== realPkgPath) {
      execArgv.push(`--allow-fs-read=${canonicalPkgPath}`);
    }

    if (this.capabilities.maxOldSpaceSizeSupported && limits.maxHeapMb > 0) {
      execArgv.push(`--max-old-space-size=${Math.floor(limits.maxHeapMb)}`);
    }

    return runWorkerProcess(toolName, realPkgPath, requestPayload, limits.timeoutMs, execArgv);
  }
}

/**
 * Deterministically selects the execution runtime based on explicit configuration
 * and detected Node.js runtime capabilities.
 */
export function selectExecutionRuntime(
  config: ExecutionRuntimeConfig = {},
  capabilities: ExecutionRuntimeCapabilities = detectRuntimeCapabilities()
): ExecutionRuntime {
  const mode: ExecutionRuntimeMode = config.mode ?? 'auto';

  if (mode === 'fault-isolated') {
    return new ChildProcessExecutionRuntime(capabilities);
  }

  // Both 'permission-restricted' and default ('auto') require the Node.js Permission Model.
  // Never silently downgrade to unrestricted fault-isolated execution.
  if (!capabilities.permissionModelSupported) {
    throw new Error(
      `Node.js Permission Model (--permission / --experimental-permission) is not supported by this runtime (${process.version}). ` +
        'Upgrade to a Node.js version with Permission Model support, or explicitly configure "fault-isolated" mode (less secure: no filesystem or child-process restrictions).'
    );
  }

  return new HardenedNodeExecutionRuntime(capabilities);
}
