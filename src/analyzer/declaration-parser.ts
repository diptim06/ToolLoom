import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import {
  AnalysisSource,
  AnalysisWarning,
  CallSignature,
  ConfidenceLevel,
  ExportedClass,
  ExportedFunction,
  ExportedMethod,
  ExportedValue,
  ParameterInfo,
} from './types';

const DEFAULT_MAX_DEPTH = 10;
const DEFAULT_MAX_FILES = 50;

export interface DeclarationParseOptions {
  entryPoint?: string;
  maxDepth?: number;
  maxFiles?: number;
}

export interface DeclarationParseResult {
  functions: ExportedFunction[];
  classes: ExportedClass[];
  values: ExportedValue[];
  warnings: AnalysisWarning[];
  filesAnalyzed: number;
}

type LocalSymbolInfo =
  | {
      kind: 'function';
      data: ExportedFunction;
    }
  | {
      kind: 'class';
      data: ExportedClass;
    }
  | {
      kind: 'value';
      data: ExportedValue;
    };

function makeSymbolId(entryPoint: string, exportName: string): string {
  return `${entryPoint}#${exportName}`;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) {
    return false;
  }
  const modifiers = ts.getModifiers(node);
  return Boolean(modifiers?.some((m) => m.kind === kind));
}

function isAsyncSignature(node: ts.Node, returnType?: string): boolean {
  if (hasModifier(node, ts.SyntaxKind.AsyncKeyword)) {
    return true;
  }
  return Boolean(returnType && /^(?:Promise|PromiseLike)\s*</.test(returnType));
}

function extractJsDocText(comment: string | ts.NodeArray<ts.JSDocComment> | undefined): string | undefined {
  if (typeof comment === 'string') {
    const text = comment.trim();
    return text || undefined;
  }
  if (Array.isArray(comment)) {
    const text = comment
      .map((part) => (typeof part === 'string' ? part : part.text || ''))
      .join('')
      .trim();
    return text || undefined;
  }
  return undefined;
}

/**
 * Extracts JSDoc summary description and `@param` descriptions from a node if present.
 */
function extractJsDocInfo(
  node: ts.Node,
  sourceFile: ts.SourceFile
): { description?: string; paramDescriptions: Map<string, string> } {
  const paramDescriptions = new Map<string, string>();
  let description: string | undefined;

  const jsDocs = ts.getJSDocCommentsAndTags(node);
  for (const doc of jsDocs) {
    if (ts.isJSDoc(doc)) {
      if (!description) {
        description = extractJsDocText(doc.comment);
      }
      if (doc.tags) {
        for (const tag of doc.tags) {
          if (ts.isJSDocParameterTag(tag)) {
            const paramName = tag.name.getText(sourceFile);
            const paramDesc = extractJsDocText(tag.comment);
            if (paramName && paramDesc && !paramDescriptions.has(paramName)) {
              paramDescriptions.set(paramName, paramDesc);
            }
          }
        }
      }
    }
  }

  // Fallback to leading comment ranges if AST JSDoc nodes are absent
  if (!description) {
    const fullText = sourceFile.text;
    const commentRanges = ts.getLeadingCommentRanges(fullText, node.pos);
    if (commentRanges && commentRanges.length > 0) {
      for (const range of commentRanges) {
        if (range.kind === ts.SyntaxKind.MultiLineCommentTrivia) {
          const raw = fullText.substring(range.pos, range.end);
          if (raw.startsWith('/**')) {
            const cleaned = raw
              .replace(/^\/\*\*|\*\/$/g, '')
              .split('\n')
              .map((line) => line.replace(/^\s*\*\s?/, '').trim())
              .filter((line) => line.length > 0 && !line.startsWith('@'))
              .join(' ')
              .trim();
            if (cleaned) {
              description = cleaned;
              break;
            }
          }
        }
      }
    }
  }

  return { description, paramDescriptions };
}

/**
 * Parses a TypeScript parameter node into a ParameterInfo.
 */
function parseParameter(
  param: ts.ParameterDeclaration,
  sourceFile: ts.SourceFile,
  paramDescriptions: Map<string, string>
): ParameterInfo {
  const name = param.name.getText(sourceFile);
  const optional = Boolean(param.questionToken || param.initializer);
  const rest = Boolean(param.dotDotDotToken);
  const typeText = param.type ? param.type.getText(sourceFile).trim() : undefined;
  const defaultValue = param.initializer ? param.initializer.getText(sourceFile).trim() : undefined;
  const description = paramDescriptions.get(name);

  return {
    name,
    optional,
    rest,
    ...(typeText ? { typeText } : {}),
    ...(defaultValue ? { defaultValue } : {}),
    ...(description ? { description } : {}),
    confidence: 'confirmed',
  };
}

/**
 * Extracts constructor parameters and overloads from a class declaration.
 */
function extractClassConstructors(
  classNode: ts.ClassDeclaration,
  sourceFile: ts.SourceFile
): { constructorParams: ParameterInfo[]; constructorOverloads?: CallSignature[] } {
  const signatures: CallSignature[] = [];

  for (const member of classNode.members) {
    if (ts.isConstructorDeclaration(member)) {
      const { description, paramDescriptions } = extractJsDocInfo(member, sourceFile);
      const parameters = member.parameters.map((p) =>
        parseParameter(p, sourceFile, paramDescriptions)
      );
      signatures.push({
        parameters,
        ...(description ? { description } : {}),
      });
    }
  }

  if (signatures.length === 0) {
    return { constructorParams: [] };
  }

  const [primary, ...rest] = signatures;
  return {
    constructorParams: primary.parameters,
    ...(rest.length > 0 ? { constructorOverloads: rest } : {}),
  };
}

/**
 * Extracts public methods (including overloads) from a class declaration.
 */
function extractClassMethods(
  classNode: ts.ClassDeclaration,
  sourceFile: ts.SourceFile,
  classSymbolId: string,
  formattedPath: string
): ExportedMethod[] {
  const methodsMap = new Map<string, ExportedMethod>();

  for (const member of classNode.members) {
    if (!ts.isMethodDeclaration(member)) {
      continue;
    }
    if (
      hasModifier(member, ts.SyntaxKind.PrivateKeyword) ||
      hasModifier(member, ts.SyntaxKind.ProtectedKeyword) ||
      ts.isPrivateIdentifier(member.name)
    ) {
      continue;
    }

    const name = member.name.getText(sourceFile);
    const isStatic = hasModifier(member, ts.SyntaxKind.StaticKeyword);
    const key = `${isStatic ? 'static:' : 'instance:'}${name}`;
    const { description, paramDescriptions } = extractJsDocInfo(member, sourceFile);
    const parameters = member.parameters.map((p) =>
      parseParameter(p, sourceFile, paramDescriptions)
    );
    const returnType = member.type ? member.type.getText(sourceFile).trim() : undefined;
    const isAsync = isAsyncSignature(member, returnType);

    const existing = methodsMap.get(key);
    if (!existing) {
      methodsMap.set(key, {
        symbolId: `${classSymbolId}.${name}`,
        name,
        sourceFile: formattedPath,
        isStatic,
        isAsync,
        parameters,
        ...(returnType ? { returnType } : {}),
        ...(description ? { description } : {}),
        source: 'declaration',
        confidence: 'confirmed',
      });
    } else {
      const overload: CallSignature = {
        parameters,
        ...(returnType ? { returnType } : {}),
        ...(description ? { description } : {}),
      };
      existing.overloads = existing.overloads ? [...existing.overloads, overload] : [overload];
      if (isAsync) {
        existing.isAsync = true;
      }
    }
  }

  return Array.from(methodsMap.values());
}

/**
 * Resolves a relative declaration import/export specifier to an existing file path.
 * Skips non-relative external module specifiers and enforces packagePath containment.
 */
function resolveRelativeDeclarationPath(
  currentFilePath: string,
  moduleSpecifier: string,
  packagePath?: string
): string | null {
  if (!moduleSpecifier.startsWith('.')) {
    return null;
  }

  const baseDir = path.dirname(currentFilePath);
  const directPath = path.resolve(baseDir, moduleSpecifier);

  const candidatesToTry = [
    directPath,
    `${directPath}.d.ts`,
    `${directPath}.d.mts`,
    `${directPath}.d.cts`,
    path.join(directPath, 'index.d.ts'),
    path.join(directPath, 'index.d.mts'),
    path.join(directPath, 'index.d.cts'),
  ];

  for (const candidate of candidatesToTry) {
    if (fs.existsSync(candidate)) {
      try {
        if (fs.statSync(candidate).isFile()) {
          if (packagePath) {
            const rel = path.relative(packagePath, candidate);
            if (rel.startsWith('..') || path.isAbsolute(rel)) {
              return null;
            }
          }
          return candidate;
        }
      } catch {
        // Continue checking
      }
    }
  }

  return null;
}

/**
 * Computes the relative file path within packagePath.
 */
function formatFilePath(filePath: string, packagePath?: string): string {
  if (!packagePath) {
    return filePath;
  }
  const rel = path.relative(packagePath, filePath);
  return rel.startsWith('..') ? filePath : rel;
}

function rebindClassSymbolId(cls: ExportedClass, entryPoint: string, exportName: string): ExportedClass {
  const newSymbolId = makeSymbolId(entryPoint, exportName);
  return {
    ...cls,
    symbolId: newSymbolId,
    exportName,
    entryPoint,
    methods: cls.methods.map((m) => ({
      ...m,
      symbolId: `${newSymbolId}.${m.name}`,
    })),
  };
}

/**
 * Parses a single TypeScript declaration file (.d.ts, .d.mts, .d.cts) using the TypeScript
 * compiler AST, statically extracting exported functions, classes, methods, values, and re-exports.
 */
export async function parseDeclarationFile(
  filePath: string,
  packagePath?: string,
  visitedFiles: Set<string> = new Set(),
  options: DeclarationParseOptions = {},
  depth: number = 0
): Promise<DeclarationParseResult> {
  const entryPoint = options.entryPoint ?? '.';
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const warnings: AnalysisWarning[] = [];

  const canonicalPath = path.resolve(filePath);
  if (visitedFiles.has(canonicalPath)) {
    return { functions: [], classes: [], values: [], warnings, filesAnalyzed: 0 };
  }
  if (depth > maxDepth || visitedFiles.size >= maxFiles) {
    warnings.push({
      code: 'LIMIT_REACHED',
      message: `Declaration traversal limit reached (depth=${depth}, files=${visitedFiles.size}).`,
      entryPoint,
      sourceFile: formatFilePath(canonicalPath, packagePath),
    });
    return { functions: [], classes: [], values: [], warnings, filesAnalyzed: 0 };
  }
  visitedFiles.add(canonicalPath);

  let sourceText: string;
  try {
    sourceText = await fs.promises.readFile(canonicalPath, 'utf8');
  } catch {
    return { functions: [], classes: [], values: [], warnings, filesAnalyzed: 0 };
  }

  const sourceFile = ts.createSourceFile(
    canonicalPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true
  );

  const functionsMap = new Map<string, ExportedFunction>();
  const classesMap = new Map<string, ExportedClass>();
  const valuesMap = new Map<string, ExportedValue>();
  const localSymbols = new Map<string, LocalSymbolInfo>();
  const isModule = ts.isExternalModule(sourceFile);
  const formattedPath = formatFilePath(canonicalPath, packagePath);
  const source: AnalysisSource = 'declaration';
  const confidence: ConfidenceLevel = 'confirmed';
  let filesAnalyzed = 1;

  const addFunction = (fn: ExportedFunction) => {
    const existing = functionsMap.get(fn.exportName);
    if (!existing) {
      functionsMap.set(fn.exportName, fn);
      return;
    }
    const overload: CallSignature = {
      parameters: fn.parameters,
      ...(fn.returnType ? { returnType: fn.returnType } : {}),
      ...(fn.description ? { description: fn.description } : {}),
    };
    existing.overloads = existing.overloads ? [...existing.overloads, overload] : [overload];
    if (fn.isAsync) {
      existing.isAsync = true;
    }
  };

  const addClass = (cls: ExportedClass) => {
    if (!classesMap.has(cls.exportName)) {
      classesMap.set(cls.exportName, cls);
    }
  };

  const addValue = (val: ExportedValue) => {
    if (!valuesMap.has(val.exportName)) {
      valuesMap.set(val.exportName, val);
    }
  };

  // First pass: collect local symbols and direct exports
  for (const statement of sourceFile.statements) {
    // 1. Function declarations (including overloads)
    if (ts.isFunctionDeclaration(statement)) {
      const isExported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
      const isDefault = hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
      const declaredName = statement.name
        ? statement.name.getText(sourceFile)
        : isDefault
          ? 'default'
          : undefined;

      if (declaredName) {
        const exportName = isDefault ? 'default' : declaredName;
        const { description, paramDescriptions } = extractJsDocInfo(statement, sourceFile);
        const parameters = statement.parameters.map((p) =>
          parseParameter(p, sourceFile, paramDescriptions)
        );
        const returnType = statement.type ? statement.type.getText(sourceFile).trim() : undefined;
        const isAsync = isAsyncSignature(statement, returnType);

        const fnRecord: ExportedFunction = {
          symbolId: makeSymbolId(entryPoint, exportName),
          name: declaredName,
          exportName,
          entryPoint,
          sourceFile: formattedPath,
          parameters,
          ...(returnType ? { returnType } : {}),
          isAsync,
          ...(description ? { description } : {}),
          source,
          confidence,
        };

        const existingLocal = localSymbols.get(declaredName);
        if (existingLocal && existingLocal.kind === 'function') {
          const overload: CallSignature = {
            parameters,
            ...(returnType ? { returnType } : {}),
            ...(description ? { description } : {}),
          };
          existingLocal.data.overloads = existingLocal.data.overloads
            ? [...existingLocal.data.overloads, overload]
            : [overload];
        } else {
          localSymbols.set(declaredName, { kind: 'function', data: fnRecord });
        }

        if (isExported || !isModule) {
          addFunction(fnRecord);
        }
      }
    }

    // 2. Class declarations
    else if (ts.isClassDeclaration(statement)) {
      const isExported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
      const isDefault = hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
      const declaredName = statement.name
        ? statement.name.getText(sourceFile)
        : isDefault
          ? 'default'
          : undefined;

      if (declaredName) {
        const exportName = isDefault ? 'default' : declaredName;
        const symbolId = makeSymbolId(entryPoint, exportName);
        const { description } = extractJsDocInfo(statement, sourceFile);
        const { constructorParams, constructorOverloads } = extractClassConstructors(
          statement,
          sourceFile
        );
        const methods = extractClassMethods(statement, sourceFile, symbolId, formattedPath);

        const classRecord: ExportedClass = {
          symbolId,
          name: declaredName,
          exportName,
          entryPoint,
          sourceFile: formattedPath,
          ...(description ? { description } : {}),
          constructorParams,
          ...(constructorOverloads ? { constructorOverloads } : {}),
          methods,
          source,
          confidence,
        };

        localSymbols.set(declaredName, { kind: 'class', data: classRecord });

        if (isExported || !isModule) {
          addClass(classRecord);
        }
      }
    }

    // 3. Variable statements (constants / values / function-typed variables)
    else if (ts.isVariableStatement(statement)) {
      const isExported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
      const statementDoc = extractJsDocInfo(statement, sourceFile);

      for (const decl of statement.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) {
          continue;
        }
        const varName = decl.name.getText(sourceFile);
        const declDoc = extractJsDocInfo(decl, sourceFile);
        const description = declDoc.description || statementDoc.description;
        const paramDescriptions =
          declDoc.paramDescriptions.size > 0
            ? declDoc.paramDescriptions
            : statementDoc.paramDescriptions;

        if (decl.type && ts.isFunctionTypeNode(decl.type)) {
          const parameters = decl.type.parameters.map((p) =>
            parseParameter(p, sourceFile, paramDescriptions)
          );
          const returnType = decl.type.type.getText(sourceFile).trim();
          const fnRecord: ExportedFunction = {
            symbolId: makeSymbolId(entryPoint, varName),
            name: varName,
            exportName: varName,
            entryPoint,
            sourceFile: formattedPath,
            parameters,
            ...(returnType ? { returnType } : {}),
            isAsync: isAsyncSignature(decl.type, returnType),
            ...(description ? { description } : {}),
            source,
            confidence,
          };
          localSymbols.set(varName, { kind: 'function', data: fnRecord });
          if (isExported || !isModule) {
            addFunction(fnRecord);
          }
        } else {
          const typeText = decl.type ? decl.type.getText(sourceFile).trim() : undefined;
          const valRecord: ExportedValue = {
            symbolId: makeSymbolId(entryPoint, varName),
            name: varName,
            exportName: varName,
            entryPoint,
            sourceFile: formattedPath,
            ...(typeText ? { typeText } : {}),
            ...(description ? { description } : {}),
            source,
            confidence,
          };
          localSymbols.set(varName, { kind: 'value', data: valRecord });
          if (isExported || !isModule) {
            addValue(valRecord);
          }
        }
      }
    }
  }

  // Second pass: handle export clauses, re-exports, and export assignments
  for (const statement of sourceFile.statements) {
    // 4. Export declarations: export { ... } [from '...'] or export * from '...'
    if (ts.isExportDeclaration(statement)) {
      const moduleSpecifier = statement.moduleSpecifier
        ? statement.moduleSpecifier.getText(sourceFile).replace(/['"]/g, '').trim()
        : null;

      // Case A: Re-export from relative module
      if (moduleSpecifier) {
        const resolvedTarget = resolveRelativeDeclarationPath(canonicalPath, moduleSpecifier, packagePath);
        if (resolvedTarget) {
          const reExported = await parseDeclarationFile(
            resolvedTarget,
            packagePath,
            visitedFiles,
            options,
            depth + 1
          );
          filesAnalyzed += reExported.filesAnalyzed;
          warnings.push(...reExported.warnings);

          if (!statement.exportClause) {
            // export * from './module'
            for (const fn of reExported.functions) {
              addFunction(fn);
            }
            for (const cls of reExported.classes) {
              addClass(cls);
            }
            for (const val of reExported.values) {
              addValue(val);
            }
          } else if (ts.isNamedExports(statement.exportClause)) {
            const fnByName = new Map(reExported.functions.map((e) => [e.exportName, e]));
            const clsByName = new Map(reExported.classes.map((e) => [e.exportName, e]));
            const valByName = new Map(reExported.values.map((e) => [e.exportName, e]));

            for (const specifier of statement.exportClause.elements) {
              const origName = (specifier.propertyName || specifier.name).getText(sourceFile);
              const exportedName = specifier.name.getText(sourceFile);

              const matchedFn = fnByName.get(origName);
              const matchedCls = clsByName.get(origName);
              const matchedVal = valByName.get(origName);

              if (matchedFn) {
                addFunction({
                  ...matchedFn,
                  symbolId: makeSymbolId(entryPoint, exportedName),
                  exportName: exportedName,
                  entryPoint,
                });
              } else if (matchedCls) {
                addClass(rebindClassSymbolId(matchedCls, entryPoint, exportedName));
              } else if (matchedVal) {
                addValue({
                  ...matchedVal,
                  symbolId: makeSymbolId(entryPoint, exportedName),
                  exportName: exportedName,
                  entryPoint,
                });
              } else {
                const targetFile = formatFilePath(resolvedTarget, packagePath);
                addValue({
                  symbolId: makeSymbolId(entryPoint, exportedName),
                  name: origName,
                  exportName: exportedName,
                  entryPoint,
                  sourceFile: targetFile,
                  source,
                  confidence: 'uncertain',
                });
                warnings.push({
                  code: 'UNRESOLVED_REEXPORT',
                  message: `Could not resolve re-exported symbol "${origName}" as "${exportedName}" from "${moduleSpecifier}".`,
                  entryPoint,
                  sourceFile: formattedPath,
                });
              }
            }
          }
        } else if (moduleSpecifier.startsWith('.')) {
          warnings.push({
            code: 'UNRESOLVED_REEXPORT',
            message: `Re-export target "${moduleSpecifier}" could not be resolved within package boundary.`,
            entryPoint,
            sourceFile: formattedPath,
          });
        }
      }
      // Case B: Local export: export { foo, bar as baz }
      else if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const specifier of statement.exportClause.elements) {
          const localName = (specifier.propertyName || specifier.name).getText(sourceFile);
          const exportedName = specifier.name.getText(sourceFile);
          const localInfo = localSymbols.get(localName);

          if (localInfo?.kind === 'function') {
            addFunction({
              ...localInfo.data,
              symbolId: makeSymbolId(entryPoint, exportedName),
              exportName: exportedName,
              entryPoint,
            });
          } else if (localInfo?.kind === 'class') {
            addClass(rebindClassSymbolId(localInfo.data, entryPoint, exportedName));
          } else if (localInfo?.kind === 'value') {
            addValue({
              ...localInfo.data,
              symbolId: makeSymbolId(entryPoint, exportedName),
              exportName: exportedName,
              entryPoint,
            });
          } else {
            addValue({
              symbolId: makeSymbolId(entryPoint, exportedName),
              name: localName,
              exportName: exportedName,
              entryPoint,
              sourceFile: formattedPath,
              source,
              confidence: 'uncertain',
            });
          }
        }
      }
    }

    // 5. Export assignments: export default foo / export = foo
    else if (ts.isExportAssignment(statement)) {
      if (ts.isIdentifier(statement.expression)) {
        const localName = statement.expression.getText(sourceFile);
        const localInfo = localSymbols.get(localName);
        const { description } = extractJsDocInfo(statement, sourceFile);

        if (localInfo?.kind === 'function') {
          addFunction({
            ...localInfo.data,
            symbolId: makeSymbolId(entryPoint, 'default'),
            exportName: 'default',
            entryPoint,
            ...(description || localInfo.data.description
              ? { description: description || localInfo.data.description }
              : {}),
          });
        } else if (localInfo?.kind === 'class') {
          const rebound = rebindClassSymbolId(localInfo.data, entryPoint, 'default');
          addClass({
            ...rebound,
            ...(description || localInfo.data.description
              ? { description: description || localInfo.data.description }
              : {}),
          });
        } else if (localInfo?.kind === 'value') {
          addValue({
            ...localInfo.data,
            symbolId: makeSymbolId(entryPoint, 'default'),
            exportName: 'default',
            entryPoint,
            ...(description || localInfo.data.description
              ? { description: description || localInfo.data.description }
              : {}),
          });
        } else {
          addValue({
            symbolId: makeSymbolId(entryPoint, 'default'),
            name: localName,
            exportName: 'default',
            entryPoint,
            sourceFile: formattedPath,
            ...(description ? { description } : {}),
            source,
            confidence: 'uncertain',
          });
        }
      }
    }
  }

  return {
    functions: Array.from(functionsMap.values()),
    classes: Array.from(classesMap.values()),
    values: Array.from(valuesMap.values()),
    warnings,
    filesAnalyzed,
  };
}

/**
 * Analyzes prioritized candidate declaration files from an extracted package and extracts
 * all discovered API exports.
 */
export async function parsePackageDeclarations(
  candidateFiles: string[],
  packagePath: string,
  options: DeclarationParseOptions = {}
): Promise<DeclarationParseResult> {
  const functionsMap = new Map<string, ExportedFunction>();
  const classesMap = new Map<string, ExportedClass>();
  const valuesMap = new Map<string, ExportedValue>();
  const warnings: AnalysisWarning[] = [];
  const visitedFiles = new Set<string>();
  let filesAnalyzed = 0;

  for (const candidate of candidateFiles) {
    const result = await parseDeclarationFile(candidate, packagePath, visitedFiles, options, 0);
    filesAnalyzed += result.filesAnalyzed;
    warnings.push(...result.warnings);

    for (const fn of result.functions) {
      if (!functionsMap.has(fn.exportName)) {
        functionsMap.set(fn.exportName, fn);
      }
    }
    for (const cls of result.classes) {
      if (!classesMap.has(cls.exportName)) {
        classesMap.set(cls.exportName, cls);
      }
    }
    for (const val of result.values) {
      if (!valuesMap.has(val.exportName)) {
        valuesMap.set(val.exportName, val);
      }
    }
  }

  return {
    functions: Array.from(functionsMap.values()),
    classes: Array.from(classesMap.values()),
    values: Array.from(valuesMap.values()),
    warnings,
    filesAnalyzed,
  };
}
