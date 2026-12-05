import * as fs from 'fs';
import * as path from 'path';

const MAX_WILDCARD_ENTRIES = 50;
const DECLARATION_EXTENSIONS = ['.d.ts', '.d.mts', '.d.cts'] as const;

export interface DeclarationEntryPoint {
  subpath: string;
  declarationPath: string;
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

function isDeclarationFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return DECLARATION_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * Resolves a candidate path to an existing declaration file within `packagePath`,
 * mapping `.js`/`.mjs`/`.cjs` targets to sibling `.d.ts`/`.d.mts`/`.d.cts` files.
 */
function resolveDeclarationCandidate(packagePath: string, targetPath: string): string | null {
  const baseDir = safeRealpath(packagePath);
  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(baseDir, targetPath);

  const lower = resolved.toLowerCase();
  const candidatesToTry: string[] = [];

  if (isDeclarationFilePath(resolved)) {
    candidatesToTry.push(resolved);
  } else if (lower.endsWith('.cjs')) {
    const stem = resolved.slice(0, -4);
    candidatesToTry.push(`${stem}.d.cts`, `${stem}.d.ts`);
  } else if (lower.endsWith('.mjs')) {
    const stem = resolved.slice(0, -4);
    candidatesToTry.push(`${stem}.d.mts`, `${stem}.d.ts`);
  } else if (lower.endsWith('.js') || lower.endsWith('.jsx')) {
    const stem = resolved.replace(/\.jsx?$/i, '');
    candidatesToTry.push(`${stem}.d.ts`, `${stem}.d.mts`, `${stem}.d.cts`);
  } else {
    candidatesToTry.push(
      `${resolved}.d.ts`,
      `${resolved}.d.mts`,
      `${resolved}.d.cts`,
      path.join(resolved, 'index.d.ts'),
      path.join(resolved, 'index.d.mts'),
      path.join(resolved, 'index.d.cts')
    );
  }

  for (const candidate of candidatesToTry) {
    if (!isDeclarationFilePath(candidate)) {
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

/**
 * Extracts a declaration target string from a conditional exports value.
 * Prioritizes `types`, then nested `node`/`require`/`import`/`default` conditions,
 * and finally falls back to runtime targets so sibling `.d.*` files can be resolved.
 */
function pickDeclarationTarget(value: unknown): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const picked = pickDeclarationTarget(item);
      if (picked) return picked;
    }
    return null;
  }
  if (!value || typeof value !== 'object') {
    return null;
  }

  const obj = value as Record<string, unknown>;
  if (typeof obj.types === 'string') {
    return obj.types;
  }

  const priorityKeys = ['types', 'node', 'require', 'import', 'default'];
  for (const key of priorityKeys) {
    if (key in obj) {
      const picked = pickDeclarationTarget(obj[key]);
      if (picked) return picked;
    }
  }

  return null;
}

function isEsmRuntimeString(target: string, packageJson?: Record<string, unknown>): boolean {
  const lower = target.toLowerCase();
  if (lower.endsWith('.cjs') || lower.endsWith('.d.cts')) {
    return false;
  }
  if (lower.endsWith('.mjs') || lower.endsWith('.mts')) {
    return true;
  }
  return lower.endsWith('.js') && packageJson?.type === 'module';
}

function pickEsmDeclarationTarget(
  value: unknown,
  packageJson?: Record<string, unknown>
): string | null {
  if (typeof value === 'string') {
    return isEsmRuntimeString(value, packageJson) || value.toLowerCase().endsWith('.d.ts') || value.toLowerCase().endsWith('.d.mts')
      ? value
      : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const picked = pickEsmDeclarationTarget(item, packageJson);
      if (picked) return picked;
    }
    return null;
  }
  if (!value || typeof value !== 'object') {
    return null;
  }

  const obj = value as Record<string, unknown>;

  // 1. Explicit `types` branch: prefer `types.import`, then `types.default`, then string `types`
  if ('types' in obj) {
    const typesVal = obj.types;
    if (typeof typesVal === 'string') {
      return typesVal;
    }
    if (typesVal && typeof typesVal === 'object' && !Array.isArray(typesVal)) {
      const tObj = typesVal as Record<string, unknown>;
      for (const k of ['node', 'import', 'default']) {
        if (k in tObj) {
          const picked = pickDeclarationTarget(tObj[k]);
          if (picked) return picked;
        }
      }
    }
  }

  // 2. Nested `node` / `import` / `default` branches (never `require`)
  if ('node' in obj) {
    const picked = pickEsmDeclarationTarget(obj.node, packageJson);
    if (picked) return picked;
  }
  if ('import' in obj) {
    const picked = pickDeclarationTarget(obj.import);
    if (picked) return picked;
  }
  if ('default' in obj) {
    const picked = pickEsmDeclarationTarget(obj.default, packageJson);
    if (picked) return picked;
  }

  return null;
}

function hasEsmRuntimeCandidate(
  packagePath: string,
  value: unknown,
  packageJson?: Record<string, unknown>
): boolean {
  const checkPath = (target: string | null): boolean => {
    if (!target || !isEsmRuntimeString(target, packageJson)) {
      return false;
    }
    const baseDir = safeRealpath(packagePath);
    const resolved = path.isAbsolute(target) ? path.resolve(target) : path.resolve(baseDir, target);
    try {
      return fs.existsSync(resolved) && fs.statSync(resolved).isFile() && isWithinPackage(baseDir, resolved);
    } catch {
      return false;
    }
  };

  if (typeof value === 'string') {
    return checkPath(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasEsmRuntimeCandidate(packagePath, item, packageJson));
  }
  if (!value || typeof value !== 'object') {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if ('node' in obj && hasEsmRuntimeCandidate(packagePath, obj.node, packageJson)) {
    return true;
  }
  if ('import' in obj) {
    const picked = pickDeclarationTarget(obj.import);
    if (picked) {
      const baseDir = safeRealpath(packagePath);
      const resolved = path.isAbsolute(picked) ? path.resolve(picked) : path.resolve(baseDir, picked);
      try {
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile() && isWithinPackage(baseDir, resolved)) {
          return true;
        }
      } catch {
        // continue
      }
    }
  }
  if ('default' in obj && hasEsmRuntimeCandidate(packagePath, obj.default, packageJson)) {
    return true;
  }
  return false;
}

function expandWildcardDeclarationEntryPoints(
  packagePath: string,
  subpathPattern: string,
  targetPattern: string
): DeclarationEntryPoint[] {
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
  const results: DeclarationEntryPoint[] = [];
  const seenSubpaths = new Set<string>();

  for (const entry of entries) {
    if (results.length >= MAX_WILDCARD_ENTRIES) {
      break;
    }
    if (!entry.isFile()) {
      continue;
    }
    const fileName = entry.name;
    if (!isDeclarationFilePath(fileName)) {
      continue;
    }
    if (fileName.toLowerCase().startsWith('index.d.')) {
      continue;
    }
    const stem = fileName.replace(/\.d\.(?:m|c)?ts$/i, '');
    const jsMatchingName = fileName.replace(/\.d\.(m|c)?ts$/i, '.$1js');
    const wildcardToken = preserveExt ? jsMatchingName : stem;
    const fullTarget = `${targetPrefix}${preserveExt ? fileName : stem}${targetSuffix}`;
    const resolved = resolveDeclarationCandidate(packagePath, fullTarget);
    if (!resolved) {
      continue;
    }
    const subpath = `${subPrefix}${wildcardToken}${subSuffix}`;
    if (!seenSubpaths.has(subpath)) {
      seenSubpaths.add(subpath);
      results.push({ subpath, declarationPath: resolved });
    }
  }

  return results;
}

/**
 * Discovers public TypeScript declaration entry points per package subpath.
 *
 * - When `package.json` defines `exports`, resolves only the declared public entry points
 *   (`.` and named/wildcard subpaths) without scanning internal files.
 * - When `package.json` has no `exports` field, resolves only the root `.` entry point
 *   using `types`/`typings`, `main`/`module` sibling `.d.*`, or `index.d.*`.
 */
export async function discoverDeclarationEntryPoints(
  packagePath: string,
  packageJson?: Record<string, unknown>
): Promise<DeclarationEntryPoint[]> {
  const results: DeclarationEntryPoint[] = [];
  const seenSubpaths = new Set<string>();

  const addEntryPoint = (subpath: string, declarationPath: string | null) => {
    if (!declarationPath || seenSubpaths.has(subpath)) {
      return;
    }
    seenSubpaths.add(subpath);
    results.push({ subpath, declarationPath });
  };

  const exportsField = packageJson?.exports;
  if (exportsField !== undefined) {
    if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
      const target = pickDeclarationTarget(exportsField);
      if (target) {
        addEntryPoint('.', resolveDeclarationCandidate(packagePath, target));
      }
      return results;
    }

    if (exportsField && typeof exportsField === 'object') {
      const expObj = exportsField as Record<string, unknown>;
      const keys = Object.keys(expObj);
      const hasSubpathKeys = keys.some((k) => k === '.' || k.startsWith('./'));

      if (!hasSubpathKeys) {
        const target = pickDeclarationTarget(expObj);
        if (target) {
          addEntryPoint('.', resolveDeclarationCandidate(packagePath, target));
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
          const target = pickDeclarationTarget(condVal);
          if (!target) continue;
          for (const expanded of expandWildcardDeclarationEntryPoints(packagePath, subpath, target)) {
            addEntryPoint(expanded.subpath, expanded.declarationPath);
          }
        } else {
          // Prefer the ESM declaration when a valid ESM runtime target also exists;
          // otherwise fall back to the default/CJS declaration target.
          const esmTarget = hasEsmRuntimeCandidate(packagePath, condVal, packageJson)
            ? pickEsmDeclarationTarget(condVal, packageJson)
            : null;
          const esmResolved = esmTarget ? resolveDeclarationCandidate(packagePath, esmTarget) : null;
          if (esmResolved) {
            addEntryPoint(subpath, esmResolved);
          } else {
            const fallbackTarget = pickDeclarationTarget(condVal);
            if (fallbackTarget) {
              addEntryPoint(subpath, resolveDeclarationCandidate(packagePath, fallbackTarget));
            }
          }
        }
      }

      return results;
    }
  }

  // Fallback for packages without `exports`: resolve root '.' only
  if (packageJson) {
    for (const field of ['types', 'typings', 'main', 'module']) {
      const val = packageJson[field];
      if (typeof val === 'string' && val.trim()) {
        const resolved = resolveDeclarationCandidate(packagePath, val.trim());
        if (resolved) {
          addEntryPoint('.', resolved);
          return results;
        }
      }
    }
  }

  for (const indexName of ['index.d.ts', 'index.d.mts', 'index.d.cts']) {
    const resolved = resolveDeclarationCandidate(packagePath, indexName);
    if (resolved) {
      addEntryPoint('.', resolved);
      return results;
    }
  }

  return results;
}

/**
 * Legacy helper returning prioritized declaration entry-point paths.
 */
export async function findDeclarationFiles(
  packagePath: string,
  packageJson?: Record<string, unknown>
): Promise<string[]> {
  const entryPoints = await discoverDeclarationEntryPoints(packagePath, packageJson);
  return entryPoints.map((ep) => ep.declarationPath);
}
