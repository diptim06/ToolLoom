import * as fs from 'fs';
import * as path from 'path';
import { spawn, spawnSync, ChildProcess } from 'child_process';

export const DEFAULT_INSTALL_TIMEOUT_MS = 90_000;
export const MAX_OUTPUT_BYTES = 64 * 1024; // 64 KB
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org/';

export type DependencyInstallStatus = 'skipped' | 'installed' | 'failed';

export interface DependencyInstallOptions {
  /** Maximum installation duration in milliseconds before timeout. Defaults to 45,000ms. */
  timeoutMs?: number;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
  /** Optional custom environment dictionary (defaults to sanitized host env). */
  env?: NodeJS.ProcessEnv;
  /** Optional npm executable override (for testing or custom paths). */
  npmExecutable?: string;
  /** Maximum bytes captured from stdout and stderr. Defaults to 64 KB. */
  maxOutputBytes?: number;
  /** Explicit registry URL to enforce. Defaults to process.env.NPM_CONFIG_REGISTRY or https://registry.npmjs.org/. */
  registry?: string;
  /** Optional explicit path to user configuration file. */
  userConfig?: string;
}

export interface DependencyInstallResult {
  status: DependencyInstallStatus;
  dependencyCount: number;
  durationMs: number;
  dependencies: string[];
  skippedReason?: string;
  error?: string;
  stdout?: string;
  stderr?: string;
}

/**
 * Resolves the npm executable name based on the operating system platform.
 * Windows requires `npm.cmd`, while POSIX systems use `npm`.
 */
export function resolveNpmExecutable(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'npm.cmd' : 'npm';
}

/**
 * Builds a strictly sanitized environment dictionary for npm execution.
 * Retains only essential system paths, temporary directory locations, and home dirs
 * required for npm internal operations. Explicitly filters out secrets, cloud tokens,
 * and auth credentials.
 */
export function buildSanitizedNpmEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const allowedExactKeys = new Set([
    'PATH',
    'Path',
    'SHELL',
    'COMSPEC',
    'ComSpec',
    'PATHEXT',
    'pathext',
    'SYSTEMROOT',
    'SystemRoot',
    'WINDIR',
    'windir',
    'TMPDIR',
    'TMP',
    'TEMP',
    'HOME',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'LOCALAPPDATA',
    'APPDATA',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TERM',
  ]);

  const sanitized: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
  };

  for (const [key, val] of Object.entries(sourceEnv)) {
    if (val === undefined || val === '') {
      continue;
    }

    const upper = key.toUpperCase();

    // Filter out known secret and authentication token patterns
    if (
      upper.includes('SECRET') ||
      upper.includes('TOKEN') ||
      upper.includes('KEY') ||
      upper.includes('AUTH') ||
      upper.startsWith('AWS_') ||
      upper.startsWith('AZURE_') ||
      upper.startsWith('GOOGLE_') ||
      upper.startsWith('GCP_') ||
      upper.startsWith('SSH_') ||
      upper.startsWith('VSCODE_') ||
      upper.startsWith('GITHUB_') ||
      upper.startsWith('GH_') ||
      upper.startsWith('NPM_CONFIG_//')
    ) {
      continue;
    }

    if (allowedExactKeys.has(key)) {
      sanitized[key] = val;
    }
  }

  return sanitized;
}

/**
 * Safely appends incoming buffer chunks up to `maxBytes`, truncating remaining data.
 */
function appendTruncated(current: Buffer, chunk: Buffer | Uint8Array, maxBytes: number): Buffer {
  if (current.length >= maxBytes) {
    return current;
  }
  const remaining = maxBytes - current.length;
  const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  return Buffer.concat([current, slice]);
}

/**
 * Cross-platform process tree killer.
 * On Windows, invokes `taskkill /pid <pid> /T /F` to terminate the entire process hierarchy.
 * On POSIX, sends SIGKILL to the process group if detached, or to child directly.
 * Also destroys stdio streams to unblock close events and prevent indefinite hanging.
 */
export function terminateProcessTree(child: ChildProcess, detached: boolean): void {
  if (!child.pid) {
    return;
  }
  const pid = child.pid;

  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', pid.toString(), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
    } catch {
      // Fallback to direct kill
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  } else {
    // POSIX
    if (detached) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    } else {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }

  // Destroy stdio stream descriptors so 'close' does not stall on orphan pipes
  try {
    child.stdout?.destroy();
  } catch {
    // ignore
  }
  try {
    child.stderr?.destroy();
  } catch {
    // ignore
  }
}

/**
 * Installs only production runtime dependencies into an already-extracted npm package workspace.
 *
 * Requirements:
 * - Inspects package.json; skips installation if `dependencies` is absent or empty.
 * - Invokes npm with `--registry=... --omit=dev --ignore-scripts --no-audit --no-fund --package-lock=false --no-workspaces`.
 * - Strictly isolates environment variables, removing credentials and unrelated secrets.
 * - Quarantines package-local `.npmrc` during execution to prevent unauthorized config overrides.
 * - Enforces timeout (default 45s) and supports AbortSignal cancellation with process-tree termination.
 * - Caps captured output buffers at 64 KB.
 * - Never executes package lifecycle scripts.
 * - Cleans up partial `node_modules` on failure, timeout, or cancellation before returning.
 */
export async function installProductionDependencies(
  packagePath: string,
  options: DependencyInstallOptions = {}
): Promise<DependencyInstallResult> {
  const startTime = Date.now();
  const pkgJsonPath = path.join(packagePath, 'package.json');
  const nodeModulesPath = path.join(packagePath, 'node_modules');
  const nodeModulesExistedBefore = fs.existsSync(nodeModulesPath);

  const localNpmrcPath = path.join(packagePath, '.npmrc');
  const quarantineNpmrcPath = path.join(packagePath, '.npmrc.toolloom_quarantine');
  let quarantinedNpmrc = false;
  let originalPackageJsonRaw: string | null = null;

  function restoreNpmrc(): void {
    if (quarantinedNpmrc) {
      try {
        if (fs.existsSync(quarantineNpmrcPath)) {
          fs.renameSync(quarantineNpmrcPath, localNpmrcPath);
        }
      } catch {
        // ignore restore errors
      }
      quarantinedNpmrc = false;
    }
  }

  function restorePackageJson(): void {
    if (originalPackageJsonRaw !== null) {
      try {
        fs.writeFileSync(pkgJsonPath, originalPackageJsonRaw, 'utf8');
      } catch {
        // ignore restore errors
      }
      originalPackageJsonRaw = null;
    }
  }

  function cleanPartialNodeModules(): void {
    try {
      if (fs.existsSync(nodeModulesPath)) {
        fs.rmSync(nodeModulesPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    } catch {
      // ignore cleanup errors
    }
  }

  if (!fs.existsSync(pkgJsonPath)) {
    return {
      status: 'failed',
      dependencyCount: 0,
      durationMs: Date.now() - startTime,
      dependencies: [],
      error: `Cannot install dependencies: package.json not found in "${packagePath}".`,
    };
  }

  let packageJson: Record<string, unknown>;
  try {
    const raw = fs.readFileSync(pkgJsonPath, 'utf8');
    packageJson = JSON.parse(raw);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      status: 'failed',
      dependencyCount: 0,
      durationMs: Date.now() - startTime,
      dependencies: [],
      error: `Failed to parse package.json in "${packagePath}": ${message}`,
    };
  }

  // 1. Inspect package.json dependencies
  const rawDeps = packageJson.dependencies;
  if (!rawDeps || typeof rawDeps !== 'object' || Array.isArray(rawDeps)) {
    return {
      status: 'skipped',
      dependencyCount: 0,
      durationMs: Date.now() - startTime,
      dependencies: [],
      skippedReason: 'Package has no "dependencies" declaration in package.json.',
    };
  }

  const dependencies = Object.keys(rawDeps);
  const dependencyCount = dependencies.length;

  if (dependencyCount === 0) {
    return {
      status: 'skipped',
      dependencyCount: 0,
      durationMs: Date.now() - startTime,
      dependencies: [],
      skippedReason: 'Package "dependencies" dictionary is empty.',
    };
  }

  // 2. Check early cancellation
  if (options.signal?.aborted) {
    cleanPartialNodeModules();
    return {
      status: 'failed',
      dependencyCount,
      durationMs: Date.now() - startTime,
      dependencies,
      error: 'Dependency installation was cancelled before starting.',
    };
  }

  // 3. Quarantine package-local .npmrc so it cannot hijack npm config or registry
  if (fs.existsSync(localNpmrcPath)) {
    try {
      fs.renameSync(localNpmrcPath, quarantineNpmrcPath);
      quarantinedNpmrc = true;
    } catch {
      // ignore quarantine failure
    }
  }

  // 3b. Temporarily omit devDependencies from package.json so npm does not fetch
  // the entire devDependencies idealTree from the registry when installing with --omit=dev.
  const rawDevDeps = packageJson.devDependencies;
  if (
    rawDevDeps &&
    typeof rawDevDeps === 'object' &&
    !Array.isArray(rawDevDeps) &&
    Object.keys(rawDevDeps).length > 0
  ) {
    try {
      originalPackageJsonRaw = fs.readFileSync(pkgJsonPath, 'utf8');
      const stripped = { ...packageJson };
      delete stripped.devDependencies;
      fs.writeFileSync(pkgJsonPath, JSON.stringify(stripped, null, 2), 'utf8');
    } catch {
      originalPackageJsonRaw = null;
    }
  }

  // 4. Prepare spawn execution parameters
  const npmCmd = options.npmExecutable || resolveNpmExecutable();
  const env = options.env ?? buildSanitizedNpmEnv();
  const envTimeout = Number(process.env.TOOLLOOM_INSTALL_TIMEOUT_MS);
  const timeoutMs =
    options.timeoutMs ??
    (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_INSTALL_TIMEOUT_MS);
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const envRegistry = options.env ? options.env.NPM_CONFIG_REGISTRY : process.env.NPM_CONFIG_REGISTRY;
  const registryUrl = options.registry || envRegistry || DEFAULT_NPM_REGISTRY;

  const args: string[] = [
    'install',
    `--registry=${registryUrl}`,
    '--omit=dev',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--package-lock=false',
    '--no-workspaces',
  ];

  if (options.userConfig) {
    args.push(`--userconfig=${options.userConfig}`);
  }

  const isWindows = process.platform === 'win32';
  const detached = !isWindows;

  return new Promise<DependencyInstallResult>((resolve) => {
    let stdoutBuffer: Buffer = Buffer.alloc(0);
    let stderrBuffer: Buffer = Buffer.alloc(0);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    let forceExitTimer: NodeJS.Timeout | null = null;
    let abortListener: (() => void) | null = null;

    function resolveOnce(result: DependencyInstallResult): void {
      if (settled) {
        return;
      }
      settled = true;

      if (timer) clearTimeout(timer);
      if (forceExitTimer) clearTimeout(forceExitTimer);
      if (options.signal && abortListener) {
        options.signal.removeEventListener('abort', abortListener);
      }

      // Restore package-local .npmrc and original package.json
      restoreNpmrc();
      restorePackageJson();

      // On failure, timeout, or cancellation: remove partial node_modules
      if (result.status === 'failed') {
        cleanPartialNodeModules();
      }

      resolve(result);
    }

    let child: ChildProcess;
    try {
      child = spawn(npmCmd, args, {
        cwd: packagePath,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached,
      });
    } catch (spawnErr: unknown) {
      const message = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
      resolveOnce({
        status: 'failed',
        dependencyCount,
        durationMs: Date.now() - startTime,
        dependencies,
        error: `Failed to spawn npm executable "${npmCmd}": ${message}`,
      });
      return;
    }

    function initiateTermination(isTimeout: boolean, isAbort: boolean): void {
      if (isTimeout) timedOut = true;
      if (isAbort) aborted = true;

      terminateProcessTree(child, detached);

      // Watchdog: prevent indefinite hang if stdio streams fail to close
      if (!forceExitTimer) {
        forceExitTimer = setTimeout(() => {
          const durationMs = Date.now() - startTime;
          const stdout = stdoutBuffer.toString('utf8');
          const stderr = stderrBuffer.toString('utf8');
          const errorMsg = timedOut
            ? `Dependency installation timed out after ${timeoutMs}ms and was terminated.`
            : 'Dependency installation was cancelled.';

          resolveOnce({
            status: 'failed',
            dependencyCount,
            durationMs,
            dependencies,
            error: errorMsg,
            stdout,
            stderr,
          });
        }, 1500);
      }
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        initiateTermination(true, false);
      }, timeoutMs);
    }

    if (options.signal) {
      abortListener = () => {
        initiateTermination(false, true);
      };
      options.signal.addEventListener('abort', abortListener, { once: true });
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer = appendTruncated(stdoutBuffer, chunk, maxOutputBytes);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuffer = appendTruncated(stderrBuffer, chunk, maxOutputBytes);
    });

    child.on('error', (err: Error) => {
      resolveOnce({
        status: 'failed',
        dependencyCount,
        durationMs: Date.now() - startTime,
        dependencies,
        error: `npm process error: ${err.message}`,
        stdout: stdoutBuffer.toString('utf8'),
        stderr: stderrBuffer.toString('utf8'),
      });
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      const durationMs = Date.now() - startTime;
      const stdout = stdoutBuffer.toString('utf8');
      const stderr = stderrBuffer.toString('utf8');

      if (timedOut) {
        resolveOnce({
          status: 'failed',
          dependencyCount,
          durationMs,
          dependencies,
          error: `Dependency installation timed out after ${timeoutMs}ms and was terminated.`,
          stdout,
          stderr,
        });
        return;
      }

      if (aborted) {
        resolveOnce({
          status: 'failed',
          dependencyCount,
          durationMs,
          dependencies,
          error: 'Dependency installation was cancelled.',
          stdout,
          stderr,
        });
        return;
      }

      if (code !== 0) {
        const errorDetail = stderr.trim() || stdout.trim() || `exit code ${code} / signal ${signal}`;
        resolveOnce({
          status: 'failed',
          dependencyCount,
          durationMs,
          dependencies,
          error: `npm install failed (${errorDetail}).`,
          stdout,
          stderr,
        });
        return;
      }

      // Verify node_modules was created
      if (!fs.existsSync(nodeModulesPath)) {
        resolveOnce({
          status: 'failed',
          dependencyCount,
          durationMs,
          dependencies,
          error: `npm install completed with code 0 but "node_modules" was not found in "${packagePath}".`,
          stdout,
          stderr,
        });
        return;
      }

      resolveOnce({
        status: 'installed',
        dependencyCount,
        durationMs,
        dependencies,
        stdout,
        stderr,
      });
    });
  });
}
