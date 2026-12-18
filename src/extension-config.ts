import { parsePackageSpec } from './npm/registry';

export const CONFIGURED_PACKAGES_KEY = 'toolloom.configuredPackages';

/**
 * Minimal persistence interface compatible with vscode.Memento (context.workspaceState).
 */
export interface PackageStateStore {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

/**
 * Standard MCP client configuration structure for stdio servers.
 */
export interface McpServerConfigJson {
  mcpServers: {
    toolloom: {
      command: string;
      args: string[];
    };
  };
}

/**
 * Reads the persisted list of verified package specifications (`name@version`).
 */
export function getConfiguredPackages(store: PackageStateStore): string[] {
  const stored = store.get<unknown>(CONFIGURED_PACKAGES_KEY, []);
  if (!Array.isArray(stored)) {
    return [];
  }
  return stored.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

/**
 * Deterministically adds or updates a verified `name@version` specification in persistence.
 * - Avoids duplicate entries.
 * - Replaces any older version of the same package name with the newly verified version.
 */
export async function addConfiguredPackage(
  store: PackageStateStore,
  resolvedName: string,
  resolvedVersion: string
): Promise<string[]> {
  const exactSpec = `${resolvedName}@${resolvedVersion}`;
  const current = getConfiguredPackages(store);

  const filtered = current.filter((entry) => {
    try {
      return parsePackageSpec(entry).name !== resolvedName;
    } catch {
      return entry !== exactSpec;
    }
  });

  const next = [...filtered, exactSpec];
  await store.update(CONFIGURED_PACKAGES_KEY, next);
  return next;
}

/**
 * Removes a single configured package specification (`name@version`) from persistence,
 * preserving deterministic ordering of remaining packages.
 */
export async function removeConfiguredPackage(
  store: PackageStateStore,
  packageSpec: string
): Promise<string[]> {
  const current = getConfiguredPackages(store);
  const next = current.filter((entry) => entry !== packageSpec);
  await store.update(CONFIGURED_PACKAGES_KEY, next);
  return next;
}

/**
 * Clears all configured package specifications from persistence.
 */
export async function clearConfiguredPackages(store: PackageStateStore): Promise<string[]> {
  await store.update(CONFIGURED_PACKAGES_KEY, []);
  return [];
}

/**
 * Generates a standard MCP stdio server configuration for the configured packages
 * using the standalone `out/mcp/stdio-cli.js` entrypoint.
 *
 * `--allow-partial` is always passed: every configured package was already verified
 * when it was added, so a later startup failure for one package (registry outage,
 * unpublished version) should not take down the tools of all the others. The server
 * still exits with an error if no package loads at all.
 */
export function generateMcpConfig(
  cliEntrypointPath: string,
  packages: string[]
): McpServerConfigJson {
  const args: string[] = [cliEntrypointPath, '--allow-partial'];
  for (const pkg of packages) {
    args.push('--package', pkg);
  }

  return {
    mcpServers: {
      toolloom: {
        command: 'node',
        args,
      },
    },
  };
}
