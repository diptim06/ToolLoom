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
import { findDeclarationFiles } from './declaration-discovery';
import {
  DeclarationParseResult,
  parsePackageDeclarations,
} from './declaration-parser';
import { findSourceFiles } from './source-discovery';
import { parsePackageSources, SourceParseResult } from './source-parser';

export * from './types';
export { findDeclarationFiles } from './declaration-discovery';
export {
  DeclarationParseOptions,
  DeclarationParseResult,
  parseDeclarationFile,
  parsePackageDeclarations,
} from './declaration-parser';
export { findSourceFiles } from './source-discovery';
export {
  SourceParseOptions,
  SourceParseResult,
  parsePackageSources,
  parseSourceFile,
} from './source-parser';

function toSafeRelativePath(packagePath: string, candidatePath?: string): string | undefined {
  if (!candidatePath) {
    return undefined;
  }
  const rel = path.relative(path.resolve(packagePath), path.resolve(candidatePath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return undefined;
  }
  return rel;
}

function detectModuleFormat(
  packageJson: Record<string, unknown>,
  runtimePath?: string
): ModuleFormat {
  const pkgType = typeof packageJson.type === 'string' ? packageJson.type : undefined;
  const hasModuleField = typeof packageJson.module === 'string';
  const exportsField = packageJson.exports;

  let hasImport = false;
  let hasRequire = false;
  if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
    const root = (exportsField as Record<string, unknown>)['.'] ?? exportsField;
    if (root && typeof root === 'object' && !Array.isArray(root)) {
      const rootObj = root as Record<string, unknown>;
      hasImport = 'import' in rootObj;
      hasRequire = 'require' in rootObj;
    }
  }

  if ((hasImport && hasRequire) || (hasModuleField && typeof packageJson.main === 'string')) {
    return 'dual';
  }
  if (pkgType === 'module' || runtimePath?.endsWith('.mjs') || hasImport) {
    return 'esm';
  }
  if (pkgType === 'commonjs' || runtimePath?.endsWith('.cjs') || hasRequire) {
    return 'cjs';
  }
  if (runtimePath?.endsWith('.js')) {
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
 * Merges declaration-first and source-AST parse results deterministically.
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
 * Analyzes an extracted npm package by discovering and statically parsing its exported API surface.
 *
 * Prioritizes authoritative TypeScript declaration files (.d.ts) first, then supplements or falls
 * back to JavaScript/TypeScript source files (.ts, .js, .mjs, etc.).
 *
 * @param packageInfo The resolved package information produced by the npm pipeline.
 * @returns Structured PackageApiAnalysis containing entry points, discovered exports, warnings, and stats.
 */
export async function analyzePackage(
  packageInfo: ResolvedPackageInfo
): Promise<PackageApiAnalysis> {
  const warnings: AnalysisWarning[] = [];
  const rootSubpath = '.';

  let declarationCandidates: string[] = [];
  let sourceCandidates: string[] = [];
  let declarationResult: DeclarationParseResult | null = null;
  let sourceResult: SourceParseResult | null = null;

  // 1. Run declaration-based analysis first
  try {
    declarationCandidates = await findDeclarationFiles(
      packageInfo.packagePath,
      packageInfo.packageJson
    );

    if (declarationCandidates.length === 0) {
      warnings.push({
        code: 'MISSING_ENTRY_POINT',
        message: `No TypeScript declaration files (.d.ts) were found for package "${packageInfo.name}@${packageInfo.version}".`,
        entryPoint: rootSubpath,
      });
    } else {
      declarationResult = await parsePackageDeclarations(
        declarationCandidates,
        packageInfo.packagePath,
        { entryPoint: rootSubpath }
      );
      warnings.push(...declarationResult.warnings);

      const declCount =
        declarationResult.functions.length +
        declarationResult.classes.length +
        declarationResult.values.length;
      if (declCount === 0) {
        warnings.push({
          code: 'MISSING_ENTRY_POINT',
          message: `Candidate declaration files were found for "${packageInfo.name}@${packageInfo.version}", but no public API exports could be extracted.`,
          entryPoint: rootSubpath,
        });
      }
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    warnings.push({
      code: 'PARSE_ERROR',
      message: `Declaration analysis failed: ${message}`,
      entryPoint: rootSubpath,
    });
  }

  // 2. Run source-based analysis to supplement missing exports or act as fallback
  try {
    sourceCandidates = await findSourceFiles(
      packageInfo.packagePath,
      packageInfo.packageJson
    );

    if (sourceCandidates.length > 0) {
      sourceResult = await parsePackageSources(
        sourceCandidates,
        packageInfo.packagePath,
        { entryPoint: rootSubpath }
      );
      warnings.push(...sourceResult.warnings);
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    warnings.push({
      code: 'PARSE_ERROR',
      message: `Source analysis failed: ${message}`,
      entryPoint: rootSubpath,
    });
  }

  const runtimePath = toSafeRelativePath(packageInfo.packagePath, sourceCandidates[0]);
  const declarationPath = toSafeRelativePath(packageInfo.packagePath, declarationCandidates[0]);
  const moduleFormat = detectModuleFormat(packageInfo.packageJson, runtimePath);

  const entryPoint = mergeEntryPointResults(
    rootSubpath,
    moduleFormat,
    runtimePath,
    declarationPath,
    declarationResult,
    sourceResult
  );

  const totalExports =
    entryPoint.functions.length +
    entryPoint.classes.length +
    entryPoint.values.length;

  if (totalExports === 0 && warnings.length === 0) {
    warnings.push({
      code: 'MISSING_ENTRY_POINT',
      message: `No public API exports could be extracted from declaration or source files for "${packageInfo.name}@${packageInfo.version}".`,
      entryPoint: rootSubpath,
    });
  }

  const stats: AnalysisStats = {
    filesAnalyzed:
      (declarationResult?.filesAnalyzed ?? 0) + (sourceResult?.filesAnalyzed ?? 0),
    confirmedSymbols: 0,
    inferredSymbols: 0,
    uncertainSymbols: 0,
  };
  countConfidence(entryPoint.functions, stats);
  countConfidence(entryPoint.classes, stats);
  countConfidence(entryPoint.values, stats);

  return {
    packageName: packageInfo.name,
    version: packageInfo.version,
    packageDescription: packageInfo.description,
    packagePath: packageInfo.packagePath,
    entryPoints: [entryPoint],
    warnings,
    stats,
  };
}
