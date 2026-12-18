import * as fs from 'fs';
import * as path from 'path';
import { ModuleFormat } from './types';

const MAX_WILDCARD_ENTRIES = 50;
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mjs', '.js', '.cjs', '.jsx'] as const;

export interface SourceEntryPoint {
  subpath: string;
  runtimePath: string;
  moduleFormat: ModuleFormat;
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isWithinPackage(packagePath: string, candidatePath: string): boolean {
  const canonicalPkg = safeRealpath(packagePath);
  const canonicalCandidate = safeRealpath(candidatePath);
  const rel = path.relative(canonicalPkg, canonicalCandidate);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isSourceFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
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

function resolveSourceCandidate(packagePath: string, targetPath: string): string | null {
  const baseDir = safeRealpath(packagePath);
  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(baseDir, targetPath);

  const candidatesToTry: string[] = [resolved];
  for (const ext of SOURCE_EXTENSIONS) {
    candidatesToTry.push(`${resolved}${ext}`);
    candidatesToTry.push(path.join(resolved, `index${ext}`));
  }

  for (const candidate of candidatesToTry) {
    if (!isSourceFile(candidate)) {
      continue;
    }
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile() && isWithinPackage(baseDir, candidate)) {
        return safeRealpath(candidate);
      }
    } catch {
      // Continue checking
    }
  }

  return null;
}

function collectConditionFlags(
  value: unknown,
  visited: Set<unknown> = new Set()
): { hasImport: boolean; hasRequire: boolean } {
  if (!value || typeof value !== 'object' || visited.has(value)) {
    return { hasImport: false, hasRequire: false };
  }
  visited.add(value);

  if (Array.isArray(value)) {
    let hasImport = false;
    let hasRequire = false;
    for (const item of value) {
      const sub = collectConditionFlags(item, visited);
      hasImport = hasImport || sub.hasImport;
      hasRequire = hasRequire || sub.hasRequire;
    }
    return { hasImport, hasRequire };
  }

  const obj = value as Record<string, unknown>;
  let hasImport = 'import' in obj;
  let hasRequire = 'require' in obj;

  for (const key of ['node', 'default', 'browser']) {
    if (key in obj) {
      const sub = collectConditionFlags(obj[key], visited);
      hasImport = hasImport || sub.hasImport;
      hasRequire = hasRequire || sub.hasRequire;
    }
  }

  return { hasImport, hasRequire };
}

export function inferFormatFromCondition(
  conditionValue: unknown,
  packageJson?: Record<string, unknown>,
  resolvedPath?: string
): ModuleFormat {
  const { hasImport, hasRequire } = collectConditionFlags(conditionValue);
  if (hasImport && hasRequire) {
    return 'dual';
  }

  const lowerPath = resolvedPath?.toLowerCase();
  if (lowerPath?.endsWith('.cjs')) {
    return 'cjs';
  }
  if (lowerPath?.endsWith('.mjs')) {
    return 'esm';
  }

  const pkgType = typeof packageJson?.type === 'string' ? packageJson.type : undefined;
  if (pkgType === 'module') {
    return 'esm';
  }
  if (pkgType === 'commonjs') {
    return 'cjs';
  }

  if (hasImport) {
    return 'esm';
  }
  if (hasRequire || lowerPath?.endsWith('.js')) {
    return 'cjs';
  }
  return 'unknown';
}

function isEsmRuntimeTarget(target: string, packageJson?: Record<string, unknown>): boolean {
  const lower = target.toLowerCase();
  if (lower.endsWith('.cjs')) {
    return false;
  }
  if (lower.endsWith('.mjs')) {
    return true;
  }
  return lower.endsWith('.js') && packageJson?.type === 'module';
}

/**
 * Extracts an ESM runtime target (`import`, or `default` when `.mjs`/ESM `.js`),
 * never descending into `require`, `types`, or `browser`.
 */
function pickEsmRuntimeTarget(
  value: unknown,
  packageJson?: Record<string, unknown>
): string | null {
  if (typeof value === 'string') {
    return isEsmRuntimeTarget(value, packageJson) ? value : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const picked = pickEsmRuntimeTarget(item, packageJson);
      if (picked) return picked;
    }
    return null;
  }
  if (!value || typeof value !== 'object') {
    return null;
  }

  const obj = value as Record<string, unknown>;
  if ('node' in obj) {
    const picked = pickEsmRuntimeTarget(obj.node, packageJson);
    if (picked) return picked;
  }
  if ('import' in obj) {
    const picked = pickRuntimeTarget(obj.import);
    if (picked && !picked.toLowerCase().endsWith('.cjs')) return picked;
  }
  if ('default' in obj) {
    const picked = pickEsmRuntimeTarget(obj.default, packageJson);
    if (picked) return picked;
  }

  return null;
}

function hasPairedEsmDeclaration(
  packagePath: string,
  value: unknown,
  esmRuntimePath: string,
  packageJson?: Record<string, unknown>
): boolean {
  const baseDir = safeRealpath(packagePath);
  const checkDecl = (target: string | null): boolean => {
    if (!target) return false;
    const resolved = path.isAbsolute(target) ? path.resolve(target) : path.resolve(baseDir, target);
    const lower = resolved.toLowerCase();
    const candidates =
      lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')
        ? [resolved]
        : [
            resolved.replace(/\.(?:m|c)?js$/i, '.d.ts'),
            resolved.replace(/\.(?:m|c)?js$/i, '.d.mts'),
          ];
    return candidates.some((c) => {
      try {
        return fs.existsSync(c) && fs.statSync(c).isFile() && isWithinPackage(baseDir, c);
      } catch {
        return false;
      }
    });
  };

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if ('types' in obj) {
      const typesVal = obj.types;
      if (typeof typesVal === 'string') {
        return checkDecl(typesVal);
      }
      if (typesVal && typeof typesVal === 'object' && !Array.isArray(typesVal)) {
        const tObj = typesVal as Record<string, unknown>;
        for (const k of ['node', 'import', 'default']) {
          if (k in tObj && checkDecl(pickRuntimeTarget(tObj[k]))) {
            return true;
          }
        }
      }
    }
    if ('import' in obj && obj.import && typeof obj.import === 'object' && !Array.isArray(obj.import)) {
      const impObj = obj.import as Record<string, unknown>;
      if (typeof impObj.types === 'string' && checkDecl(impObj.types)) {
        return true;
      }
    }
  }

  return checkDecl(esmRuntimePath);
}

/**
 * Picks a runtime target from an exports condition value.
 * Prefers `node`, `import`, `require`, `default` (explicitly skipping `types` and custom source keys).
 */
function pickRuntimeTarget(value: unknown): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const picked = pickRuntimeTarget(item);
      if (picked) return picked;
    }
    return null;
  }
  if (!value || typeof value !== 'object') {
    return null;
  }

  const obj = value as Record<string, unknown>;
  const priorityKeys = ['node', 'import', 'require', 'default'];
  for (const key of priorityKeys) {
    if (key in obj) {
      const picked = pickRuntimeTarget(obj[key]);
      if (picked) return picked;
    }
  }

  return null;
}

function expandWildcardSourceEntryPoints(
  packagePath: string,
  subpathPattern: string,
  targetPattern: string,
  conditionValue: unknown,
  packageJson?: Record<string, unknown>
): SourceEntryPoint[] {
  const starIdx = subpathPattern.indexOf('*');
  const targetStarIdx = targetPattern.indexOf('*');
  if (starIdx === -1 || targetStarIdx === -1) {
    return [];
  }

  const subPrefix = subpathPattern.slice(0, starIdx);
  const subSuffix = subpathPattern.slice(starIdx + 1);
  const targetPrefix = targetPattern.slice(0, targetStarIdx);
  const targetSuffix = targetPattern.slice(targetStarIdx + 1);

  const dirPath = path.resolve(safeRealpath(packagePath), path.dirname(targetPrefix + 'placeholder'));
  if (!isWithinPackage(packagePath, dirPath)) {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const preserveExt = subSuffix === '' && targetSuffix === '';
  const results: SourceEntryPoint[] = [];
  const seenSubpaths = new Set<string>();

  for (const entry of entries) {
    if (results.length >= MAX_WILDCARD_ENTRIES) {
      break;
    }
    if (!entry.isFile()) {
      continue;
    }
    const fileName = entry.name;
    if (!isSourceFile(fileName)) {
      continue;
    }
    const stem = fileName.replace(/\.(?:ts|tsx|mjs|js|cjs|jsx)$/i, '');
    if (stem === 'index') {
      continue;
    }
    const wildcardToken = preserveExt ? fileName : stem;
    const fullTarget = `${targetPrefix}${wildcardToken}${targetSuffix}`;
    const resolved = resolveSourceCandidate(packagePath, fullTarget);
    if (!resolved) {
      continue;
    }
    const subpath = `${subPrefix}${wildcardToken}${subSuffix}`;
    if (!seenSubpaths.has(subpath)) {
      seenSubpaths.add(subpath);
      results.push({
        subpath,
        runtimePath: resolved,
        moduleFormat: inferFormatFromCondition(conditionValue, packageJson, resolved),
      });
    }
  }

  return results;
}

/**
 * Discovers public runtime source entry points per package subpath.
 *
 * - When `package.json` defines `exports`, resolves only the declared public entry points
 *   (`.` and named/wildcard subpaths) without scanning internal files.
 * - When `package.json` has no `exports` field, resolves only the root `.` entry point
 *   using `main`, `module`, or `index.{js,mjs,cjs,ts,tsx,jsx}`.
 */
export async function discoverSourceEntryPoints(
  packagePath: string,
  packageJson?: Record<string, unknown>
): Promise<SourceEntryPoint[]> {
  const results: SourceEntryPoint[] = [];
  const seenSubpaths = new Set<string>();

  const addEntryPoint = (
    subpath: string,
    runtimePath: string | null,
    moduleFormat: ModuleFormat
  ) => {
    if (!runtimePath || seenSubpaths.has(subpath)) {
      return;
    }
    seenSubpaths.add(subpath);
    results.push({ subpath, runtimePath, moduleFormat });
  };

  const exportsField = packageJson?.exports;
  if (exportsField !== undefined) {
    if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
      const target = pickRuntimeTarget(exportsField);
      if (target) {
        const resolved = resolveSourceCandidate(packagePath, target);
        addEntryPoint('.', resolved, inferFormatFromCondition(exportsField, packageJson, resolved ?? undefined));
      }
      return results;
    }

    if (exportsField && typeof exportsField === 'object') {
      const expObj = exportsField as Record<string, unknown>;
      const keys = Object.keys(expObj);
      const hasSubpathKeys = keys.some((k) => k === '.' || k.startsWith('./'));

      if (!hasSubpathKeys) {
        const target = pickRuntimeTarget(expObj);
        if (target) {
          const resolved = resolveSourceCandidate(packagePath, target);
          addEntryPoint('.', resolved, inferFormatFromCondition(expObj, packageJson, resolved ?? undefined));
        }
        return results;
      }

      const orderedKeys = [
        ...(keys.includes('.') ? ['.'] : []),
        ...keys.filter((k) => k !== '.' && k.startsWith('./')),
      ];

      for (const subpath of orderedKeys) {
        if (subpath === './package.json' || subpath.endsWith('.json')) {
          continue;
        }
        const condVal = expObj[subpath];
        if (subpath.includes('*')) {
          const target = pickRuntimeTarget(condVal);
          if (!target) continue;
          for (const expanded of expandWildcardSourceEntryPoints(
            packagePath,
            subpath,
            target,
            condVal,
            packageJson
          )) {
            addEntryPoint(expanded.subpath, expanded.runtimePath, expanded.moduleFormat);
          }
        } else {
          // Prefer the ESM runtime when it resolves to a valid file and has a paired declaration
          // (or when no CJS fallback exists); otherwise fall back to CJS/default.
          const esmTarget = pickEsmRuntimeTarget(condVal, packageJson);
          const esmResolved = esmTarget ? resolveSourceCandidate(packagePath, esmTarget) : null;
          const fallbackTarget = pickRuntimeTarget(condVal);
          const fallbackResolved = fallbackTarget ? resolveSourceCandidate(packagePath, fallbackTarget) : null;

          const chosenResolved =
            esmResolved &&
            (!fallbackResolved || hasPairedEsmDeclaration(packagePath, condVal, esmResolved, packageJson))
              ? esmResolved
              : fallbackResolved;

          if (chosenResolved) {
            addEntryPoint(
              subpath,
              chosenResolved,
              inferFormatFromCondition(condVal, packageJson, chosenResolved)
            );
          }
        }
      }

      return results;
    }
  }

  // Fallback for packages without `exports`: resolve root '.' only
  if (packageJson) {
    const hasMain = typeof packageJson.main === 'string' && packageJson.main.trim().length > 0;
    const hasModule = typeof packageJson.module === 'string' && packageJson.module.trim().length > 0;

    for (const field of ['main', 'module']) {
      const val = packageJson[field];
      if (typeof val === 'string' && val.trim()) {
        const resolved = resolveSourceCandidate(packagePath, val.trim());
        if (resolved) {
          const format: ModuleFormat =
            hasMain && hasModule
              ? 'dual'
              : inferFormatFromCondition(undefined, packageJson, resolved);
          addEntryPoint('.', resolved, format);
          return results;
        }
      }
    }
  }

  for (const ext of ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']) {
    const resolved = resolveSourceCandidate(packagePath, `index${ext}`);
    if (resolved) {
      addEntryPoint('.', resolved, inferFormatFromCondition(undefined, packageJson, resolved));
      return results;
    }
  }

  return results;
}

/**
 * Legacy helper returning prioritized source entry-point paths.
 */
export async function findSourceFiles(
  packagePath: string,
  packageJson?: Record<string, unknown>
): Promise<string[]> {
  const entryPoints = await discoverSourceEntryPoints(packagePath, packageJson);
  return entryPoints.map((ep) => ep.runtimePath);
}
