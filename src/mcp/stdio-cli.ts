import { ToolloomOrchestrator, ToolloomOrchestratorOptions } from '../orchestrator';
import { McpServer, StdioMcpTransport } from './server';

export interface StdioCliOptions {
  packages: string[];
  allowPartial: boolean;
  help: boolean;
}

export interface RunStdioCliDeps {
  orchestratorOptions?: ToolloomOrchestratorOptions;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
  exit?: (code: number) => void;
}

const USAGE_TEXT = `Usage: node out/mcp/stdio-cli.js [options]

Options:
  -p, --package <spec>   Load an npm package (e.g. lodash, lodash@4.17.21, @scope/pkg@1.2.3).
                         May be specified multiple times.
      --allow-partial    Continue starting the server if some packages fail to load.
  -h, --help             Show this help message.
`;

/**
 * Parses CLI arguments for the standalone Toolloom MCP stdio entrypoint.
 */
export function parseCliArgs(argv: string[]): StdioCliOptions {
  const packages: string[] = [];
  let allowPartial = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--allow-partial') {
      allowPartial = true;
    } else if (arg === '--package' || arg === '-p') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error(`Missing package specification after "${arg}".`);
      }
      packages.push(next);
      i++;
    } else if (arg.startsWith('--package=')) {
      const value = arg.slice('--package='.length).trim();
      if (!value) {
        throw new Error('Package specification after "--package=" cannot be empty.');
      }
      packages.push(value);
    } else if (arg.startsWith('-p=')) {
      const value = arg.slice('-p='.length).trim();
      if (!value) {
        throw new Error('Package specification after "-p=" cannot be empty.');
      }
      packages.push(value);
    } else {
      throw new Error(`Unknown or unexpected argument: "${arg}".`);
    }
  }

  return { packages, allowPartial, help };
}

/**
 * Runs the standalone Toolloom MCP stdio server lifecycle:
 * 1. Parses CLI arguments
 * 2. Loads requested packages via ToolloomOrchestrator
 * 3. Attaches McpServer to StdioMcpTransport
 * 4. Cleans up server, registry, and workspaces on SIGINT, SIGTERM, or stdin EOF
 */
export async function runStdioCli(
  argv: string[] = process.argv.slice(2),
  deps: RunStdioCliDeps = {}
): Promise<void> {
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const exit = deps.exit ?? ((code: number) => process.exit(code));

  const logError = (msg: string) => {
    stderr.write(`[toolloom] ${msg}\n`);
  };

  let cliOptions: StdioCliOptions;
  try {
    cliOptions = parseCliArgs(argv);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logError(`Argument error: ${message}`);
    stderr.write(`\n${USAGE_TEXT}`);
    exit(1);
    return;
  }

  if (cliOptions.help) {
    stderr.write(USAGE_TEXT);
    exit(0);
    return;
  }

  const orchestrator = new ToolloomOrchestrator(deps.orchestratorOptions);
  const server = new McpServer({ registry: orchestrator.getToolRegistry() });
  const transport = new StdioMcpTransport(stdin, stdout);

  let shuttingDown = false;
  const shutdown = async (exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;

    try {
      await server.stop();
    } catch (err: unknown) {
      logError(`Error stopping MCP server: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      await orchestrator.dispose();
    } catch (err: unknown) {
      logError(`Error disposing orchestrator: ${err instanceof Error ? err.message : String(err)}`);
    }

    exit(exitCode);
  };

  // Load all requested packages before accepting MCP requests
  const failedPackages: string[] = [];
  for (const pkgSpec of cliOptions.packages) {
    try {
      logError(`Loading package "${pkgSpec}"...`);
      const record = await orchestrator.loadPackage(pkgSpec);
      logError(
        `Loaded ${record.packageInfo.name}@${record.packageInfo.version} ` +
          `(${record.tools.length} tool(s), security: ${record.securityStatus}).`
      );
      if (record.analysis.warnings?.length) {
        for (const warning of record.analysis.warnings) {
          logError(`Warning [${record.packageInfo.name}]: [${warning.code}] ${warning.message}`);
        }
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logError(`Failed to load package "${pkgSpec}": ${message}`);
      failedPackages.push(pkgSpec);
      if (!cliOptions.allowPartial) {
        await orchestrator.dispose();
        exit(1);
        return;
      }
    }
  }

  if (failedPackages.length > 0) {
    // Only reachable with --allow-partial.
    if (failedPackages.length === cliOptions.packages.length) {
      logError('No packages could be loaded; refusing to start an MCP server with no tools.');
      await orchestrator.dispose();
      exit(1);
      return;
    }
    logError(
      `Continuing without ${failedPackages.length} package(s) because --allow-partial is set: ` +
        failedPackages.join(', ')
    );
  }

  // Register lifecycle signal and EOF cleanup handlers
  const onSigInt = () => void shutdown(0);
  const onSigTerm = () => void shutdown(0);
  const onStdinClose = () => void shutdown(0);
  const onBeforeExit = () => void shutdown(0);

  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);
  stdin.once('close', onStdinClose);
  process.once('beforeExit', onBeforeExit);

  try {
    await server.start(transport);
    logError(
      `MCP stdio server ready (${orchestrator.getToolRegistry().getAll().length} tool(s) registered).`
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logError(`Failed to start MCP server: ${message}`);
    await shutdown(1);
  }
}

if (require.main === module) {
  void runStdioCli(process.argv.slice(2));
}
