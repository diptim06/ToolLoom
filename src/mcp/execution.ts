import * as fs from 'fs';
import * as path from 'path';
import { ResolvedPackageInfo } from '../npm/types';
import { ExportedFunction, PackageApiAnalysis } from '../analyzer/types';
import {
  McpToolDefinition,
  ToolInputSchema,
  McpToolCallRequest,
  McpToolCallResult,
} from './types';
import { buildPackageTools, sanitizeToolName } from './tool-builder';
import { WorkerExecuteRequest } from './worker';
import {
  DEFAULT_EXECUTION_TIMEOUT_MS,
  DEFAULT_MAX_HEAP_MB,
  ExecutionRuntime,
  ExecutionRuntimeConfig,
  selectExecutionRuntime,
} from './runtime';

export interface ExecutionOptions extends ExecutionRuntimeConfig {
  /** Optional explicit runtime instance (for deterministic selection or testing). */
  runtime?: ExecutionRuntime;
}

/**
 * Metadata recorded in the registry for a converted and executable tool.
 */
export interface RegisteredTool {
  /** The generated MCP tool definition. */
  toolDefinition: McpToolDefinition;
  /** The source package name. */
  packageName: string;
  /** The resolved package version. */
  packageVersion: string;
  /** Absolute path to the extracted package files. */
  packagePath: string;
  /** Package subpath entry point (e.g. '.' or './utils'). */
  entryPoint: string;
  /** Relative runtime JS path for the entry point, if resolved during analysis. */
  runtimePath?: string;
  /** The original export identifier in the package. */
  exportName: string;
  /** Discovered signature and metadata from static analysis. */
  exportSignature: ExportedFunction;
}

export interface ArgumentValidationResult {
  valid: boolean;
  error?: string;
}

/**
 * Validates incoming arguments against the generated ToolInputSchema.
 * Checks for missing required arguments and validates basic JSON Schema types.
 */
export function validateToolArguments(
  schema: ToolInputSchema,
  args?: Record<string, unknown>
): ArgumentValidationResult {
  const safeArgs = args || {};

  if (typeof safeArgs !== 'object' || Array.isArray(safeArgs) || safeArgs === null) {
    return { valid: false, error: 'Arguments must be a valid object dictionary.' };
  }

  // 1. Validate required arguments
  if (schema.required && Array.isArray(schema.required)) {
    for (const reqKey of schema.required) {
      if (safeArgs[reqKey] === undefined || safeArgs[reqKey] === null) {
        return {
          valid: false,
          error: `Missing required argument: "${reqKey}".`,
        };
      }
    }
  }

  // 2. Validate types for supplied properties
  if (schema.properties) {
    for (const [key, val] of Object.entries(safeArgs)) {
      if (val === undefined) {
        continue;
      }
      const propSchema = schema.properties[key];
      if (!propSchema || !propSchema.type) {
        continue; // Unconstrained/conservative type: allow any JSON value
      }

      const expectedTypes = Array.isArray(propSchema.type) ? propSchema.type : [propSchema.type];
      const actualType = typeof val;

      const matches = expectedTypes.some((expected) => {
        if (expected === 'string') return actualType === 'string';
        if (expected === 'number') return actualType === 'number' && !isNaN(val as number);
        if (expected === 'boolean') return actualType === 'boolean';
        if (expected === 'array') return Array.isArray(val);
        if (expected === 'object') return actualType === 'object' && val !== null && !Array.isArray(val);
        return true;
      });

      if (!matches) {
        const received = Array.isArray(val) ? 'array' : val === null ? 'null' : actualType;
        return {
          valid: false,
          error: `Invalid argument type for "${key}". Expected ${expectedTypes.join(' | ')}, got ${received}.`,
        };
      }
    }
  }

  return { valid: true };
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * Verifies that a resolved file path does not escape the extracted package boundary.
 */
function assertWithinPackageBoundary(packagePath: string, targetPath: string): string {
  const canonicalPkg = safeRealpath(packagePath);
  const canonicalTarget = safeRealpath(targetPath);
  const rel = path.relative(canonicalPkg, canonicalTarget);

  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `Security boundary violation: target path "${targetPath}" is outside package boundary "${packagePath}".`
    );
  }

  return canonicalTarget;
}

/**
 * Resolves the executable JavaScript module path for a registered tool within the package boundary.
 * Never returns TypeScript declaration (.d.ts) files as an executable module path.
 */
export function resolveExecutableModulePath(
  packagePath: string,
  declaredFilePath?: string,
  entryPointRuntimePath?: string
): string {
  const canonicalPkg = safeRealpath(packagePath);

  // 0. Prefer explicit runtimePath resolved for the entry point
  if (entryPointRuntimePath) {
    const runtimeCandidate = path.resolve(canonicalPkg, entryPointRuntimePath);
    if (fs.existsSync(runtimeCandidate) && !/\.d\.(?:m|c)?ts$/.test(runtimeCandidate)) {
      return assertWithinPackageBoundary(canonicalPkg, runtimeCandidate);
    }
  }

  // 1. Try declared file path if present
  if (declaredFilePath) {
    const rawCandidate = path.resolve(canonicalPkg, declaredFilePath);

    // If candidate points to a TypeScript declaration file, look for companion JS
    if (/\.d\.(?:m|c)?ts$/.test(rawCandidate)) {
      const jsCompanion = rawCandidate.replace(/\.d\.(m|c)?ts$/, '.$1js');
      if (fs.existsSync(jsCompanion) && !/\.d\.(?:m|c)?ts$/.test(jsCompanion)) {
        return assertWithinPackageBoundary(canonicalPkg, jsCompanion);
      }
      const plainJs = rawCandidate.replace(/\.d\.ts$/, '.js');
      if (fs.existsSync(plainJs) && !/\.d\.(?:m|c)?ts$/.test(plainJs)) {
        return assertWithinPackageBoundary(canonicalPkg, plainJs);
      }
      // If no valid JS companion exists, DO NOT return the .d.ts file.
      // Fall through to package.json main and standard index entry points.
    } else if (fs.existsSync(rawCandidate) && !/\.d\.(?:m|c)?ts$/.test(rawCandidate)) {
      return assertWithinPackageBoundary(canonicalPkg, rawCandidate);
    }
  }

  // 2. Try package.json main entry point
  const pkgJsonPath = path.join(canonicalPkg, 'package.json');
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const raw = fs.readFileSync(pkgJsonPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (typeof parsed.main === 'string') {
        const mainCandidate = path.resolve(canonicalPkg, parsed.main);
        if (fs.existsSync(mainCandidate) && !/\.d\.(?:m|c)?ts$/.test(mainCandidate)) {
          return assertWithinPackageBoundary(canonicalPkg, mainCandidate);
        }
        for (const ext of ['.js', '.cjs', '.mjs']) {
          const withExt = `${mainCandidate}${ext}`;
          if (fs.existsSync(withExt)) {
            return assertWithinPackageBoundary(canonicalPkg, withExt);
          }
        }
      }
    } catch {
      // Continue fallback
    }
  }

  // 3. Fallback to standard index files
  for (const indexName of ['index.js', 'index.cjs', 'index.mjs']) {
    const indexPath = path.join(canonicalPkg, indexName);
    if (fs.existsSync(indexPath)) {
      return assertWithinPackageBoundary(canonicalPkg, indexPath);
    }
  }

  throw new Error(`Unable to resolve executable JavaScript module in "${canonicalPkg}".`);
}

/**
 * Registry mapping generated MCP tool names to package exports and execution metadata.
 */
export class ToolRegistry {
  private tools = new Map<string, RegisteredTool>();

  /**
   * Registers a single converted tool.
   */
  register(entry: RegisteredTool): void {
    this.tools.set(entry.toolDefinition.name, entry);
  }

  /**
   * Registers all eligible tools from an analyzed package.
   */
  registerPackage(
    packageInfo: ResolvedPackageInfo,
    analysis: PackageApiAnalysis,
    tools?: McpToolDefinition[]
  ): RegisteredTool[] {
    const toolDefs = tools || buildPackageTools(analysis);
    const registered: RegisteredTool[] = [];

    // Map exports by deterministic sanitized tool name across all entry points
    const exportMap = new Map<
      string,
      { fn: ExportedFunction; runtimePath?: string }
    >();
    const usedNames = new Set<string>();
    for (const ep of analysis.entryPoints) {
      for (const fn of ep.functions) {
        const baseName = sanitizeToolName(packageInfo.name, fn.exportName, fn.entryPoint);
        let allocatedName = baseName;
        if (usedNames.has(allocatedName)) {
          let index = 2;
          while (true) {
            const suffix = `_${index}`;
            const candidate = `${baseName.slice(0, 64 - suffix.length)}${suffix}`;
            if (!usedNames.has(candidate)) {
              allocatedName = candidate;
              break;
            }
            index++;
          }
        }
        usedNames.add(allocatedName);
        exportMap.set(allocatedName, { fn, runtimePath: ep.runtimePath });
      }
    }

    for (const def of toolDefs) {
      const matched = exportMap.get(def.name);
      if (matched) {
        const entry: RegisteredTool = {
          toolDefinition: def,
          packageName: packageInfo.name,
          packageVersion: packageInfo.version,
          packagePath: packageInfo.packagePath,
          entryPoint: matched.fn.entryPoint,
          ...(matched.runtimePath ? { runtimePath: matched.runtimePath } : {}),
          exportName: matched.fn.exportName,
          exportSignature: matched.fn,
        };
        this.register(entry);
        registered.push(entry);
      }
    }

    return registered;
  }

  /**
   * Retrieves a registered tool by its MCP tool name.
   */
  get(toolName: string): RegisteredTool | undefined {
    return this.tools.get(toolName);
  }

  /**
   * Checks whether a tool name is registered.
   */
  has(toolName: string): boolean {
    return this.tools.has(toolName);
  }

  /**
   * Unregisters a specific tool by name.
   */
  unregister(toolName: string): boolean {
    return this.tools.delete(toolName);
  }

  /**
   * Unregisters all tools belonging to a package.
   */
  unregisterPackage(packageName: string): number {
    let count = 0;
    for (const [name, entry] of this.tools.entries()) {
      if (entry.packageName === packageName) {
        this.tools.delete(name);
        count++;
      }
    }
    return count;
  }

  /**
   * Returns all currently registered tools.
   */
  getAll(): RegisteredTool[] {
    return Array.from(this.tools.values());
  }

  /**
   * Clears all registered tools.
   */
  clear(): void {
    this.tools.clear();
  }
}

/**
 * Invokes an explicit tool call request against the tool registry.
 * Validates tool existence and argument schema in the host process, then executes
 * the target package function in the selected execution runtime with a strict timeout.
 *
 * Catches all runtime errors and worker crashes and returns a compliant McpToolCallResult
 * without crashing the MCP server.
 *
 * @param request The tool invocation request.
 * @param registry The tool registry containing active tool definitions.
 * @param options Optional execution configuration (e.g., timeoutMs, maxHeapMb, mode, runtime).
 */
export async function executeToolCall(
  request: McpToolCallRequest,
  registry: ToolRegistry,
  options: ExecutionOptions = {}
): Promise<McpToolCallResult> {
  const toolName = request.name;
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
  const maxHeapMb = options.maxHeapMb ?? DEFAULT_MAX_HEAP_MB;

  // 1. Resolve tool name against registry
  const tool = registry.get(toolName);
  if (!tool) {
    return {
      content: [{ type: 'text', text: `Error: Unknown tool "${toolName}". Tool is not registered.` }],
      isError: true,
    };
  }

  // 2. Validate arguments against tool's input schema
  const validation = validateToolArguments(tool.toolDefinition.inputSchema, request.arguments);
  if (!validation.valid) {
    return {
      content: [{ type: 'text', text: `Error: Invalid arguments for tool "${toolName}": ${validation.error}` }],
      isError: true,
    };
  }

  // 3. Resolve executable module within package boundary
  let modulePath: string;
  try {
    modulePath = resolveExecutableModulePath(
      tool.packagePath,
      tool.exportSignature.sourceFile,
      tool.runtimePath
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: `Error resolving module for tool "${toolName}": ${message}` }],
      isError: true,
    };
  }

  // 4. Select execution runtime deterministically
  let runtime: ExecutionRuntime;
  try {
    runtime = options.runtime ?? selectExecutionRuntime(options);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: `Error selecting execution runtime for tool "${toolName}": ${message}` }],
      isError: true,
    };
  }

  // 5. Prepare IPC execution payload and invoke in selected runtime
  const args = request.arguments || {};
  const params = tool.exportSignature.parameters;
  const positionalArgs = params.map((p) => args[p.name]);
  // Trim only trailing `undefined` values so JSON IPC does not convert them to `null`
  // and bypass JavaScript default parameters, while preserving middle placeholders.
  while (positionalArgs.length > 0 && positionalArgs[positionalArgs.length - 1] === undefined) {
    positionalArgs.pop();
  }

  const workerRequest: WorkerExecuteRequest = {
    type: 'execute',
    modulePath,
    exportName: tool.exportName,
    usePositional: true,
    positionalArgs,
  };

  return runtime.execute(toolName, tool.packagePath, workerRequest, { timeoutMs, maxHeapMb });
}
