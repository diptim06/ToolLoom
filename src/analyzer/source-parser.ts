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
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mjs', '.js', '.cjs', '.jsx'] as const;

export interface SourceParseOptions {
  entryPoint?: string;
  maxDepth?: number;
  maxFiles?: number;
}

export interface SourceParseResult {
  functions: ExportedFunction[];
  classes: ExportedClass[];
  values: ExportedValue[];
  warnings: AnalysisWarning[];
  filesAnalyzed: number;
}

interface ParseInternalResult {
  result: SourceParseResult;
  hasCycle: boolean;
}

type LocalSourceSymbol =
  | { kind: 'function'; data: ExportedFunction }
  | { kind: 'class'; data: ExportedClass }
  | { kind: 'value'; data: ExportedValue };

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

function determineConfidence(hasExplicitTypes: boolean, isUnknown = false): ConfidenceLevel {
  if (isUnknown) {
    return 'uncertain';
  }
  return hasExplicitTypes ? 'confirmed' : 'inferred';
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
 * parameter names from an AST node if present.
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
 * Extracts all bound identifier names from a binding pattern (object or array destructuring).
 */
function extractBindingNames(nameNode: ts.BindingName, sourceFile: ts.SourceFile): string[] {
  if (ts.isIdentifier(nameNode)) {
    return [nameNode.getText(sourceFile)];
  }
  const names: string[] = [];
  if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const element of nameNode.elements) {
      if (ts.isBindingElement(element)) {
        names.push(...extractBindingNames(element.name, sourceFile));
      }
    }
  }
  return names;
}

/**
 * Parses a parameter node into a ParameterInfo.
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
    confidence: determineConfidence(Boolean(typeText)),
  };
}

/**
 * Extracts parameters, return type, and async/type flags from function-like nodes.
 */
function extractFunctionDetails(
  fnNode: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
  sourceFile: ts.SourceFile,
  paramDescriptions: Map<string, string>,
  optionalParams: Set<string> = new Set()
): { parameters: ParameterInfo[]; returnType?: string; hasExplicitTypes: boolean; isAsync: boolean } {
  let hasExplicitTypes = false;

  const parameters = fnNode.parameters.map((p) => {
    const parsed = parseParameter(p, sourceFile, paramDescriptions, optionalParams);
    if (parsed.typeText) {
      hasExplicitTypes = true;
    }
    return parsed;
  });

  const returnType = fnNode.type ? fnNode.type.getText(sourceFile).trim() : undefined;
  if (returnType) {
    hasExplicitTypes = true;
  }

  return {
    parameters,
    returnType,
    hasExplicitTypes,
    isAsync: isAsyncSignature(fnNode, returnType),
  };
}

/**
 * Extracts constructor parameters, overloads, and public methods from a class node.
 */
function extractClassDetails(
  classNode: ts.ClassDeclaration | ts.ClassExpression,
  sourceFile: ts.SourceFile,
  classSymbolId: string,
  formattedPath: string
): {
  constructorParams: ParameterInfo[];
  constructorOverloads?: CallSignature[];
  methods: ExportedMethod[];
  hasExplicitTypes: boolean;
} {
  let hasExplicitTypes = false;
  const ctorSignatures: CallSignature[] = [];
  const methodsMap = new Map<string, ExportedMethod>();

  for (const member of classNode.members) {
    if (ts.isConstructorDeclaration(member)) {
      const { description, paramDescriptions, optionalParams } = extractJsDocInfo(member, sourceFile);
      const parameters = member.parameters.map((p) => {
        const parsed = parseParameter(p, sourceFile, paramDescriptions, optionalParams);
        if (parsed.typeText) {
          hasExplicitTypes = true;
        }
        return parsed;
      });
      ctorSignatures.push({
        parameters,
        ...(description ? { description } : {}),
      });
    } else if (ts.isMethodDeclaration(member)) {
      if (
        hasModifier(member, ts.SyntaxKind.PrivateKeyword) ||
        hasModifier(member, ts.SyntaxKind.ProtectedKeyword) ||
        ts.isPrivateIdentifier(member.name)
      ) {
        continue;
      }

      const methodName = member.name.getText(sourceFile);
      const isStatic = hasModifier(member, ts.SyntaxKind.StaticKeyword);
      const key = `${isStatic ? 'static:' : 'instance:'}${methodName}`;
      const { description, paramDescriptions, optionalParams } = extractJsDocInfo(member, sourceFile);
      let methodHasExplicitTypes = false;

      const parameters = member.parameters.map((p) => {
        const parsed = parseParameter(p, sourceFile, paramDescriptions, optionalParams);
        if (parsed.typeText) {
          methodHasExplicitTypes = true;
          hasExplicitTypes = true;
        }
        return parsed;
      });

      const returnType = member.type ? member.type.getText(sourceFile).trim() : undefined;
      if (returnType) {
        methodHasExplicitTypes = true;
        hasExplicitTypes = true;
      }
      const isAsync = isAsyncSignature(member, returnType);

      const existing = methodsMap.get(key);
      if (!existing) {
        methodsMap.set(key, {
          symbolId: `${classSymbolId}.${methodName}`,
          name: methodName,
          sourceFile: formattedPath,
          isStatic,
          isAsync,
          parameters,
          ...(returnType ? { returnType } : {}),
          ...(description ? { description } : {}),
          source: 'source-ast',
          confidence: determineConfidence(methodHasExplicitTypes),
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
  }

  const [primaryCtor, ...restCtors] = ctorSignatures;
  return {
    constructorParams: primaryCtor ? primaryCtor.parameters : [],
    ...(restCtors.length > 0 ? { constructorOverloads: restCtors } : {}),
    methods: Array.from(methodsMap.values()),
    hasExplicitTypes,
  };
}

/**
 * Resolves a relative import/export module specifier to an existing source file within packagePath.
 */
function resolveRelativeSourcePath(
  currentFilePath: string,
  moduleSpecifier: string,
  packagePath?: string
): string | null {
  if (!moduleSpecifier.startsWith('.')) {
    return null;
  }

  const baseDir = path.dirname(currentFilePath);
  const directPath = path.resolve(baseDir, moduleSpecifier);

  const candidatesToTry = [directPath];
  for (const ext of SOURCE_EXTENSIONS) {
    candidatesToTry.push(`${directPath}${ext}`);
    candidatesToTry.push(path.join(directPath, `index${ext}`));
  }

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

function extractRequireSpecifier(expr: ts.Expression): { specifier: string; wrapped: boolean } | null {
  if (
    ts.isCallExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === 'require' &&
    expr.arguments.length > 0
  ) {
    const first = expr.arguments[0];
    if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) {
      return { specifier: first.text.trim(), wrapped: false };
    }
  }
  if (ts.isCallExpression(expr) && expr.arguments.length === 1) {
    const inner = extractRequireSpecifier(expr.arguments[0]);
    if (inner) {
      return { specifier: inner.specifier, wrapped: true };
    }
  }
  return null;
}

function unwrapAssignmentRhs(expr: ts.Expression): ts.Expression {
  let curr = expr;
  while (
    ts.isBinaryExpression(curr) &&
    curr.operatorToken.kind === ts.SyntaxKind.EqualsToken
  ) {
    curr = curr.right;
  }
  return curr;
}

function isExportsDefaultExpr(expr: ts.Expression): boolean {
  return (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === 'exports' &&
    expr.name.text === 'default'
  );
}

/**
 * Tests whether an expression is `module.exports` or `module['exports']`.
 */
function isModuleExportsExpression(expr: ts.Expression): boolean {
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === 'module' &&
    expr.name.text === 'exports'
  ) {
    return true;
  }

  if (
    ts.isElementAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === 'module' &&
    expr.argumentExpression
  ) {
    if (
      ts.isStringLiteral(expr.argumentExpression) ||
      ts.isNoSubstitutionTemplateLiteral(expr.argumentExpression)
    ) {
      return expr.argumentExpression.text === 'exports';
    }
  }

  return false;
}

/**
 * Extracts the target export name from a CommonJS export assignment left-hand side:
 * - `exports.foo` / `exports['foo']`
 * - `module.exports.foo` / `module.exports['foo']`
 */
function getCommonJsExportTargetName(left: ts.Expression): string | null {
  if (ts.isPropertyAccessExpression(left)) {
    const expr = left.expression;
    if ((ts.isIdentifier(expr) && expr.text === 'exports') || isModuleExportsExpression(expr)) {
      return left.name.text;
    }
  }

  if (ts.isElementAccessExpression(left)) {
    const expr = left.expression;
    const isExports =
      (ts.isIdentifier(expr) && expr.text === 'exports') ||
      isModuleExportsExpression(expr);

    if (isExports && left.argumentExpression) {
      if (
        ts.isStringLiteral(left.argumentExpression) ||
        ts.isNoSubstitutionTemplateLiteral(left.argumentExpression)
      ) {
        return left.argumentExpression.text.trim();
      }
    }
  }

  return null;
}

/**
 * Internal parsing routine that returns discovered exports along with a flag indicating
 * whether an active cyclic re-export chain was encountered during evaluation.
 */
async function parseSourceFileInternal(
  filePath: string,
  packagePath?: string,
  activeStack: Set<string> = new Set(),
  fileCache: Map<string, SourceParseResult> = new Map(),
  options: SourceParseOptions = {},
  depth: number = 0
): Promise<ParseInternalResult> {
  const entryPoint = options.entryPoint ?? '.';
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const canonicalPath = path.resolve(filePath);

  if (activeStack.has(canonicalPath)) {
    return {
      result: { functions: [], classes: [], values: [], warnings: [], filesAnalyzed: 0 },
      hasCycle: true,
    };
  }

  if (fileCache.has(canonicalPath)) {
    return { result: fileCache.get(canonicalPath)!, hasCycle: false };
  }

  if (depth > maxDepth || fileCache.size + activeStack.size >= maxFiles) {
    return {
      result: {
        functions: [],
        classes: [],
        values: [],
        warnings: [
          {
            code: 'LIMIT_REACHED',
            message: `Source traversal limit reached (depth=${depth}, files=${fileCache.size + activeStack.size}).`,
            entryPoint,
            sourceFile: formatFilePath(canonicalPath, packagePath),
          },
        ],
        filesAnalyzed: 0,
      },
      hasCycle: false,
    };
  }

  activeStack.add(canonicalPath);

  let sourceText: string;
  try {
    sourceText = await fs.promises.readFile(canonicalPath, 'utf8');
  } catch {
    activeStack.delete(canonicalPath);
    return {
      result: { functions: [], classes: [], values: [], warnings: [], filesAnalyzed: 0 },
      hasCycle: false,
    };
  }

  let encounteredCycle = false;
  const sourceFile = ts.createSourceFile(
    canonicalPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true
  );

  const functionsMap = new Map<string, ExportedFunction>();
  const classesMap = new Map<string, ExportedClass>();
  const valuesMap = new Map<string, ExportedValue>();
  const warnings: AnalysisWarning[] = [];
  const localSymbols = new Map<string, LocalSourceSymbol>();
  const localImports = new Map<string, { moduleSpecifier: string; importedName: string }>();
  const localNamespaceRequires = new Map<string, string>();
  const localObjectBags = new Map<
    string,
    Map<string, { expr: ts.Expression; doc?: string; docNode?: ts.Node }>
  >();
  let exportsDefaultIdentifier: string | null = null;
  const formattedPath = formatFilePath(canonicalPath, packagePath);
  const source: AnalysisSource = 'source-ast';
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

  const addLocalSymbolAsExport = (
    localInfo: LocalSourceSymbol,
    exportName: string,
    overrideDescription?: string
  ) => {
    if (localInfo.kind === 'function') {
      addFunction({
        ...localInfo.data,
        symbolId: makeSymbolId(entryPoint, exportName),
        exportName,
        entryPoint,
        ...(overrideDescription || localInfo.data.description
          ? { description: overrideDescription || localInfo.data.description }
          : {}),
      });
    } else if (localInfo.kind === 'class') {
      const rebound = rebindClassSymbolId(localInfo.data, entryPoint, exportName);
      addClass({
        ...rebound,
        ...(overrideDescription || localInfo.data.description
          ? { description: overrideDescription || localInfo.data.description }
          : {}),
      });
    } else {
      addValue({
        ...localInfo.data,
        symbolId: makeSymbolId(entryPoint, exportName),
        exportName,
        entryPoint,
        ...(overrideDescription || localInfo.data.description
          ? { description: overrideDescription || localInfo.data.description }
          : {}),
      });
    }
  };

  const addExpressionExport = (
    exportName: string,
    expr: ts.Expression,
    description?: string,
    fallbackConfidence: ConfidenceLevel = 'inferred',
    docNode?: ts.Node
  ) => {
    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
      const exprDoc = extractJsDocInfo(docNode ?? expr, sourceFile);
      const fnDetails = extractFunctionDetails(
        expr,
        sourceFile,
        exprDoc.paramDescriptions,
        exprDoc.optionalParams
      );
      addFunction({
        symbolId: makeSymbolId(entryPoint, exportName),
        name: exportName,
        exportName,
        entryPoint,
        sourceFile: formattedPath,
        parameters: fnDetails.parameters,
        ...(fnDetails.returnType ? { returnType: fnDetails.returnType } : {}),
        isAsync: fnDetails.isAsync,
        ...(description ? { description } : {}),
        source,
        confidence: determineConfidence(fnDetails.hasExplicitTypes),
      });
    } else if (ts.isClassExpression(expr)) {
      const symbolId = makeSymbolId(entryPoint, exportName);
      const classDetails = extractClassDetails(expr, sourceFile, symbolId, formattedPath);
      addClass({
        symbolId,
        name: expr.name ? expr.name.getText(sourceFile) : exportName,
        exportName,
        entryPoint,
        sourceFile: formattedPath,
        ...(description ? { description } : {}),
        constructorParams: classDetails.constructorParams,
        ...(classDetails.constructorOverloads
          ? { constructorOverloads: classDetails.constructorOverloads }
          : {}),
        methods: classDetails.methods,
        source,
        confidence: determineConfidence(classDetails.hasExplicitTypes),
      });
    } else if (ts.isIdentifier(expr)) {
      const localInfo = localSymbols.get(expr.text);
      if (localInfo) {
        addLocalSymbolAsExport(localInfo, exportName, description);
      } else {
        addValue({
          symbolId: makeSymbolId(entryPoint, exportName),
          name: exportName,
          exportName,
          entryPoint,
          sourceFile: formattedPath,
          ...(description ? { description } : {}),
          source,
          confidence: fallbackConfidence,
        });
      }
    } else {
      addValue({
        symbolId: makeSymbolId(entryPoint, exportName),
        name: exportName,
        exportName,
        entryPoint,
        sourceFile: formattedPath,
        ...(description ? { description } : {}),
        source,
        confidence: fallbackConfidence,
      });
    }
  };

  // 1. First pass: Record top-level declarations and directly exported ES declarations
  for (const statement of sourceFile.statements) {
    // 1.1 Function declarations (including overloads)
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
        const fnDetails = extractFunctionDetails(statement, sourceFile, paramDescriptions, optionalParams);

        const fnRecord: ExportedFunction = {
          symbolId: makeSymbolId(entryPoint, exportName),
          name: declaredName,
          exportName,
          entryPoint,
          sourceFile: formattedPath,
          parameters: fnDetails.parameters,
          ...(fnDetails.returnType ? { returnType: fnDetails.returnType } : {}),
          isAsync: fnDetails.isAsync,
          ...(description ? { description } : {}),
          source,
          confidence: determineConfidence(fnDetails.hasExplicitTypes),
        };

        const existingLocal = localSymbols.get(declaredName);
        if (existingLocal && existingLocal.kind === 'function') {
          const overload: CallSignature = {
            parameters: fnDetails.parameters,
            ...(fnDetails.returnType ? { returnType: fnDetails.returnType } : {}),
            ...(description ? { description } : {}),
          };
          existingLocal.data.overloads = existingLocal.data.overloads
            ? [...existingLocal.data.overloads, overload]
            : [overload];
          if (fnDetails.isAsync) {
            existingLocal.data.isAsync = true;
          }
        } else {
          localSymbols.set(declaredName, { kind: 'function', data: fnRecord });
        }

        if (isExported) {
          addFunction(fnRecord);
        }
      }
    }

    // 1.2 Class declarations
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
        const classDetails = extractClassDetails(statement, sourceFile, symbolId, formattedPath);

        const classRecord: ExportedClass = {
          symbolId,
          name: declaredName,
          exportName,
          entryPoint,
          sourceFile: formattedPath,
          ...(description ? { description } : {}),
          constructorParams: classDetails.constructorParams,
          ...(classDetails.constructorOverloads
            ? { constructorOverloads: classDetails.constructorOverloads }
            : {}),
          methods: classDetails.methods,
          source,
          confidence: determineConfidence(classDetails.hasExplicitTypes),
        };

        localSymbols.set(declaredName, { kind: 'class', data: classRecord });

        if (isExported) {
          addClass(classRecord);
        }
      }
    }

    // 1.3 Variable declarations (functions/arrows/classes assigned to variables and destructuring)
    else if (ts.isVariableStatement(statement)) {
      const isExported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
      const statementDoc = extractJsDocInfo(statement, sourceFile);

      for (const decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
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
          const symbolId = makeSymbolId(entryPoint, varName);

          if (
            decl.initializer &&
            (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
          ) {
            const fnDetails = extractFunctionDetails(decl.initializer, sourceFile, paramDescriptions, optionalParams);
            const hasExplicitTypes = Boolean(decl.type) || fnDetails.hasExplicitTypes;
            const fnRecord: ExportedFunction = {
              symbolId,
              name: varName,
              exportName: varName,
              entryPoint,
              sourceFile: formattedPath,
              parameters: fnDetails.parameters,
              ...(fnDetails.returnType ? { returnType: fnDetails.returnType } : {}),
              isAsync: fnDetails.isAsync,
              ...(description ? { description } : {}),
              source,
              confidence: determineConfidence(hasExplicitTypes),
            };
            localSymbols.set(varName, { kind: 'function', data: fnRecord });
            if (isExported) {
              addFunction(fnRecord);
            }
          } else if (decl.type && ts.isFunctionTypeNode(decl.type)) {
            const parameters = decl.type.parameters.map((p) =>
              parseParameter(p, sourceFile, paramDescriptions, optionalParams)
            );
            const returnType = decl.type.type.getText(sourceFile).trim();
            const fnRecord: ExportedFunction = {
              symbolId,
              name: varName,
              exportName: varName,
              entryPoint,
              sourceFile: formattedPath,
              parameters,
              ...(returnType ? { returnType } : {}),
              isAsync: isAsyncSignature(decl.type, returnType),
              ...(description ? { description } : {}),
              source,
              confidence: 'confirmed',
            };
            localSymbols.set(varName, { kind: 'function', data: fnRecord });
            if (isExported) {
              addFunction(fnRecord);
            }
          } else if (decl.initializer && ts.isClassExpression(decl.initializer)) {
            const classDetails = extractClassDetails(decl.initializer, sourceFile, symbolId, formattedPath);
            const hasExplicitTypes = Boolean(decl.type) || classDetails.hasExplicitTypes;
            const classRecord: ExportedClass = {
              symbolId,
              name: varName,
              exportName: varName,
              entryPoint,
              sourceFile: formattedPath,
              ...(description ? { description } : {}),
              constructorParams: classDetails.constructorParams,
              ...(classDetails.constructorOverloads
                ? { constructorOverloads: classDetails.constructorOverloads }
                : {}),
              methods: classDetails.methods,
              source,
              confidence: determineConfidence(hasExplicitTypes),
            };
            localSymbols.set(varName, { kind: 'class', data: classRecord });
            if (isExported) {
              addClass(classRecord);
            }
          } else {
            const typeText = decl.type ? decl.type.getText(sourceFile).trim() : undefined;
            // Record `const foo = require('./mod')` or Babel `_interopRequireDefault(require('./mod'))`
            const reqInfo = decl.initializer ? extractRequireSpecifier(decl.initializer) : null;
            if (reqInfo) {
              if (reqInfo.wrapped) {
                localNamespaceRequires.set(varName, reqInfo.specifier);
              } else {
                localImports.set(varName, {
                  moduleSpecifier: reqInfo.specifier,
                  importedName: 'default',
                });
              }
            } else if (decl.initializer && ts.isObjectLiteralExpression(decl.initializer)) {
              const bag = new Map<string, { expr: ts.Expression; doc?: string; docNode?: ts.Node }>();
              for (const prop of decl.initializer.properties) {
                if (ts.isShorthandPropertyAssignment(prop)) {
                  bag.set(prop.name.text, { expr: prop.name, docNode: prop });
                } else if (ts.isPropertyAssignment(prop)) {
                  const propName =
                    ts.isStringLiteral(prop.name) || ts.isNoSubstitutionTemplateLiteral(prop.name)
                      ? prop.name.text.trim()
                      : prop.name.getText(sourceFile).replace(/['"]/g, '').trim();
                  const propDoc = extractJsDocInfo(prop, sourceFile).description;
                  bag.set(propName, {
                    expr: prop.initializer,
                    ...(propDoc ? { doc: propDoc } : {}),
                    docNode: prop,
                  });
                }
              }
              localObjectBags.set(varName, bag);
            } else if (decl.initializer) {
              const unwrapped = unwrapAssignmentRhs(decl.initializer);
              if (ts.isIdentifier(unwrapped)) {
                const existingBag = localObjectBags.get(unwrapped.text);
                if (existingBag) {
                  localObjectBags.set(varName, existingBag);
                }
                if (
                  ts.isBinaryExpression(decl.initializer) &&
                  isExportsDefaultExpr(decl.initializer.left)
                ) {
                  exportsDefaultIdentifier = unwrapped.text;
                }
              }
            }
            const valRecord: ExportedValue = {
              symbolId,
              name: varName,
              exportName: varName,
              entryPoint,
              sourceFile: formattedPath,
              ...(typeText ? { typeText } : {}),
              ...(description ? { description } : {}),
              source,
              confidence: determineConfidence(Boolean(decl.type)),
            };
            localSymbols.set(varName, { kind: 'value', data: valRecord });
            if (isExported) {
              addValue(valRecord);
            }
          }
        } else if (ts.isObjectBindingPattern(decl.name) || ts.isArrayBindingPattern(decl.name)) {
          const boundNames = extractBindingNames(decl.name, sourceFile);
          const declDoc = extractJsDocInfo(decl, sourceFile);
          const description = declDoc.description || statementDoc.description;

          if (
            ts.isObjectBindingPattern(decl.name) &&
            decl.initializer &&
            ts.isCallExpression(decl.initializer) &&
            ts.isIdentifier(decl.initializer.expression) &&
            decl.initializer.expression.text === 'require' &&
            decl.initializer.arguments.length > 0
          ) {
            const reqArg = decl.initializer.arguments[0];
            if (ts.isStringLiteral(reqArg) || ts.isNoSubstitutionTemplateLiteral(reqArg)) {
              const modSpec = reqArg.text.trim();
              for (const elem of decl.name.elements) {
                if (ts.isIdentifier(elem.name)) {
                  const localBindingName = elem.name.text;
                  const importedName = elem.propertyName
                    ? elem.propertyName.getText(sourceFile)
                    : localBindingName;
                  localImports.set(localBindingName, {
                    moduleSpecifier: modSpec,
                    importedName,
                  });
                }
              }
            }
          }

          for (const boundName of boundNames) {
            const valRecord: ExportedValue = {
              symbolId: makeSymbolId(entryPoint, boundName),
              name: boundName,
              exportName: boundName,
              entryPoint,
              sourceFile: formattedPath,
              ...(description ? { description } : {}),
              source,
              confidence: 'inferred',
            };
            localSymbols.set(boundName, { kind: 'value', data: valRecord });
            if (isExported) {
              addValue(valRecord);
            }
          }
        }
      }
    }
  }

  // 1b. Collect top-level property mutations on local object bags (e.g. `mustache.render = ...`)
  // and `exports.default = validator` aliases.
  for (const statement of sourceFile.statements) {
    if (
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const { left, right } = statement.expression;
      if (isExportsDefaultExpr(left)) {
        const unwrapped = unwrapAssignmentRhs(right);
        if (ts.isIdentifier(unwrapped)) {
          exportsDefaultIdentifier = unwrapped.text;
        }
      } else if (
        ts.isPropertyAccessExpression(left) &&
        ts.isIdentifier(left.expression)
      ) {
        const bag = localObjectBags.get(left.expression.text);
        if (bag) {
          const propDoc = extractJsDocInfo(statement, sourceFile).description;
          bag.set(left.name.text, {
            expr: right,
            ...(propDoc ? { doc: propDoc } : {}),
            docNode: statement,
          });
        }
      }
    }
  }

  const importedSourceCache = new Map<string, SourceParseResult>();
  const resolveModuleTargetExport = async (
    moduleSpecifier: string,
    importedName: string,
    exportedName: string,
    overrideDescription?: string
  ): Promise<boolean> => {
    const resolvedTarget = resolveRelativeSourcePath(canonicalPath, moduleSpecifier, packagePath);
    if (!resolvedTarget) {
      return false;
    }
    let targetResult = importedSourceCache.get(resolvedTarget);
    if (!targetResult) {
      const reExported = await parseSourceFileInternal(
        resolvedTarget,
        packagePath,
        activeStack,
        fileCache,
        options,
        depth + 1
      );
      if (reExported.hasCycle) {
        encounteredCycle = true;
      }
      targetResult = reExported.result;
      importedSourceCache.set(resolvedTarget, targetResult);
      filesAnalyzed += targetResult.filesAnalyzed;
      warnings.push(...targetResult.warnings);
    }

    const matchedFn = targetResult.functions.find((e) => e.exportName === importedName);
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
    const matchedCls = targetResult.classes.find((e) => e.exportName === importedName);
    if (matchedCls) {
      const rebound = rebindClassSymbolId(matchedCls, entryPoint, exportedName);
      addClass({
        ...rebound,
        ...(overrideDescription || matchedCls.description
          ? { description: overrideDescription || matchedCls.description }
          : {}),
      });
      return true;
    }
    const matchedVal = targetResult.values.find((e) => e.exportName === importedName);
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
    return false;
  };
  const resolveImportedSource = async (
    localName: string,
    exportedName: string,
    overrideDescription?: string
  ): Promise<boolean> => {
    const imp = localImports.get(localName);
    if (!imp) {
      return false;
    }
    return resolveModuleTargetExport(
      imp.moduleSpecifier,
      imp.importedName,
      exportedName,
      overrideDescription
    );
  };

  const expandObjectBag = async (
    bag: Map<string, { expr: ts.Expression; doc?: string; docNode?: ts.Node }>
  ): Promise<void> => {
    for (const [propName, entry] of bag.entries()) {
      const expr = entry.expr;
      if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
        const modSpec = localNamespaceRequires.get(expr.expression.text);
        if (modSpec) {
          const resolved = await resolveModuleTargetExport(
            modSpec,
            expr.name.text,
            propName,
            entry.doc
          );
          if (resolved) {
            continue;
          }
        }
      }
      if (ts.isIdentifier(expr)) {
        const localInfo = localSymbols.get(expr.text);
        if (localInfo && localInfo.kind !== 'value') {
          addLocalSymbolAsExport(localInfo, propName, entry.doc);
          continue;
        }
        if (await resolveImportedSource(expr.text, propName, entry.doc)) {
          continue;
        }
      }
      addExpressionExport(propName, expr, entry.doc, 'inferred', entry.docNode);
    }
  };

  // 2. Second pass: Named export clauses, re-exports, export default, and CommonJS module.exports
  for (const statement of sourceFile.statements) {
    // 2.1 ES export declarations
    if (ts.isExportDeclaration(statement)) {
      let moduleSpecifier: string | null = null;
      if (statement.moduleSpecifier) {
        if (
          ts.isStringLiteral(statement.moduleSpecifier) ||
          ts.isNoSubstitutionTemplateLiteral(statement.moduleSpecifier)
        ) {
          moduleSpecifier = statement.moduleSpecifier.text.trim();
        } else {
          moduleSpecifier = statement.moduleSpecifier.getText(sourceFile).replace(/['"]/g, '').trim();
        }
      }

      if (moduleSpecifier) {
        const resolvedTarget = resolveRelativeSourcePath(canonicalPath, moduleSpecifier, packagePath);
        if (resolvedTarget) {
          const reExported = await parseSourceFileInternal(
            resolvedTarget,
            packagePath,
            activeStack,
            fileCache,
            options,
            depth + 1
          );
          if (reExported.hasCycle) {
            encounteredCycle = true;
          }
          filesAnalyzed += reExported.result.filesAnalyzed;
          warnings.push(...reExported.result.warnings);

          if (!statement.exportClause) {
            for (const fn of reExported.result.functions) {
              addFunction(fn);
            }
            for (const cls of reExported.result.classes) {
              addClass(cls);
            }
            for (const val of reExported.result.values) {
              addValue(val);
            }
          } else if (ts.isNamespaceExport(statement.exportClause)) {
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
              confidence: 'inferred',
            });
          } else if (ts.isNamedExports(statement.exportClause)) {
            const fnByName = new Map(reExported.result.functions.map((e) => [e.exportName, e]));
            const clsByName = new Map(reExported.result.classes.map((e) => [e.exportName, e]));
            const valByName = new Map(reExported.result.values.map((e) => [e.exportName, e]));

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
                addValue({
                  symbolId: makeSymbolId(entryPoint, exportedName),
                  name: origName,
                  exportName: exportedName,
                  entryPoint,
                  sourceFile: formatFilePath(resolvedTarget, packagePath),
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
      } else if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const specifier of statement.exportClause.elements) {
          const localName = (specifier.propertyName || specifier.name).getText(sourceFile);
          const exportedName = specifier.name.getText(sourceFile);
          const localInfo = localSymbols.get(localName);

          if (localInfo && localInfo.kind !== 'value') {
            addLocalSymbolAsExport(localInfo, exportedName);
          } else if (await resolveImportedSource(localName, exportedName)) {
            // Resolved via local require/import
          } else if (localInfo) {
            addLocalSymbolAsExport(localInfo, exportedName);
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

    // 2.2 ES export default <expression>
    else if (ts.isExportAssignment(statement)) {
      const { description } = extractJsDocInfo(statement, sourceFile);
      if (ts.isIdentifier(statement.expression)) {
        const bag = localObjectBags.get(statement.expression.text);
        if (bag) {
          await expandObjectBag(bag);
          continue;
        }
      }
      addExpressionExport('default', statement.expression, description, 'uncertain', statement);
    }

    // 2.3 CommonJS export patterns: module.exports = ... and exports.foo = ...
    else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)) {
      const expr = statement.expression;
      if (expr.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
        continue;
      }

      const left = expr.left;
      const right = expr.right;
      const statementDoc = extractJsDocInfo(statement, sourceFile).description;

      // Pattern A: module.exports = ...
      if (isModuleExportsExpression(left)) {
        if (
          ts.isCallExpression(right) &&
          ts.isIdentifier(right.expression) &&
          right.expression.text === 'require' &&
          right.arguments.length > 0
        ) {
          const firstArg = right.arguments[0];
          if (
            ts.isStringLiteral(firstArg) ||
            ts.isNoSubstitutionTemplateLiteral(firstArg)
          ) {
            const specifier = firstArg.text.trim();
            const resolvedTarget = resolveRelativeSourcePath(canonicalPath, specifier, packagePath);
            if (resolvedTarget) {
              const reExported = await parseSourceFileInternal(
                resolvedTarget,
                packagePath,
                activeStack,
                fileCache,
                options,
                depth + 1
              );
              if (reExported.hasCycle) {
                encounteredCycle = true;
              }
              filesAnalyzed += reExported.result.filesAnalyzed;
              warnings.push(...reExported.result.warnings);
              for (const fn of reExported.result.functions) {
                addFunction(fn);
              }
              for (const cls of reExported.result.classes) {
                addClass(cls);
              }
              for (const val of reExported.result.values) {
                addValue(val);
              }
            } else if (specifier.startsWith('.')) {
              warnings.push({
                code: 'UNRESOLVED_REEXPORT',
                message: `CommonJS re-export target "${specifier}" could not be resolved within package boundary.`,
                entryPoint,
                sourceFile: formattedPath,
              });
            }
          }
        } else if (ts.isObjectLiteralExpression(right)) {
          for (const prop of right.properties) {
            if (ts.isShorthandPropertyAssignment(prop)) {
              const propName = prop.name.text;
              const localInfo = localSymbols.get(propName);
              if (localInfo && localInfo.kind !== 'value') {
                addLocalSymbolAsExport(localInfo, propName);
              } else if (await resolveImportedSource(propName, propName)) {
                // Resolved via local require/import
              } else if (localInfo) {
                addLocalSymbolAsExport(localInfo, propName);
              } else {
                addValue({
                  symbolId: makeSymbolId(entryPoint, propName),
                  name: propName,
                  exportName: propName,
                  entryPoint,
                  sourceFile: formattedPath,
                  source,
                  confidence: 'uncertain',
                });
              }
            } else if (ts.isPropertyAssignment(prop)) {
              let propName: string;
              if (
                ts.isStringLiteral(prop.name) ||
                ts.isNoSubstitutionTemplateLiteral(prop.name)
              ) {
                propName = prop.name.text.trim();
              } else {
                propName = prop.name.getText(sourceFile).replace(/['"]/g, '').trim();
              }
              const propDoc = extractJsDocInfo(prop, sourceFile).description;
              if (
                ts.isIdentifier(prop.initializer) &&
                localSymbols.get(prop.initializer.text)?.kind !== 'function' &&
                localSymbols.get(prop.initializer.text)?.kind !== 'class' &&
                (await resolveImportedSource(prop.initializer.text, propName, propDoc))
              ) {
                continue;
              }
              addExpressionExport(propName, prop.initializer, propDoc, 'inferred', prop);
            }
          }
        } else if (
          ts.isArrowFunction(right) ||
          ts.isFunctionExpression(right) ||
          ts.isClassExpression(right) ||
          ts.isIdentifier(right)
        ) {
          if (ts.isIdentifier(right)) {
            const bag = localObjectBags.get(right.text);
            if (bag) {
              await expandObjectBag(bag);
              continue;
            }
          }
          addExpressionExport('default', right, statementDoc, 'inferred', statement);
        } else if (isExportsDefaultExpr(right) && exportsDefaultIdentifier) {
          const bag = localObjectBags.get(exportsDefaultIdentifier);
          if (bag) {
            await expandObjectBag(bag);
          }
        }
      }
      // Pattern B: exports.foo = ... / module.exports.foo = ...
      else {
        const exportName = getCommonJsExportTargetName(left);
        if (exportName) {
          const propDoc = statementDoc || extractJsDocInfo(expr, sourceFile).description;
          if (
            ts.isIdentifier(right) &&
            localSymbols.get(right.text)?.kind !== 'function' &&
            localSymbols.get(right.text)?.kind !== 'class' &&
            (await resolveImportedSource(right.text, exportName, propDoc))
          ) {
            continue;
          }
          addExpressionExport(exportName, right, propDoc, 'inferred', statement);
        }
      }
    }
  }

  activeStack.delete(canonicalPath);
  const result: SourceParseResult = {
    functions: Array.from(functionsMap.values()),
    classes: Array.from(classesMap.values()),
    values: Array.from(valuesMap.values()),
    warnings,
    filesAnalyzed,
  };

  if (!encounteredCycle) {
    fileCache.set(canonicalPath, result);
  }

  return { result, hasCycle: encounteredCycle };
}

/**
 * Statically parses a JavaScript or TypeScript source file (.js, .jsx, .mjs, .cjs, .ts, .tsx)
 * and extracts exported functions, classes, public methods, values, and re-exports.
 */
export async function parseSourceFile(
  filePath: string,
  packagePath?: string,
  activeStack: Set<string> = new Set(),
  fileCache: Map<string, SourceParseResult> = new Map(),
  options: SourceParseOptions = {}
): Promise<SourceParseResult> {
  const internal = await parseSourceFileInternal(
    filePath,
    packagePath,
    activeStack,
    fileCache,
    options,
    0
  );
  return internal.result;
}

/**
 * Analyzes prioritized candidate source files from an extracted package and extracts
 * all discovered API exports.
 */
export async function parsePackageSources(
  candidateFiles: string[],
  packagePath: string,
  options: SourceParseOptions = {}
): Promise<SourceParseResult> {
  const functionsMap = new Map<string, ExportedFunction>();
  const classesMap = new Map<string, ExportedClass>();
  const valuesMap = new Map<string, ExportedValue>();
  const warnings: AnalysisWarning[] = [];
  const fileCache = new Map<string, SourceParseResult>();
  let filesAnalyzed = 0;

  for (const candidate of candidateFiles) {
    const activeStack = new Set<string>();
    const result = await parseSourceFile(candidate, packagePath, activeStack, fileCache, options);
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
