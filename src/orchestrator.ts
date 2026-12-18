import { WorkspaceManager } from './npm/workspace';
import { parsePackageSpec } from './npm/registry';
import { resolveAndDownloadPackage, ResolveOptions } from './npm/resolver';
import { ResolvedPackageInfo } from './npm/types';
import {
  DependencyInstallOptions,
  DependencyInstallResult,
  installProductionDependencies,
} from './npm/dependency-installer';
import { analyzePackage, PackageApiAnalysis } from './analyzer';
import {
  buildPackageTools,
  ExecutionRuntimeMode,
  ExecutionSecurityStatus,
  McpToolDefinition,
  RegisteredTool,
  selectExecutionRuntime,
  ToolRegistry,
} from './mcp';

export type PackageResolverFn = (
  workspaceManager: WorkspaceManager,
  options: ResolveOptions
) => Promise<ResolvedPackageInfo>;

export type PackageAnalyzerFn = (
  packageInfo: ResolvedPackageInfo
) => Promise<PackageApiAnalysis>;

export type DependencyInstallerFn = (
  packagePath: string,
  options?: DependencyInstallOptions
) => Promise<DependencyInstallResult>;

export interface ToolloomOrchestratorOptions {
  workspaceManager?: WorkspaceManager;
  toolRegistry?: ToolRegistry;
  resolvePackage?: PackageResolverFn;
  analyzePackage?: PackageAnalyzerFn;
  installDependencies?: DependencyInstallerFn;
  /** Default timeout in ms for production dependency installation. */
  installTimeoutMs?: number;
}

export interface LoadPackageOptions {
  /** Explicit version or dist-tag (optional if provided as name@version). */
  version?: string;
  /** Cancellation signal for network/extraction operations. */
  signal?: AbortSignal;
  /** Progress callback for resolution/analysis stages. */
  onProgress?: (step: string) => void;
  /** Replace an already-loaded version of the same package instead of returning the cached entry. */
  forceReload?: boolean;
  /** Execution runtime mode used for security status reporting. Defaults to 'auto'. */
  runtimeMode?: ExecutionRuntimeMode;
  /** Optional override for dependency installation timeout in milliseconds. */
  installTimeoutMs?: number;
}

export interface LoadedPackageRecord {
  packageInfo: ResolvedPackageInfo;
  analysis: PackageApiAnalysis;
  tools: McpToolDefinition[];
  registeredTools: RegisteredTool[];
  securityStatus: ExecutionSecurityStatus;
  dependencyInstall?: DependencyInstallResult;
}

/**
 * VS Code-independent coordinator that connects npm resolution/extraction,
 * dependency installation, static API analysis, MCP tool generation, and tool registration.
 *
 * Does NOT start an MCP server automatically.
 */
export class ToolloomOrchestrator {
  private readonly workspaceManager: WorkspaceManager;
  private readonly toolRegistry: ToolRegistry;
  private readonly resolvePackageFn: PackageResolverFn;
  private readonly analyzePackageFn: PackageAnalyzerFn;
  private readonly installDependenciesFn: DependencyInstallerFn;
  private readonly defaultInstallTimeoutMs?: number;
  private readonly loadedPackages = new Map<string, LoadedPackageRecord>();

  constructor(options: ToolloomOrchestratorOptions = {}) {
    this.workspaceManager = options.workspaceManager ?? new WorkspaceManager();
    this.toolRegistry = options.toolRegistry ?? new ToolRegistry();
    this.resolvePackageFn = options.resolvePackage ?? resolveAndDownloadPackage;
    this.analyzePackageFn = options.analyzePackage ?? analyzePackage;
    this.installDependenciesFn = options.installDependencies ?? installProductionDependencies;
    this.defaultInstallTimeoutMs = options.installTimeoutMs;
  }

  getWorkspaceManager(): WorkspaceManager {
    return this.workspaceManager;
  }

  getToolRegistry(): ToolRegistry {
    return this.toolRegistry;
  }

  getLoadedPackage(packageName: string): LoadedPackageRecord | undefined {
    const normalized = this.normalizeLookupName(packageName);
    return this.loadedPackages.get(normalized);
  }

  listLoadedPackages(): LoadedPackageRecord[] {
    return Array.from(this.loadedPackages.values());
  }

  /**
   * Resolves, extracts, analyzes, builds MCP tool definitions, and registers
   * eligible tools for a single npm package.
   */
  async loadPackage(
    packageInput: string,
    options: LoadPackageOptions = {}
  ): Promise<LoadedPackageRecord> {
    const parsedSpec = parsePackageSpec(packageInput);
    const trimmedExplicit = options.version?.trim() || undefined;

    if (parsedSpec.version && trimmedExplicit && parsedSpec.version !== trimmedExplicit) {
      throw new Error(
        `Conflicting versions specified for "${parsedSpec.name}": "${parsedSpec.version}" and "${trimmedExplicit}".`
      );
    }

    const targetVersion = trimmedExplicit ?? parsedSpec.version;
    const existing = this.loadedPackages.get(parsedSpec.name);

    // Deterministic idempotency for repeated loads of the same package/version
    if (existing && !options.forceReload) {
      if (!targetVersion || existing.packageInfo.version === targetVersion) {
        return existing;
      }
    }

    // 1. Resolve, download, and extract package
    const packageInfo = await this.resolvePackageFn(this.workspaceManager, {
      packageName: parsedSpec.name,
      version: targetVersion,
      signal: options.signal,
      onProgress: options.onProgress,
    });

    let registeredAny = false;

    try {
      // Handle case where resolved version matches an already-loaded package
      const currentExisting = this.loadedPackages.get(packageInfo.name);
      if (currentExisting) {
        if (!options.forceReload && currentExisting.packageInfo.version === packageInfo.version) {
          await this.workspaceManager.cleanupWorkspace(packageInfo.tempWorkspacePath);
          return currentExisting;
        }
        await this.unloadPackage(packageInfo.name);
      }

      // 2. Install production runtime dependencies in extracted workspace
      options.onProgress?.(`Checking runtime dependencies for "${packageInfo.name}@${packageInfo.version}"...`);
      const dependencyInstall = await this.installDependenciesFn(packageInfo.packagePath, {
        signal: options.signal,
        timeoutMs: options.installTimeoutMs ?? this.defaultInstallTimeoutMs,
      });

      if (dependencyInstall.status === 'failed') {
        const detail = dependencyInstall.error || 'Unknown dependency installation error.';
        throw new Error(
          `Failed to install production dependencies for "${packageInfo.name}@${packageInfo.version}": ${detail}`
        );
      }

      if (dependencyInstall.status === 'installed') {
        options.onProgress?.(
          `Installed ${dependencyInstall.dependencyCount} runtime dependenc${
            dependencyInstall.dependencyCount === 1 ? 'y' : 'ies'
          } for "${packageInfo.name}@${packageInfo.version}".`
        );
      }

      // 3. Analyze extracted package
      options.onProgress?.(`Analyzing API exports for "${packageInfo.name}@${packageInfo.version}"...`);
      const analysis = await this.analyzePackageFn(packageInfo);

      // 4. Build MCP tool definitions
      options.onProgress?.('Generating MCP tool definitions...');
      const tools = buildPackageTools(analysis);

      if (tools.length === 0) {
        const warningSummary = analysis.warnings?.length
          ? ` Warnings: ${analysis.warnings.map((w) => `[${w.code}] ${w.message}`).join(' ')}`
          : '';
        throw new Error(
          `No eligible MCP function tools were discovered for "${packageInfo.name}@${packageInfo.version}".${warningSummary}`
        );
      }

      // 5. Register tools in ToolRegistry
      options.onProgress?.(`Registering ${tools.length} MCP tool(s)...`);
      const registeredTools = this.toolRegistry.registerPackage(packageInfo, analysis, tools);
      registeredAny = registeredTools.length > 0;

      if (registeredTools.length === 0) {
        throw new Error(
          `Failed to register any MCP tools for "${packageInfo.name}@${packageInfo.version}".`
        );
      }

      const securityStatus = selectExecutionRuntime({
        mode: options.runtimeMode ?? 'auto',
      }).securityStatus;

      const record: LoadedPackageRecord = {
        packageInfo,
        analysis,
        tools,
        registeredTools,
        securityStatus,
        dependencyInstall,
      };

      this.loadedPackages.set(packageInfo.name, record);
      return record;
    } catch (err) {
      if (registeredAny) {
        this.toolRegistry.unregisterPackage(packageInfo.name);
      }
      await this.workspaceManager.cleanupWorkspace(packageInfo.tempWorkspacePath);
      throw err;
    }
  }

  /**
   * Unregisters all tools for a loaded package and deletes its temporary workspace.
   */
  async unloadPackage(packageName: string): Promise<boolean> {
    const normalized = this.normalizeLookupName(packageName);
    const existing = this.loadedPackages.get(normalized);
    if (!existing) {
      return false;
    }

    this.loadedPackages.delete(normalized);
    this.toolRegistry.unregisterPackage(existing.packageInfo.name);
    await this.workspaceManager.cleanupWorkspace(existing.packageInfo.tempWorkspacePath);
    return true;
  }

  /**
   * Unregisters all tools and cleans up all managed temporary workspaces.
   */
  async dispose(): Promise<void> {
    this.loadedPackages.clear();
    this.toolRegistry.clear();
    await this.workspaceManager.cleanupAll();
  }

  private normalizeLookupName(packageName: string): string {
    try {
      return parsePackageSpec(packageName).name;
    } catch {
      return packageName.trim().toLowerCase();
    }
  }
}
