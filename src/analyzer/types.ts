/**
 * Data contracts for Milestone 2B: Static API Analyzer.
 * Represents publicly exported API surfaces discovered from an extracted npm package,
 * independent of MCP tool generation.
 */

/**
 * Certainty level of an extracted symbol or parameter.
 * - 'confirmed': Derived from explicit TypeScript declarations or unambiguous static signatures.
 * - 'inferred': Derived from JS/CJS/ESM AST heuristics or JSDoc annotations.
 * - 'uncertain': Unresolved, dynamic, or ambiguous export shape.
 */
export type ConfidenceLevel = 'confirmed' | 'inferred' | 'uncertain';

/**
 * Origin mechanism used to extract a symbol or signature.
 */
export type AnalysisSource = 'declaration' | 'source-ast';

/**
 * Module format detected for a package entry point.
 */
export type ModuleFormat = 'esm' | 'cjs' | 'dual' | 'unknown';

/**
 * Represents a parameter of an exported function, method, or constructor.
 */
export interface ParameterInfo {
  /** Parameter identifier name. */
  name: string;
  /** True if marked optional (`?`) or given a default value. */
  optional: boolean;
  /** True if this is a rest parameter (`...args`). */
  rest: boolean;
  /** Static type annotation or JSDoc type string, if known. */
  typeText?: string;
  /** Static default value expression text, if present. */
  defaultValue?: string;
  /** Parameter description extracted from JSDoc `@param`, if available. */
  description?: string;
  /** Certainty of the parameter's name, optionality, and type information. */
  confidence: ConfidenceLevel;
}

/**
 * Represents a callable signature, used to preserve TypeScript overload declarations.
 */
export interface CallSignature {
  /** Ordered list of parameters for this signature. */
  parameters: ParameterInfo[];
  /** Return type annotation text, if known. */
  returnType?: string;
  /** JSDoc summary associated with this overload, if different from the primary signature. */
  description?: string;
}

/**
 * Represents a publicly exported function discovered via an entry point.
 */
export interface ExportedFunction {
  /** Stable deterministic identifier for this symbol (e.g. `<entryPoint>#<exportName>`). */
  symbolId: string;
  /** Declared function identifier, or `exportName` for anonymous exports. */
  name: string;
  /** Public export binding name (e.g. `'default'` or `'slugify'`). */
  exportName: string;
  /** Package subpath through which this function is exported (e.g. `'.'`, `'./utils'`). */
  entryPoint: string;
  /** Relative path from `packagePath` to the file declaring this function. */
  sourceFile: string;
  /** Primary signature parameters. */
  parameters: ParameterInfo[];
  /** Primary signature return type text, if known. */
  returnType?: string;
  /** Additional overload signatures when multiple TypeScript overloads exist. */
  overloads?: CallSignature[];
  /** True if declared `async` or returning a `Promise<...>` type. */
  isAsync: boolean;
  /** JSDoc summary or description, if available. */
  description?: string;
  /** Extraction mechanism used to discover this function. */
  source: AnalysisSource;
  /** Certainty rating for this symbol's signature. */
  confidence: ConfidenceLevel;
}

/**
 * Represents a public method on an exported class.
 */
export interface ExportedMethod {
  /** Stable deterministic identifier for this method (e.g. `<classSymbolId>.<name>`). */
  symbolId: string;
  /** Method name. */
  name: string;
  /** Relative path from `packagePath` to the file declaring this method. */
  sourceFile: string;
  /** True for `static` class methods. */
  isStatic: boolean;
  /** True if declared `async` or returning a `Promise<...>` type. */
  isAsync: boolean;
  /** Primary signature parameters. */
  parameters: ParameterInfo[];
  /** Primary signature return type text, if known. */
  returnType?: string;
  /** Additional overload signatures when multiple TypeScript overloads exist. */
  overloads?: CallSignature[];
  /** JSDoc summary or description, if available. */
  description?: string;
  /** Extraction mechanism used to discover this method. */
  source: AnalysisSource;
  /** Certainty rating for this method's signature. */
  confidence: ConfidenceLevel;
}

/**
 * Represents a publicly exported class discovered via an entry point.
 */
export interface ExportedClass {
  /** Stable deterministic identifier for this class (e.g. `<entryPoint>#<exportName>`). */
  symbolId: string;
  /** Declared class identifier, or `exportName` for anonymous exports. */
  name: string;
  /** Public export binding name (e.g. `'default'` or `'SlugBuilder'`). */
  exportName: string;
  /** Package subpath through which this class is exported (e.g. `'.'`, `'./utils'`). */
  entryPoint: string;
  /** Relative path from `packagePath` to the file declaring this class. */
  sourceFile: string;
  /** JSDoc summary or description, if available. */
  description?: string;
  /** Constructor parameters, if a constructor is declared. */
  constructorParams: ParameterInfo[];
  /** Additional constructor overload signatures, if present. */
  constructorOverloads?: CallSignature[];
  /** Publicly accessible methods on the class. */
  methods: ExportedMethod[];
  /** Extraction mechanism used to discover this class. */
  source: AnalysisSource;
  /** Certainty rating for this class definition. */
  confidence: ConfidenceLevel;
}

/**
 * Represents a non-callable publicly exported value (e.g. constant, configuration object, enum).
 */
export interface ExportedValue {
  /** Stable deterministic identifier for this value (e.g. `<entryPoint>#<exportName>`). */
  symbolId: string;
  /** Declared identifier name, or `exportName` for anonymous/default exports. */
  name: string;
  /** Public export binding name (e.g. `'default'` or `'VERSION'`). */
  exportName: string;
  /** Package subpath through which this value is exported (e.g. `'.'`, `'./utils'`). */
  entryPoint: string;
  /** Relative path from `packagePath` to the file declaring this value. */
  sourceFile: string;
  /** Static type annotation or concise value/kind description, if known. */
  typeText?: string;
  /** JSDoc summary or description, if available. */
  description?: string;
  /** Extraction mechanism used to discover this value. */
  source: AnalysisSource;
  /** Certainty rating for this exported value. */
  confidence: ConfidenceLevel;
}

/**
 * Analysis results for a single resolved package entry point or subpath export.
 */
export interface EntryPointAnalysis {
  /** Package subpath key (e.g. `'.'` or `'./utils'`). */
  subpath: string;
  /** Detected module format for this entry point. */
  moduleFormat: ModuleFormat;
  /** Relative path from `packagePath` to the runtime entry file, if resolved. */
  runtimePath?: string;
  /** Relative path from `packagePath` to the declaration entry file, if resolved. */
  declarationPath?: string;
  /** Publicly exported functions reachable from this entry point. */
  functions: ExportedFunction[];
  /** Publicly exported classes reachable from this entry point. */
  classes: ExportedClass[];
  /** Non-callable publicly exported values (constants, objects, etc.) reachable from this entry point. */
  values: ExportedValue[];
}

/**
 * Machine-readable warning codes emitted when static analysis encounters limits or ambiguity.
 */
export type AnalysisWarningCode =
  | 'DYNAMIC_EXPORTS'
  | 'MISSING_ENTRY_POINT'
  | 'UNRESOLVED_REEXPORT'
  | 'PATH_OUTSIDE_PACKAGE'
  | 'LIMIT_REACHED'
  | 'PARSE_ERROR'
  | (string & {});

/**
 * Structured diagnostic emitted during static package analysis.
 */
export interface AnalysisWarning {
  /** Warning category code. */
  code: AnalysisWarningCode;
  /** Human-readable explanation of the limitation or issue. */
  message: string;
  /** Associated entry point subpath, if applicable. */
  entryPoint?: string;
  /** Relative path from `packagePath` to the affected file, if applicable. */
  sourceFile?: string;
}

/**
 * Summary counts for a completed package analysis.
 */
export interface AnalysisStats {
  /** Total number of declaration and source files parsed. */
  filesAnalyzed: number;
  /** Number of exported symbols with `'confirmed'` confidence. */
  confirmedSymbols: number;
  /** Number of exported symbols with `'inferred'` confidence. */
  inferredSymbols: number;
  /** Number of exported symbols with `'uncertain'` confidence. */
  uncertainSymbols: number;
}

/**
 * Complete static API analysis output for an extracted npm package.
 */
export interface PackageApiAnalysis {
  /** Package name matching `ResolvedPackageInfo.name`. */
  packageName: string;
  /** Package version matching `ResolvedPackageInfo.version`. */
  version: string;
  /** Package description from `package.json` or registry metadata. */
  packageDescription: string;
  /** Root directory of the extracted package. */
  packagePath: string;
  /** Analyzed public entry points and their discovered exports. */
  entryPoints: EntryPointAnalysis[];
  /** Non-fatal warnings describing incomplete or dynamic export surfaces. */
  warnings: AnalysisWarning[];
  /** Aggregate analysis statistics. */
  stats: AnalysisStats;
}
