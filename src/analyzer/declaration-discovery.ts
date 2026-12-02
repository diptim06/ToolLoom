import * as fs from 'fs';
import * as path from 'path';

/** Directories to exclude when discovering TypeScript declaration files. */
const IGNORED_DIRECTORY_NAMES = new Set([
  'node_modules',
  '.git',
  'test',
  'tests',
  '__tests__',
  'example',
  'examples',
  'coverage',
  '.nyc_output',
  'fixtures',
  'fixture',
  'spec',
  'specs',
  'docs',
  'documentation',
  'benchmarks',
  'benchmark',
]);

/**
 * Checks if a candidate path exists as a declaration file, trying common
 * extension variations if the candidate lacks a `.d.ts` extension.
 */
function resolveCandidateFile(packagePath: string, targetPath: string): string | null {
  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(packagePath, targetPath);

  // Direct match
  if (fs.existsSync(resolved)) {
    try {
      if (fs.statSync(resolved).isFile()) {
        return resolved;
      }
    } catch {
      return null;
    }
  }

  // If missing .d.ts extension
  const extensionsToTry = ['.d.ts', '.d.mts', '.d.cts'];
  for (const ext of extensionsToTry) {
    const withExt = `${resolved}${ext}`;
    if (fs.existsSync(withExt)) {
      return withExt;
    }
  }

  // Directory target pointing to index.d.ts
  const asIndex = path.join(resolved, 'index.d.ts');
  if (fs.existsSync(asIndex)) {
    return asIndex;
  }

  // JavaScript entry point mapped to sibling declaration file (.js -> .d.ts)
  const mappedJs = resolved.replace(/\.(?:m|c)?js$/, '.d.ts');
  if (mappedJs !== resolved && fs.existsSync(mappedJs)) {
    return mappedJs;
  }

  return null;
}

/**
 * Extracts candidate declaration paths from the `exports` field of package.json.
 * Prioritizes the main root export ('.') before subpath exports.
 */
function extractExportsDeclarations(packagePath: string, exportsField: unknown): string[] {
  const rootCandidates: string[] = [];
  const subpathCandidates: string[] = [];

  const inspectConditionObject = (obj: Record<string, unknown>, isRoot: boolean) => {
    // Check direct 'types' condition
    if (typeof obj.types === 'string') {
      const resolved = resolveCandidateFile(packagePath, obj.types);
      if (resolved) {
        (isRoot ? rootCandidates : subpathCandidates).push(resolved);
      }
    }

    // Check nested condition objects (e.g. import.types, require.types, default.types)
    for (const [key, val] of Object.entries(obj)) {
      if (key !== 'types' && val && typeof val === 'object' && !Array.isArray(val)) {
        inspectConditionObject(val as Record<string, unknown>, isRoot);
      }
    }
  };

  if (typeof exportsField === 'string') {
    const resolved = resolveCandidateFile(packagePath, exportsField);
    if (resolved && (resolved.endsWith('.d.ts') || resolved.endsWith('.d.mts') || resolved.endsWith('.d.cts'))) {
      rootCandidates.push(resolved);
    }
  } else if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
    const expObj = exportsField as Record<string, unknown>;

    // Handle root '.' entry
    if (expObj['.']) {
      if (typeof expObj['.'] === 'string') {
        const resolved = resolveCandidateFile(packagePath, expObj['.']);
        if (resolved) rootCandidates.push(resolved);
      } else if (typeof expObj['.'] === 'object' && expObj['.']) {
        inspectConditionObject(expObj['.'] as Record<string, unknown>, true);
      }
    }

    // Handle direct conditions at root (e.g. { "types": "./index.d.ts" })
    inspectConditionObject(expObj, true);

    // Handle subpath exports (e.g. "./utils", "./core")
    for (const [key, value] of Object.entries(expObj)) {
      if (key === '.' || key === 'types') {
        continue;
      }
      if (typeof value === 'string') {
        const resolved = resolveCandidateFile(packagePath, value);
        if (resolved && (resolved.endsWith('.d.ts') || resolved.endsWith('.d.mts') || resolved.endsWith('.d.cts'))) {
          subpathCandidates.push(resolved);
        }
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        inspectConditionObject(value as Record<string, unknown>, false);
      }
    }
  }

  return [...rootCandidates, ...subpathCandidates];
}

/**
 * Scans metadata fields in package.json to identify declaration candidates in priority order:
 * 1. Explicit `types` or `typings` field.
 * 2. Modern `exports` conditions (root `.` types first, then subpaths).
 * 3. Inferred declaration adjacent to `main` or `module` entry points.
 */
function extractCandidatesFromPackageJson(
  packagePath: string,
  packageJson: Record<string, unknown>
): string[] {
  const candidates: string[] = [];

  // 1. Explicit types / typings fields
  const explicitTypes =
    typeof packageJson.types === 'string'
      ? packageJson.types
      : typeof packageJson.typings === 'string'
      ? packageJson.typings
      : null;

  if (explicitTypes) {
    const resolved = resolveCandidateFile(packagePath, explicitTypes);
    if (resolved) {
      candidates.push(resolved);
    }
  }

  // 2. Modern package.json `exports`
  if (packageJson.exports) {
    const fromExports = extractExportsDeclarations(packagePath, packageJson.exports);
    candidates.push(...fromExports);
  }

  // 3. Fallback to main or module entry point declarations
  for (const entryKey of ['main', 'module'] as const) {
    const entryValue = packageJson[entryKey];
    if (typeof entryValue === 'string') {
      const resolved = resolveCandidateFile(packagePath, entryValue);
      if (resolved && (resolved.endsWith('.d.ts') || resolved.endsWith('.d.mts') || resolved.endsWith('.d.cts'))) {
        candidates.push(resolved);
      }
    }
  }

  return candidates;
}

/**
 * Recursively scans directory for declaration files (.d.ts, .d.mts, .d.cts),
 * pruning ignored directories.
 */
async function scanDirectoryForDeclarations(dir: string, seenDirs: Set<string>): Promise<string[]> {
  const realDir = path.resolve(dir);
  if (seenDirs.has(realDir)) {
    return [];
  }
  seenDirs.add(realDir);

  const results: string[] = [];

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(realDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    const fullPath = path.join(realDir, entry.name);

    if (entry.isDirectory()) {
      if (IGNORED_DIRECTORY_NAMES.has(entry.name.toLowerCase()) || entry.name.startsWith('.')) {
        continue;
      }
      const subResults = await scanDirectoryForDeclarations(fullPath, seenDirs);
      results.push(...subResults);
    } else if (entry.isFile()) {
      const lower = entry.name.toLowerCase();
      if (
        (lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')) &&
        !lower.endsWith('.d.ts.map')
      ) {
        results.push(fullPath);
      }
    }
  }

  return results;
}

/**
 * Sorts discovered fallback declaration files by likelihood of being the primary API entry point:
 * - Files named `index.d.*` come first.
 * - Files shallower in directory hierarchy come first.
 * - Alphabetical order as a tiebreaker.
 */
function rankDiscoveredDeclarations(files: string[], packagePath: string): string[] {
  return [...files].sort((a, b) => {
    const baseA = path.basename(a).toLowerCase();
    const baseB = path.basename(b).toLowerCase();
    const isIndexA = baseA.startsWith('index.d.');
    const isIndexB = baseB.startsWith('index.d.');

    if (isIndexA && !isIndexB) return -1;
    if (!isIndexA && isIndexB) return 1;

    const relA = path.relative(packagePath, a);
    const relB = path.relative(packagePath, b);
    const depthA = relA.split(path.sep).length;
    const depthB = relB.split(path.sep).length;

    if (depthA !== depthB) {
      return depthA - depthB;
    }

    return relA.localeCompare(relB);
  });
}

/**
 * Identifies candidate TypeScript declaration files (.d.ts) within an extracted package
 * in priority order.
 *
 * @param packagePath The root path of the extracted package files.
 * @param packageJson Parsed package.json metadata object (if available).
 * @returns Array of absolute paths to candidate declaration files in priority order.
 */
export async function findDeclarationFiles(
  packagePath: string,
  packageJson?: Record<string, unknown>
): Promise<string[]> {
  const candidates: string[] = [];
  const seenPaths = new Set<string>();

  const addCandidate = (filePath: string) => {
    const canonical = path.resolve(filePath);
    if (!seenPaths.has(canonical)) {
      seenPaths.add(canonical);
      candidates.push(canonical);
    }
  };

  // 1. Gather candidates from package.json metadata (types, exports, main)
  if (packageJson) {
    const metadataCandidates = extractCandidatesFromPackageJson(packagePath, packageJson);
    for (const cand of metadataCandidates) {
      addCandidate(cand);
    }
  }

  // 2. Discover declaration files from filesystem scan
  const scanned = await scanDirectoryForDeclarations(packagePath, new Set<string>());
  const ranked = rankDiscoveredDeclarations(scanned, packagePath);

  for (const cand of ranked) {
    addCandidate(cand);
  }

  return candidates;
}
