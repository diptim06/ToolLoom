import { pathToFileURL } from 'url';

export interface WorkerExecuteRequest {
  type: 'execute';
  modulePath: string;
  exportName: string;
  positionalArgs?: unknown[];
  dictArg?: Record<string, unknown>;
  usePositional: boolean;
}

export interface WorkerExecuteResponse {
  type: 'result';
  ok: boolean;
  resultText?: string;
  errorMessage?: string;
}

function sendAndExit(response: WorkerExecuteResponse, exitCode = 0): void {
  if (typeof process.send === 'function') {
    const fallbackTimer = setTimeout(() => {
      process.exit(exitCode);
    }, 100);
    fallbackTimer.unref();

    try {
      process.send(response, undefined, undefined, () => {
        clearTimeout(fallbackTimer);
        process.exit(exitCode);
      });
    } catch {
      clearTimeout(fallbackTimer);
      process.exit(exitCode);
    }
  } else {
    process.exit(exitCode);
  }
}

function formatExecutionResult(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value === undefined) {
    return 'undefined';
  }
  try {
    const serialized = JSON.stringify(value, null, 2);
    return serialized !== undefined ? serialized : String(value);
  } catch {
    return String(value);
  }
}

async function loadModule(modulePath: string): Promise<unknown> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require(modulePath);
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code === 'ERR_REQUIRE_ESM') {
      return await import(pathToFileURL(modulePath).href);
    }
    throw err;
  }
}

function extractCallableExport(mod: unknown, exportName: string): unknown {
  if (exportName === 'default') {
    if (mod && typeof mod === 'object' && 'default' in mod) {
      return (mod as Record<string, unknown>).default;
    }
    return mod;
  }

  if (mod && typeof mod === 'object' && exportName in mod) {
    return (mod as Record<string, unknown>)[exportName];
  }

  if (
    mod &&
    typeof mod === 'object' &&
    'default' in mod &&
    (mod as Record<string, unknown>).default &&
    typeof (mod as Record<string, unknown>).default === 'object' &&
    exportName in ((mod as Record<string, unknown>).default as Record<string, unknown>)
  ) {
    return ((mod as Record<string, unknown>).default as Record<string, unknown>)[exportName];
  }

  return undefined;
}

let settled = false;

process.on('uncaughtException', (err: Error) => {
  if (settled) return;
  settled = true;
  sendAndExit(
    {
      type: 'result',
      ok: false,
      errorMessage: err instanceof Error ? err.message : String(err),
    },
    1
  );
});

process.on('unhandledRejection', (reason: unknown) => {
  if (settled) return;
  settled = true;
  sendAndExit(
    {
      type: 'result',
      ok: false,
      errorMessage: reason instanceof Error ? reason.message : String(reason),
    },
    1
  );
});

process.on('message', async (msg: unknown) => {
  if (settled) return;
  if (!msg || typeof msg !== 'object' || (msg as WorkerExecuteRequest).type !== 'execute') {
    return;
  }

  const req = msg as WorkerExecuteRequest;

  try {
    const mod = await loadModule(req.modulePath);
    const fn = extractCallableExport(mod, req.exportName);

    if (typeof fn !== 'function') {
      settled = true;
      sendAndExit(
        {
          type: 'result',
          ok: false,
          errorMessage: `Export "${req.exportName}" is not a callable function (got ${typeof fn}).`,
        },
        0
      );
      return;
    }

    let executionResult: unknown;
    if (req.usePositional) {
      const args = Array.isArray(req.positionalArgs) ? req.positionalArgs : [];
      executionResult = await (fn as (...args: unknown[]) => unknown)(...args);
    } else {
      executionResult = await (fn as (arg?: unknown) => unknown)(req.dictArg);
    }

    settled = true;
    sendAndExit(
      {
        type: 'result',
        ok: true,
        resultText: formatExecutionResult(executionResult),
      },
      0
    );
  } catch (err: unknown) {
    if (settled) return;
    settled = true;
    sendAndExit(
      {
        type: 'result',
        ok: false,
        errorMessage: err instanceof Error ? err.message : String(err),
      },
      0
    );
  }
});
