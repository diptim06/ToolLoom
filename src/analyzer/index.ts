import * as fs from 'fs';
import * as path from 'path';
import { ResolvedPackageInfo } from '../npm/types';
import {
  AnalysisStats,
  AnalysisWarning,
  ConfidenceLevel,
  EntryPointAnalysis,
  ExportedClass,
  ExportedFunction,
  ExportedValue,
  ModuleFormat,
  PackageApiAnalysis,
} from './types';
import {
  DeclarationEntryPoint,
  discoverDeclarationEntryPoints,
  findDeclarationFiles,
} from './declaration-discovery';
import {
  DeclarationParseResult,
  parsePackageDeclarations,
} from './declaration-parser';
import {
  discoverSourceEntryPoints,
  findSourceFiles,
  SourceEntryPoint,
} from './source-discovery';
import { parsePackageSources, SourceParseResult } from './source-parser';

export * from './types';
export {
  DeclarationEntryPoint,
  discoverDeclarationEntryPoints,
  findDeclarationFiles,
} from './declaration-discovery';
export {
  DeclarationParseOptions,
  DeclarationParseResult,
  parseDeclarationFile,
  parsePackageDeclarations,
} from './declaration-parser';
export {
  discoverSourceEntryPoints,
  findSourceFiles,
  SourceEntryPoint,
} from './source-discovery';
export {
  SourceParseOptions,
  SourceParseResult,
  parsePackageSources,
  parseSourceFile,
} from './source-parser';

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function toSafeRelativePath(packagePath: string, candidatePath?: string): string | undefined {
  if (!candidatePath) {
    return undefined;
  }
  const rel = path.relative(safeRealpath(packagePath), safeRealpath(candidatePath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return undefined;
  }
  return rel;
}

function detectModuleFormat(
  packageJson: Record<string, unknown>,
  runtimePath?: string,
  discoveredFormat?: ModuleFormat
): ModuleFormat {
  if (discoveredFormat && discoveredFormat !== 'unknown') {
    return discoveredFormat;
  }
  const lowerPath = runtimePath?.toLowerCase();
  if (lowerPath?.endsWith('.cjs')) {
    return 'cjs';
  }
  if (lowerPath?.endsWith('.mjs')) {
    return 'esm';
  }

  const pkgType = typeof packageJson.type === 'string' ? packageJson.type : undefined;
  const hasModuleField = typeof packageJson.module === 'string';

  if (hasModuleField && typeof packageJson.main === 'string') {
    return 'dual';
  }
  if (pkgType === 'module') {
    return 'esm';
  }
  if (pkgType === 'commonjs' || lowerPath?.endsWith('.js')) {
    return 'cjs';
  }
  return 'unknown';
}

function countConfidence(
  items: ReadonlyArray<{ confidence: ConfidenceLevel }>,
  stats: AnalysisStats
): void {
  for (const item of items) {
    if (item.confidence === 'confirmed') {
      stats.confirmedSymbols++;
    } else if (item.confidence === 'inferred') {
      stats.inferredSymbols++;
    } else {
      stats.uncertainSymbols++;
    }
  }
}

/**
 * Merges declaration-first and source-AST parse results deterministically for a single entry point.
 * Declaration-derived symbols take precedence over source-AST symbols for the same `symbolId`,
 * while source-only exports are preserved.
 */
function mergeEntryPointResults(
  subpath: string,
  moduleFormat: ModuleFormat,
  runtimePath: string | undefined,
  declarationPath: string | undefined,
  declarationResult: DeclarationParseResult | null,
  sourceResult: SourceParseResult | null
): EntryPointAnalysis {
  const claimedSymbolIds = new Set<string>();
  const functions: ExportedFunction[] = [];
  const classes: ExportedClass[] = [];
  const values: ExportedValue[] = [];

  if (declarationResult) {
    for (const fn of declarationResult.functions) {
      if (!claimedSymbolIds.has(fn.symbolId)) {
        claimedSymbolIds.add(fn.symbolId);
        functions.push(fn);
      }
    }
    for (const cls of declarationResult.classes) {
      if (!claimedSymbolIds.has(cls.symbolId)) {
        claimedSymbolIds.add(cls.symbolId);
        classes.push(cls);
      }
    }
    for (const val of declarationResult.values) {
      if (!claimedSymbolIds.has(val.symbolId)) {
        claimedSymbolIds.add(val.symbolId);
        values.push(val);
      }
    }
  }

  if (sourceResult) {
    for (const fn of sourceResult.functions) {
      if (!claimedSymbolIds.has(fn.symbolId)) {
        claimedSymbolIds.add(fn.symbolId);
        functions.push(fn);
      }
    }
    for (const cls of sourceResult.classes) {
      if (!claimedSymbolIds.has(cls.symbolId)) {
        claimedSymbolIds.add(cls.symbolId);
        classes.push(cls);
      }
    }
    for (const val of sourceResult.values) {
      if (!claimedSymbolIds.has(val.symbolId)) {
        claimedSymbolIds.add(val.symbolId);
        values.push(val);
      }
    }
  }

  return {
    subpath,
    moduleFormat,
    ...(runtimePath ? { runtimePath } : {}),
    ...(declarationPath ? { declarationPath } : {}),
    functions,
    classes,
    values,
  };
}

/**
 * Analyzes an extracted npm package by discovering its public entry points (root and
 * subpath exports) and statically parsing each entry point's reachable API surface.
 *
 * Prioritizes authoritative TypeScript declaration files (.d.ts/.d.cts/.d.mts) first,
 * then supplements or falls back to JavaScript/TypeScript source files.
 */
export async function analyzePackage(
  packageInfo: ResolvedPackageInfo
): Promise<PackageApiAnalysis> {
  const canonicalPackagePath = safeRealpath(packageInfo.packagePath);
  const warnings: AnalysisWarning[] = [];

  let declEntryPoints: DeclarationEntryPoint[] = [];
  let srcEntryPoints: SourceEntryPoint[] = [];

  try {
    declEntryPoints = await discoverDeclarationEntryPoints(
      canonicalPackagePath,
      packageInfo.packageJson
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    warnings.push({
      code: 'PARSE_ERROR',
      message: `Declaration entry-point discovery failed: ${message}`,
    });
  }

  try {
    srcEntryPoints = await discoverSourceEntryPoints(
      canonicalPackagePath,
      packageInfo.packageJson
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    warnings.push({
      code: 'PARSE_ERROR',
      message: `Source entry-point discovery failed: ${message}`,
    });
  }

  if (declEntryPoints.length === 0) {
    warnings.push({
      code: 'MISSING_ENTRY_POINT',
      message: `No TypeScript declaration entry points were found for package "${packageInfo.name}@${packageInfo.version}".`,
      entryPoint: '.',
    });
  }

  const declBySubpath = new Map<string, DeclarationEntryPoint>(
    declEntryPoints.map((d) => [d.subpath, d])
  );
  const srcBySubpath = new Map<string, SourceEntryPoint>(
    srcEntryPoints.map((s) => [s.subpath, s])
  );

  const orderedSubpaths: string[] = [];
  const seenSubpaths = new Set<string>();
  const addSubpath = (subpath: string) => {
    if (!seenSubpaths.has(subpath)) {
      seenSubpaths.add(subpath);
      orderedSubpaths.push(subpath);
    }
  };

  if (declBySubpath.has('.') || srcBySubpath.has('.')) {
    addSubpath('.');
  }
  for (const d of declEntryPoints) addSubpath(d.subpath);
  for (const s of srcEntryPoints) addSubpath(s.subpath);

  const entryPoints: EntryPointAnalysis[] = [];
  const sharedDeclarationCache = new Map<string, DeclarationParseResult>();
  const stats: AnalysisStats = {
    filesAnalyzed: 0,
    confirmedSymbols: 0,
    inferredSymbols: 0,
    uncertainSymbols: 0,
  };

  for (const subpath of orderedSubpaths) {
    const declEp = declBySubpath.get(subpath);
    const srcEp = srcBySubpath.get(subpath);

    let declarationResult: DeclarationParseResult | null = null;
    let sourceResult: SourceParseResult | null = null;

    if (declEp) {
      try {
        declarationResult = await parsePackageDeclarations(
          [declEp.declarationPath],
          canonicalPackagePath,
          { entryPoint: subpath, fileCache: sharedDeclarationCache }
        );
        warnings.push(...declarationResult.warnings);
        stats.filesAnalyzed += declarationResult.filesAnalyzed;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        warnings.push({
          code: 'PARSE_ERROR',
          message: `Declaration analysis failed for "${subpath}": ${message}`,
          entryPoint: subpath,
        });
      }
    }

    const declSymbolCount = declarationResult
      ? declarationResult.functions.length +
        declarationResult.classes.length +
        declarationResult.values.length
      : 0;
    const needsSourceFallback = !declEp || !declarationResult || declSymbolCount === 0;

    if (srcEp && needsSourceFallback) {
      try {
        sourceResult = await parsePackageSources(
          [srcEp.runtimePath],
          canonicalPackagePath,
          { entryPoint: subpath }
        );
        warnings.push(...sourceResult.warnings);
        stats.filesAnalyzed += sourceResult.filesAnalyzed;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        warnings.push({
          code: 'PARSE_ERROR',
          message: `Source analysis failed for "${subpath}": ${message}`,
          entryPoint: subpath,
        });
      }
    }

    const runtimePath = toSafeRelativePath(canonicalPackagePath, srcEp?.runtimePath);
    const declarationPath = toSafeRelativePath(canonicalPackagePath, declEp?.declarationPath);
    const moduleFormat = detectModuleFormat(
      packageInfo.packageJson,
      runtimePath,
      srcEp?.moduleFormat
    );

    const entryPoint = mergeEntryPointResults(
      subpath,
      moduleFormat,
      runtimePath,
      declarationPath,
      declarationResult,
      sourceResult
    );

    countConfidence(entryPoint.functions, stats);
    countConfidence(entryPoint.classes, stats);
    countConfidence(entryPoint.values, stats);
    entryPoints.push(entryPoint);
  }

  const totalExports = entryPoints.reduce(
    (sum, ep) => sum + ep.functions.length + ep.classes.length + ep.values.length,
    0
  );

  if (totalExports === 0 && warnings.length === 0) {
    warnings.push({
      code: 'MISSING_ENTRY_POINT',
      message: `No public API exports could be extracted from declaration or source entry points for "${packageInfo.name}@${packageInfo.version}".`,
      entryPoint: '.',
    });
  }

  return {
    packageName: packageInfo.name,
    version: packageInfo.version,
    packageDescription: packageInfo.description,
    packagePath: packageInfo.packagePath,
    entryPoints,
    warnings,
    stats,
  };
}
