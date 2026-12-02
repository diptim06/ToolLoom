import * as fs from 'fs';
import * as path from 'path';

/** Directories to exclude when discovering JavaScript/TypeScript source files. */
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
  'samples',
]);

/** Allowed source file extensions (in precedence order). */
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mjs', '.js', '.cjs', '.jsx'] as const;

/**
 * Checks whether a filename represents an eligible JS/TS source file
 * and explicitly excludes declaration files and sourcemaps.
 */
function isSourceFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();

  // Exclude declaration files and sourcemaps
  if (
    lower.endsWith('.d.ts') ||
    lower.endsWith('.d.mts') ||
    lower.endsWith('.d.cts') ||
    lower.endsWith('.map')
  ) {
    return false;
  }

  return SOURCE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * Checks if a candidate path exists as an eligible source file,
 * resolving extension omissions or directory index references.
 */
function resolveCandidateSourceFile(packagePath: string, targetPath: string): string | null {
  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(packagePath, targetPath);

  // 1. Direct match
  if (fs.existsSync(resolved)) {
    try {
      if (fs.statSync(resolved).isFile() && isSourceFile(resolved)) {
        return resolved;
      }
    } catch {
      return null;
    }
  }

  // 2. Try candidate with source extensions (.ts, .tsx, .mjs, .js, .cjs, .jsx)
  for (const ext of SOURCE_EXTENSIONS) {
    const withExt = `${resolved}${ext}`;
    if (fs.existsSync(withExt)) {
      try {
        if (fs.statSync(withExt).isFile()) {
          return withExt;
        }
      } catch {
        // Continue
      }
    }
  }

  // 3. Try directory target pointing to index.<ext>
  for (const ext of SOURCE_EXTENSIONS) {
    const asIndex = path.join(resolved, `index${ext}`);
    if (fs.existsSync(asIndex)) {
      try {
        if (fs.statSync(asIndex).isFile()) {
          return asIndex;
        }
      } catch {
        // Continue
      }
    }
  }

  return null;
}

/**
 * Traverses an exports condition object and collects referenced source paths.
 */
function inspectConditionObject(
  packagePath: string,
  conditionObj: Record<string, unknown>,
  isRoot: boolean,
  rootCandidates: string[],
  subpathCandidates: string[]
): void {
  // Condition precedence: import -> require -> default -> other string values
  const priorityKeys = ['import', 'require', 'default'];

  for (const key of priorityKeys) {
    const val = conditionObj[key];
    if (typeof val === 'string') {
      const resolved = resolveCandidateSourceFile(packagePath, val);
      if (resolved) {
        (isRoot ? rootCandidates : subpathCandidates).push(resolved);
      }
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      inspectConditionObject(
        packagePath,
        val as Record<string, unknown>,
        isRoot,
        rootCandidates,
        subpathCandidates
      );
    }
  }

  // Check any remaining condition branches (excluding 'types')
  for (const [key, val] of Object.entries(conditionObj)) {
    if (priorityKeys.includes(key) || key === 'types') {
      continue;
    }
    if (typeof val === 'string') {
      const resolved = resolveCandidateSourceFile(packagePath, val);
      if (resolved) {
        (isRoot ? rootCandidates : subpathCandidates).push(resolved);
      }
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      inspectConditionObject(
        packagePath,
        val as Record<string, unknown>,
        isRoot,
        rootCandidates,
        subpathCandidates
      );
    }
  }
}

/**
 * Extracts candidate source paths from the `exports` field of package.json.
 * Prioritizes the main root export ('.') before subpath exports.
 */
function extractExportsSources(packagePath: string, exportsField: unknown): string[] {
  const rootCandidates: string[] = [];
  const subpathCandidates: string[] = [];

  if (typeof exportsField === 'string') {
    const resolved = resolveCandidateSourceFile(packagePath, exportsField);
    if (resolved) {
      rootCandidates.push(resolved);
    }
  } else if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
    const expObj = exportsField as Record<string, unknown>;

    // Handle root '.' entry
    if (expObj['.']) {
      if (typeof expObj['.'] === 'string') {
        const resolved = resolveCandidateSourceFile(packagePath, expObj['.']);
        if (resolved) rootCandidates.push(resolved);
      } else if (typeof expObj['.'] === 'object' && expObj['.']) {
        inspectConditionObject(
          packagePath,
          expObj['.'] as Record<string, unknown>,
          true,
          rootCandidates,
          subpathCandidates
        );
      }
    }

    // Direct conditions at root level (e.g. { "import": "./index.mjs" })
    inspectConditionObject(packagePath, expObj, true, rootCandidates, subpathCandidates);

    // Subpath exports (e.g. "./utils", "./core")
    for (const [key, value] of Object.entries(expObj)) {
      if (key === '.' || key === 'types') {
        continue;
      }
      if (typeof value === 'string') {
        const resolved = resolveCandidateSourceFile(packagePath, value);
        if (resolved) {
          subpathCandidates.push(resolved);
        }
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        inspectConditionObject(
          packagePath,
          value as Record<string, unknown>,
          false,
          rootCandidates,
          subpathCandidates
        );
      }
    }
  }

  return [...rootCandidates, ...subpathCandidates];
}

/**
 * Scans metadata fields in package.json to identify source file entry points in priority order:
 * 1. Root and subpath `exports` conditions (import, require, default).
 * 2. `module` entry point (ESM).
 * 3. `main` entry point (CJS/standard).
 * 4. `browser` entry point (if string).
 */
function extractCandidatesFromPackageJson(
  packagePath: string,
  packageJson: Record<string, unknown>
): string[] {
  const candidates: string[] = [];

  // 1. Modern package.json `exports`
  if (packageJson.exports) {
    const fromExports = extractExportsSources(packagePath, packageJson.exports);
    candidates.push(...fromExports);
  }

  // 2. ESM module entry point
  if (typeof packageJson.module === 'string') {
    const resolved = resolveCandidateSourceFile(packagePath, packageJson.module);
    if (resolved) {
      candidates.push(resolved);
    }
  }

  // 3. Source field (used by bundlers like microbundle/parcel)
  if (typeof packageJson.source === 'string') {
    const resolved = resolveCandidateSourceFile(packagePath, packageJson.source);
    if (resolved) {
      candidates.push(resolved);
    }
  }

  // 4. Standard main entry point
  if (typeof packageJson.main === 'string') {
    const resolved = resolveCandidateSourceFile(packagePath, packageJson.main);
    if (resolved) {
      candidates.push(resolved);
    }
  }

  // 5. Browser entry point (when pointing to a specific file)
  if (typeof packageJson.browser === 'string') {
    const resolved = resolveCandidateSourceFile(packagePath, packageJson.browser);
    if (resolved) {
      candidates.push(resolved);
    }
  }

  return candidates;
}

/**
 * Recursively scans directory for eligible source files, pruning ignored directories.
 */
async function scanDirectoryForSources(dir: string, seenDirs: Set<string>): Promise<string[]> {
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
      const subResults = await scanDirectoryForSources(fullPath, seenDirs);
      results.push(...subResults);
    } else if (entry.isFile()) {
      if (isSourceFile(entry.name)) {
        results.push(fullPath);
      }
    }
  }

  return results;
}

/**
 * Sorts discovered fallback source files by likelihood of being the primary API entry point:
 * - Files named `index.*` come first.
 * - Files shallower in directory hierarchy come first.
 * - TypeScript source files (.ts, .tsx) rank ahead of compiled JavaScript (.js, .cjs).
 * - Alphabetical order as a tiebreaker.
 */
function rankDiscoveredSources(files: string[], packagePath: string): string[] {
  return [...files].sort((a, b) => {
    const baseA = path.basename(a).toLowerCase();
    const baseB = path.basename(b).toLowerCase();
    const isIndexA = baseA.startsWith('index.');
    const isIndexB = baseB.startsWith('index.');

    if (isIndexA && !isIndexB) return -1;
    if (!isIndexA && isIndexB) return 1;

    const relA = path.relative(packagePath, a);
    const relB = path.relative(packagePath, b);
    const depthA = relA.split(path.sep).length;
    const depthB = relB.split(path.sep).length;

    if (depthA !== depthB) {
      return depthA - depthB;
    }

    // Prefer TypeScript sources over JS if depth is identical
    const isTsA = baseA.endsWith('.ts') || baseA.endsWith('.tsx');
    const isTsB = baseB.endsWith('.ts') || baseB.endsWith('.tsx');
    if (isTsA && !isTsB) return -1;
    if (!isTsA && isTsB) return 1;

    return relA.localeCompare(relB);
  });
}

/**
 * Identifies candidate JavaScript/TypeScript source files (.js, .jsx, .mjs, .cjs, .ts, .tsx)
 * within an extracted package in priority order.
 *
 * Explicitly excludes declaration files (.d.ts, .d.mts, .d.cts) and sourcemaps.
 *
 * @param packagePath The root path of the extracted package files.
 * @param packageJson Parsed package.json metadata object (if available).
 * @returns Array of absolute paths to candidate source files in priority order.
 */
export async function findSourceFiles(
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

  // 1. Gather candidates from package.json metadata (exports, module, source, main, browser)
  if (packageJson) {
    const metadataCandidates = extractCandidatesFromPackageJson(packagePath, packageJson);
    for (const cand of metadataCandidates) {
      addCandidate(cand);
    }
  }

  // 2. Discover source files from filesystem scan fallback
  const scanned = await scanDirectoryForSources(packagePath, new Set<string>());
  const ranked = rankDiscoveredSources(scanned, packagePath);

  for (const cand of ranked) {
    addCandidate(cand);
  }

  return candidates;
}
