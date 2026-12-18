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
const DEFAULT_MAX_FILES = 150;

export interface DeclarationParseOptions {
  entryPoint?: string;
  maxDepth?: number;
  maxFiles?: number;
  fileCache?: Map<string, DeclarationParseResult>;
}

export interface DeclarationParseResult {
  functions: ExportedFunction[];
  classes: ExportedClass[];
  values: ExportedValue[];
  warnings: AnalysisWarning[];
  filesAnalyzed: number;
  /** Internal set of exported type-only symbol names (type aliases, interfaces, `export type`). */
  exportedTypeNames?: Set<string>;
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

function normalizeJsDocParamName(rawName: string): { paramName: string; isBracketedText: boolean } {
  const trimmed = rawName.trim();
  const isBracketedText = trimmed.startsWith('[') && trimmed.endsWith(']');
  const unwrapped = isBracketedText ? trimmed.slice(1, -1).trim() : trimmed;
  const eqIdx = unwrapped.indexOf('=');
  const paramName = (eqIdx >= 0 ? unwrapped.slice(0, eqIdx) : unwrapped).trim();
  return { paramName, isBracketedText };
}

/**
 * Extracts JSDoc summary description, `@param` descriptions, and bracketed optional
 * parameter names from a node if present.
 */
function extractJsDocInfo(
  node: ts.Node,
  sourceFile: ts.SourceFile
): { description?: string; paramDescriptions: Map<string, string>; optionalParams: Set<string> } {
  const paramDescriptions = new Map<string, string>();
  const optionalParams = new Set<string>();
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
            const rawName = tag.name.getText(sourceFile);
            const { paramName, isBracketedText } = normalizeJsDocParamName(rawName);
            const typeNode = tag.typeExpression?.type;
            const isJsDocOptional = Boolean(
              tag.isBracketed ||
                isBracketedText ||
                (typeNode && (ts.isJSDocOptionalType(typeNode) || ts.isJSDocNullableType(typeNode)))
            );
            if (paramName && isJsDocOptional) {
              optionalParams.add(paramName);
            }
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

  return { description, paramDescriptions, optionalParams };
}

/**
 * Parses a TypeScript parameter node into a ParameterInfo.
 */
function parseParameter(
  param: ts.ParameterDeclaration,
  sourceFile: ts.SourceFile,
  paramDescriptions: Map<string, string>,
  optionalParams: Set<string> = new Set()
): ParameterInfo {
  const name = param.name.getText(sourceFile);
  const optional = Boolean(param.questionToken || param.initializer || optionalParams.has(name));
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
      const { description, paramDescriptions, optionalParams } = extractJsDocInfo(member, sourceFile);
      const parameters = member.parameters.map((p) =>
        parseParameter(p, sourceFile, paramDescriptions, optionalParams)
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
    const { description, paramDescriptions, optionalParams } = extractJsDocInfo(member, sourceFile);
    const parameters = member.parameters.map((p) =>
      parseParameter(p, sourceFile, paramDescriptions, optionalParams)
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

function isDeclarationFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts');
}

/**
 * Resolves a relative declaration import/export specifier to an existing declaration file path.
 * Prioritizes `.d.ts`/`.d.mts`/`.d.cts` candidates, maps `.js`/`.mjs`/`.cjs` specifiers to
 * their corresponding declaration files, and enforces packagePath containment.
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
  const lower = directPath.toLowerCase();
  const candidatesToTry: string[] = [];

  if (isDeclarationFile(directPath)) {
    candidatesToTry.push(directPath);
  } else if (lower.endsWith('.cjs') || lower.endsWith('.cts')) {
    const stem = directPath.slice(0, -4);
    candidatesToTry.push(`${stem}.d.cts`, `${stem}.d.ts`);
  } else if (lower.endsWith('.mjs') || lower.endsWith('.mts')) {
    const stem = directPath.slice(0, -4);
    candidatesToTry.push(`${stem}.d.mts`, `${stem}.d.ts`);
  } else if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.ts') || lower.endsWith('.tsx')) {
    const stem = directPath.replace(/\.(?:jsx?|tsx?)$/i, '');
    candidatesToTry.push(`${stem}.d.ts`, `${stem}.d.mts`, `${stem}.d.cts`);
  } else {
    candidatesToTry.push(
      `${directPath}.d.ts`,
      `${directPath}.d.mts`,
      `${directPath}.d.cts`,
      path.join(directPath, 'index.d.ts'),
      path.join(directPath, 'index.d.mts'),
      path.join(directPath, 'index.d.cts')
    );
  }

  for (const candidate of candidatesToTry) {
    if (!isDeclarationFile(candidate)) {
      continue;
    }
    if (fs.existsSync(candidate)) {
      try {
        if (fs.statSync(candidate).isFile()) {
          if (packagePath) {
            const rel = path.relative(safeRealpath(packagePath), safeRealpath(candidate));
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
  const rel = path.relative(safeRealpath(packagePath), safeRealpath(filePath));
  return rel.startsWith('..') ? filePath : rel;
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function rebindClassSymbolId(cls: ExportedClass, entryPoint: string, exportName: string): ExportedClass {
  const newSymbolId = makeSymbolId(entryPoint, exportName);
  return {
    ...cls,
    symbolId: newSymbolId,
    exportName,
    entryPoint,
    constructorParams: cls.constructorParams.map((p) => ({ ...p })),
    ...(cls.constructorOverloads
      ? {
          constructorOverloads: cls.constructorOverloads.map((o) => ({
            ...o,
            parameters: o.parameters.map((p) => ({ ...p })),
          })),
        }
      : {}),
    methods: cls.methods.map((m) => ({
      ...m,
      symbolId: `${newSymbolId}.${m.name}`,
      parameters: m.parameters.map((p) => ({ ...p })),
      ...(m.overloads
        ? {
            overloads: m.overloads.map((o) => ({
              ...o,
              parameters: o.parameters.map((p) => ({ ...p })),
            })),
          }
        : {}),
    })),
  };
}

function cloneDeclarationResult(
  result: DeclarationParseResult,
  entryPoint: string,
  filesAnalyzedOverride?: number
): DeclarationParseResult {
  return {
    functions: result.functions.map((fn) => ({
      ...fn,
      symbolId: makeSymbolId(entryPoint, fn.exportName),
      entryPoint,
      parameters: fn.parameters.map((p) => ({ ...p })),
      ...(fn.overloads
        ? {
            overloads: fn.overloads.map((o) => ({
              ...o,
              parameters: o.parameters.map((p) => ({ ...p })),
            })),
          }
        : {}),
    })),
    classes: result.classes.map((cls) => rebindClassSymbolId(cls, entryPoint, cls.exportName)),
    values: result.values.map((val) => ({
      ...val,
      symbolId: makeSymbolId(entryPoint, val.exportName),
      entryPoint,
    })),
    warnings: filesAnalyzedOverride === 0 ? [] : result.warnings.map((w) => ({ ...w })),
    filesAnalyzed: filesAnalyzedOverride ?? result.filesAnalyzed,
    ...(result.exportedTypeNames
      ? { exportedTypeNames: new Set(result.exportedTypeNames) }
      : {}),
  };
}

interface ParseDeclarationInternalResult {
  result: DeclarationParseResult;
  hasCycle: boolean;
  hitLimit: boolean;
}

async function parseDeclarationFileInternal(
  filePath: string,
  packagePath?: string,
  activeStack: Set<string> = new Set(),
  fileCache: Map<string, DeclarationParseResult> = new Map(),
  options: DeclarationParseOptions = {},
  depth: number = 0,
  entryVisitedFiles: Set<string> = new Set()
): Promise<ParseDeclarationInternalResult> {
  const entryPoint = options.entryPoint ?? '.';
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const warnings: AnalysisWarning[] = [];

  const canonicalPath = safeRealpath(filePath);
  if (!isDeclarationFile(canonicalPath)) {
    return {
      result: { functions: [], classes: [], values: [], warnings, filesAnalyzed: 0 },
      hasCycle: false,
      hitLimit: false,
    };
  }
  if (activeStack.has(canonicalPath)) {
    return {
      result: { functions: [], classes: [], values: [], warnings, filesAnalyzed: 0 },
      hasCycle: true,
      hitLimit: false,
    };
  }
  if (!entryVisitedFiles.has(canonicalPath) && (depth > maxDepth || entryVisitedFiles.size >= maxFiles)) {
    warnings.push({
      code: 'LIMIT_REACHED',
      message: `Declaration traversal limit reached (depth=${depth}, files=${entryVisitedFiles.size}).`,
      entryPoint,
      sourceFile: formatFilePath(canonicalPath, packagePath),
    });
    return {
      result: { functions: [], classes: [], values: [], warnings, filesAnalyzed: 0 },
      hasCycle: false,
      hitLimit: true,
    };
  }
  entryVisitedFiles.add(canonicalPath);

  if (fileCache.has(canonicalPath)) {
    return {
      result: cloneDeclarationResult(fileCache.get(canonicalPath)!, entryPoint, 0),
      hasCycle: false,
      hitLimit: false,
    };
  }
  activeStack.add(canonicalPath);

  let sourceText: string;
  try {
    sourceText = await fs.promises.readFile(canonicalPath, 'utf8');
  } catch {
    activeStack.delete(canonicalPath);
    return {
      result: { functions: [], classes: [], values: [], warnings, filesAnalyzed: 0 },
      hasCycle: false,
      hitLimit: false,
    };
  }

  let encounteredCycle = false;
  let encounteredLimit = false;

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
  const localImports = new Map<string, { moduleSpecifier: string; importedName: string }>();
  const localTypeNames = new Set<string>();
  const exportedTypeNames = new Set<string>();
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
        const { description, paramDescriptions, optionalParams } = extractJsDocInfo(statement, sourceFile);
        const parameters = statement.parameters.map((p) =>
          parseParameter(p, sourceFile, paramDescriptions, optionalParams)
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
        const optionalParams =
          declDoc.optionalParams.size > 0
            ? declDoc.optionalParams
            : statementDoc.optionalParams;

        if (decl.type && ts.isFunctionTypeNode(decl.type)) {
          const parameters = decl.type.parameters.map((p) =>
            parseParameter(p, sourceFile, paramDescriptions, optionalParams)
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

    // 3b. Type aliases and interfaces (tracked separately so type-only re-exports are recognized)
    else if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) {
      const typeName = statement.name.getText(sourceFile);
      localTypeNames.add(typeName);
      if (hasModifier(statement, ts.SyntaxKind.ExportKeyword) || !isModule) {
        exportedTypeNames.add(typeName);
      }
    }

    // 3c. Namespace imports: import * as ns from './module'
    else if (
      ts.isImportDeclaration(statement) &&
      statement.importClause?.namedBindings &&
      ts.isNamespaceImport(statement.importClause.namedBindings)
    ) {
      const nsName = statement.importClause.namedBindings.name.getText(sourceFile);
      const moduleSpecifier = statement.moduleSpecifier
        ? statement.moduleSpecifier.getText(sourceFile).replace(/['"]/g, '').trim()
        : null;
      const isRelative = Boolean(moduleSpecifier?.startsWith('.'));
      const resolvedTarget = moduleSpecifier
        ? resolveRelativeDeclarationPath(canonicalPath, moduleSpecifier, packagePath)
        : null;

      if (isRelative && !resolvedTarget) {
        warnings.push({
          code: 'UNRESOLVED_REEXPORT',
          message: `Namespace import "${nsName}" target "${moduleSpecifier}" could not be resolved within package boundary.`,
          entryPoint,
          sourceFile: formattedPath,
        });
      } else if (!localSymbols.has(nsName)) {
        localSymbols.set(nsName, {
          kind: 'value',
          data: {
            symbolId: makeSymbolId(entryPoint, nsName),
            name: nsName,
            exportName: nsName,
            entryPoint,
            sourceFile: resolvedTarget ? formatFilePath(resolvedTarget, packagePath) : formattedPath,
            typeText: 'namespace',
            source,
            confidence: 'confirmed',
          },
        });
      }
    }

    // 3d. Default and named value imports: import foo from './mod', import { a as b } from './mod'
    else if (
      ts.isImportDeclaration(statement) &&
      statement.importClause &&
      !statement.importClause.isTypeOnly &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const moduleSpecifier = statement.moduleSpecifier.text.trim();
      if (statement.importClause.name) {
        localImports.set(statement.importClause.name.getText(sourceFile), {
          moduleSpecifier,
          importedName: 'default',
        });
      }
      if (
        statement.importClause.namedBindings &&
        ts.isNamedImports(statement.importClause.namedBindings)
      ) {
        for (const specifier of statement.importClause.namedBindings.elements) {
          if (!specifier.isTypeOnly) {
            localImports.set(specifier.name.getText(sourceFile), {
              moduleSpecifier,
              importedName: (specifier.propertyName || specifier.name).getText(sourceFile),
            });
          }
        }
      }
    }

    // 3e. CommonJS import-equals: import foo = require('./mod')
    else if (
      ts.isImportEqualsDeclaration(statement) &&
      !statement.isTypeOnly &&
      ts.isExternalModuleReference(statement.moduleReference) &&
      ts.isStringLiteral(statement.moduleReference.expression)
    ) {
      localImports.set(statement.name.getText(sourceFile), {
        moduleSpecifier: statement.moduleReference.expression.text.trim(),
        importedName: 'default',
      });
    }
  }

  const importedModuleCache = new Map<string, DeclarationParseResult>();
  const resolveImportedDeclaration = async (
    localName: string,
    exportedName: string,
    overrideDescription?: string
  ): Promise<boolean> => {
    const imp = localImports.get(localName);
    if (!imp) {
      return false;
    }
    const resolvedTarget = resolveRelativeDeclarationPath(canonicalPath, imp.moduleSpecifier, packagePath);
    if (!resolvedTarget) {
      return false;
    }
    let targetResult = importedModuleCache.get(resolvedTarget);
    if (!targetResult) {
      const internal = await parseDeclarationFileInternal(
        resolvedTarget,
        packagePath,
        activeStack,
        fileCache,
        options,
        depth + 1,
        entryVisitedFiles
      );
      if (internal.hasCycle) encounteredCycle = true;
      if (internal.hitLimit) encounteredLimit = true;
      targetResult = internal.result;
      importedModuleCache.set(resolvedTarget, targetResult);
      filesAnalyzed += targetResult.filesAnalyzed;
      warnings.push(...targetResult.warnings);
    }

    const matchedFn = targetResult.functions.find((e) => e.exportName === imp.importedName);
    if (matchedFn) {
      addFunction({
        ...matchedFn,
        symbolId: makeSymbolId(entryPoint, exportedName),
        exportName: exportedName,
        entryPoint,
        ...(overrideDescription || matchedFn.description
          ? { description: overrideDescription || matchedFn.description }
          : {}),
      });
      return true;
    }
    const matchedCls = targetResult.classes.find((e) => e.exportName === imp.importedName);
    if (matchedCls) {
      addClass(rebindClassSymbolId(matchedCls, entryPoint, exportedName));
      return true;
    }
    const matchedVal = targetResult.values.find((e) => e.exportName === imp.importedName);
    if (matchedVal) {
      addValue({
        ...matchedVal,
        symbolId: makeSymbolId(entryPoint, exportedName),
        exportName: exportedName,
        entryPoint,
        ...(overrideDescription || matchedVal.description
          ? { description: overrideDescription || matchedVal.description }
          : {}),
      });
      return true;
    }
    if (targetResult.exportedTypeNames?.has(imp.importedName)) {
      exportedTypeNames.add(exportedName);
      return true;
    }
    return false;
  };

  // Second pass: handle export clauses, re-exports, and export assignments
  for (const statement of sourceFile.statements) {
    // 4. Export declarations: export { ... } [from '...'] or export * from '...'
    if (ts.isExportDeclaration(statement)) {
      const moduleSpecifier = statement.moduleSpecifier
        ? statement.moduleSpecifier.getText(sourceFile).replace(/['"]/g, '').trim()
        : null;

      // Explicit `export type { ... }` statement: record all exported names as type-only
      // without creating runtime exports or UNRESOLVED_REEXPORT warnings.
      if (statement.isTypeOnly && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const specifier of statement.exportClause.elements) {
          exportedTypeNames.add(specifier.name.getText(sourceFile));
        }
        continue;
      }

      // Case A: Re-export from relative module
      if (moduleSpecifier) {
        const resolvedTarget = resolveRelativeDeclarationPath(canonicalPath, moduleSpecifier, packagePath);
        if (resolvedTarget) {
          // Namespace re-export (`export * as ns from './module'`): record as a confirmed
          // namespace ExportedValue without recursively parsing the target module.
          if (statement.exportClause && ts.isNamespaceExport(statement.exportClause)) {
            const nsName = statement.exportClause.name.getText(sourceFile);
            const { description } = extractJsDocInfo(statement, sourceFile);
            addValue({
              symbolId: makeSymbolId(entryPoint, nsName),
              name: nsName,
              exportName: nsName,
              entryPoint,
              sourceFile: formatFilePath(resolvedTarget, packagePath),
              typeText: 'namespace',
              ...(description ? { description } : {}),
              source,
              confidence: 'confirmed',
            });
            continue;
          }

          const reExportInternal = await parseDeclarationFileInternal(
            resolvedTarget,
            packagePath,
            activeStack,
            fileCache,
            options,
            depth + 1,
            entryVisitedFiles
          );
          if (reExportInternal.hasCycle) {
            encounteredCycle = true;
          }
          if (reExportInternal.hitLimit) {
            encounteredLimit = true;
          }
          const reExported = reExportInternal.result;
          filesAnalyzed += reExported.filesAnalyzed;
          warnings.push(...reExported.warnings);

          if (statement.isTypeOnly && !statement.exportClause) {
            // `export type * from './module'`
            if (reExported.exportedTypeNames) {
              for (const tName of reExported.exportedTypeNames) {
                exportedTypeNames.add(tName);
              }
            }
          } else if (!statement.exportClause) {
            // `export * from './module'`
            for (const fn of reExported.functions) {
              addFunction(fn);
            }
            for (const cls of reExported.classes) {
              addClass(cls);
            }
            for (const val of reExported.values) {
              addValue(val);
            }
            if (reExported.exportedTypeNames) {
              for (const tName of reExported.exportedTypeNames) {
                exportedTypeNames.add(tName);
              }
            }
          } else if (ts.isNamedExports(statement.exportClause)) {
            const fnByName = new Map(reExported.functions.map((e) => [e.exportName, e]));
            const clsByName = new Map(reExported.classes.map((e) => [e.exportName, e]));
            const valByName = new Map(reExported.values.map((e) => [e.exportName, e]));
            const reExportedTypes = reExported.exportedTypeNames;

            for (const specifier of statement.exportClause.elements) {
              const origName = (specifier.propertyName || specifier.name).getText(sourceFile);
              const exportedName = specifier.name.getText(sourceFile);

              if (specifier.isTypeOnly) {
                exportedTypeNames.add(exportedName);
                continue;
              }

              // Check runtime declarations first to preserve declaration merging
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
              } else if (reExportedTypes?.has(origName)) {
                exportedTypeNames.add(exportedName);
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

          if (specifier.isTypeOnly) {
            exportedTypeNames.add(exportedName);
            continue;
          }

          // Check runtime declarations first to preserve declaration merging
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
          } else if (localTypeNames.has(localName)) {
            exportedTypeNames.add(exportedName);
          } else if (await resolveImportedDeclaration(localName, exportedName)) {
            // Resolved via local import declaration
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

  activeStack.delete(canonicalPath);
  const result: DeclarationParseResult = {
    functions: Array.from(functionsMap.values()),
    classes: Array.from(classesMap.values()),
    values: Array.from(valuesMap.values()),
    warnings,
    filesAnalyzed,
    exportedTypeNames,
  };

  if (!encounteredCycle && !encounteredLimit) {
    fileCache.set(canonicalPath, cloneDeclarationResult(result, entryPoint));
  }

  return { result, hasCycle: encounteredCycle, hitLimit: encounteredLimit };
}

/**
 * Parses a single TypeScript declaration file (.d.ts, .d.mts, .d.cts) using the TypeScript
 * compiler AST, statically extracting exported functions, classes, methods, values, and re-exports.
 */
export async function parseDeclarationFile(
  filePath: string,
  packagePath?: string,
  activeStack: Set<string> = new Set(),
  options: DeclarationParseOptions = {},
  depth: number = 0,
  fileCache: Map<string, DeclarationParseResult> = options.fileCache ?? new Map()
): Promise<DeclarationParseResult> {
  const internal = await parseDeclarationFileInternal(
    filePath,
    packagePath,
    activeStack,
    fileCache,
    options,
    depth,
    new Set<string>()
  );
  return internal.result;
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
  const fileCache = options.fileCache ?? new Map<string, DeclarationParseResult>();
  const entryVisitedFiles = new Set<string>();
  let filesAnalyzed = 0;

  for (const candidate of candidateFiles) {
    const activeStack = new Set<string>();
    const internal = await parseDeclarationFileInternal(
      candidate,
      packagePath,
      activeStack,
      fileCache,
      options,
      0,
      entryVisitedFiles
    );
    const result = internal.result;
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
