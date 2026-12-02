import * as vscode from 'vscode';
import { parsePackageSpec } from './npm/registry';
import { ToolloomOrchestrator } from './orchestrator';
import {
  addConfiguredPackage,
  clearConfiguredPackages,
  generateMcpConfig,
  getConfiguredPackages,
  removeConfiguredPackage,
} from './extension-config';

let activeOrchestrator: ToolloomOrchestrator | null = null;
let isResolving = false;

export const MAX_DISPLAYED_TOOLS = 10;

/**
 * Formats a list of generated MCP tools for display in the Toolloom Output Channel.
 * For packages with many tools, limits output to `maxDisplay` tools and clearly reports
 * the omitted tool count to avoid excessively long logs.
 */
export function formatToolsList(
  tools: Array<{ name: string }>,
  maxDisplay = MAX_DISPLAYED_TOOLS
): string[] {
  const lines: string[] = [`  Generated Tools: ${tools.length}`];
  if (tools.length === 0) {
    return lines;
  }
  const displayCount = Math.min(tools.length, maxDisplay);
  for (let i = 0; i < displayCount; i++) {
    lines.push(`    - ${tools[i].name}`);
  }
  const remaining = tools.length - displayCount;
  if (remaining > 0) {
    lines.push(`    ... and ${remaining} more tool(s)`);
  }
  return lines;
}

async function disposeActiveOrchestrator(): Promise<void> {
  const orch = activeOrchestrator;
  activeOrchestrator = null;
  if (orch) {
    await orch.dispose();
  }
}

export function activate(context: vscode.ExtensionContext) {
  // Create dedicated output channel for Toolloom
  const outputChannel = vscode.window.createOutputChannel('Toolloom');
  context.subscriptions.push(outputChannel);

  // Register verification orchestrator cleanup on extension disposal
  context.subscriptions.push({
    dispose: () => {
      void disposeActiveOrchestrator();
    },
  });

  const disposable = vscode.commands.registerCommand('toolloom.start', async () => {
    // Prevent duplicate concurrent invocations
    if (isResolving) {
      vscode.window.showWarningMessage(
        'Toolloom is already verifying a package. Please wait for it to finish.'
      );
      return;
    }

    const input = await vscode.window.showInputBox({
      title: 'Convert Package to MCP',
      prompt: 'Enter an npm package name or name@version to verify and configure',
      placeHolder: 'e.g. lodash, lodash@4.17.21, @scope/pkg@1.2.3',
      validateInput: (value: string) => {
        const trimmed = value.trim();
        if (!trimmed) {
          return 'Package name cannot be empty.';
        }
        try {
          parsePackageSpec(trimmed);
          return null;
        } catch (err: unknown) {
          return err instanceof Error ? err.message : 'Invalid package specification.';
        }
      },
    });

    // Handle cancellation gracefully
    if (input === undefined) {
      return;
    }

    const packageSpec = input.trim();
    if (!packageSpec) {
      return;
    }

    isResolving = true;
    const abortController = new AbortController();
    const orchestrator = new ToolloomOrchestrator();
    activeOrchestrator = orchestrator;

    try {
      const verified = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Toolloom',
          cancellable: true,
        },
        async (progress, token) => {
          token.onCancellationRequested(() => {
            abortController.abort();
          });

          outputChannel.appendLine(
            `\n[${new Date().toLocaleTimeString()}] Verifying "${packageSpec}"...`
          );

          const record = await orchestrator.loadPackage(packageSpec, {
            signal: abortController.signal,
            onProgress: (step: string) => {
              progress.report({ message: step });
              outputChannel.appendLine(`  -> ${step}`);
            },
          });

          if (abortController.signal.aborted) {
            throw new Error('Package verification was cancelled.');
          }

          // Persist verified name@version in workspaceState
          const configuredPackages = await addConfiguredPackage(
            context.workspaceState,
            record.packageInfo.name,
            record.packageInfo.version
          );

          // Generate MCP client config pointing to standalone stdio-cli.js
          const cliPath = context.asAbsolutePath('out/mcp/stdio-cli.js');
          const mcpConfig = generateMcpConfig(cliPath, configuredPackages);
          const mcpConfigJson = JSON.stringify(mcpConfig, null, 2);

          // Log verification summary and config to Output Channel
          outputChannel.appendLine('--------------------------------------------------');
          outputChannel.appendLine('Toolloom: Package Verified & Configured');
          outputChannel.appendLine(
            `  Package:         ${record.packageInfo.name}@${record.packageInfo.version}`
          );
          const toolLines = formatToolsList(record.tools);
          for (const line of toolLines) {
            outputChannel.appendLine(line);
          }
          outputChannel.appendLine(
            `  Security Status: ${record.securityStatus} (not an OS-level sandbox)`
          );
          if (record.analysis.warnings?.length) {
            for (const warning of record.analysis.warnings) {
              outputChannel.appendLine(`  Warning:         [${warning.code}] ${warning.message}`);
            }
          }
          outputChannel.appendLine('  MCP Client Configuration:');
          outputChannel.appendLine(
            '  (Paste into your MCP client config, e.g. Claude Desktop or Cursor)'
          );
          outputChannel.appendLine(mcpConfigJson);
          outputChannel.appendLine('--------------------------------------------------');

          return { record, mcpConfigJson };
        }
      );

      // Immediately clean up verification workspace & registry; Extension Host retains no live runtime
      if (activeOrchestrator === orchestrator) {
        activeOrchestrator = null;
      }
      await orchestrator.dispose();

      const action = await vscode.window.showInformationMessage(
        `Toolloom: Verified ${verified.record.packageInfo.name}@${verified.record.packageInfo.version} (${verified.record.tools.length} tool(s))`,
        'Copy MCP Config',
        'View Details',
        'Done'
      );

      if (action === 'Copy MCP Config') {
        await vscode.env.clipboard.writeText(verified.mcpConfigJson);
        vscode.window.showInformationMessage(
          'Toolloom: MCP client configuration copied to clipboard. Paste into your MCP client config (e.g. Claude Desktop, Cursor).'
        );
      } else if (action === 'View Details') {
        outputChannel.show(true);
      }
    } catch (err: unknown) {
      if (activeOrchestrator === orchestrator) {
        activeOrchestrator = null;
      }
      await orchestrator.dispose();

      if (abortController.signal.aborted) {
        outputChannel.appendLine('  [!] Operation was cancelled by user.');
        vscode.window.showInformationMessage('Toolloom: Package verification cancelled.');
      } else {
        const errorMessage = err instanceof Error ? err.message : String(err);
        outputChannel.appendLine(`  [ERROR] ${errorMessage}`);
        const action = await vscode.window.showErrorMessage(
          `Toolloom: ${errorMessage}`,
          'Show Details'
        );
        if (action === 'Show Details') {
          outputChannel.show(true);
        }
      }
    } finally {
      if (activeOrchestrator === orchestrator) {
        activeOrchestrator = null;
        await orchestrator.dispose();
      }
      isResolving = false;
    }
  });

  const copyConfigDisposable = vscode.commands.registerCommand('toolloom.copyConfig', async () => {
    const packages = getConfiguredPackages(context.workspaceState);
    if (packages.length === 0) {
      outputChannel.appendLine(
        `[${new Date().toLocaleTimeString()}] No packages configured. Run "Toolloom: Convert Package to MCP" first.`
      );
      vscode.window.showInformationMessage(
        'Toolloom: No packages are configured yet. Run "Toolloom: Convert Package to MCP" to add one.'
      );
      return;
    }

    const cliPath = context.asAbsolutePath('out/mcp/stdio-cli.js');
    const mcpConfig = generateMcpConfig(cliPath, packages);
    const mcpConfigJson = JSON.stringify(mcpConfig, null, 2);

    await vscode.env.clipboard.writeText(mcpConfigJson);

    outputChannel.appendLine('--------------------------------------------------');
    outputChannel.appendLine(
      `Toolloom: Copied MCP Client Configuration (${packages.length} package(s))`
    );
    outputChannel.appendLine(
      'Paste into your MCP client configuration (e.g. Claude Desktop or Cursor):'
    );
    outputChannel.appendLine(mcpConfigJson);
    outputChannel.appendLine('--------------------------------------------------');

    vscode.window.showInformationMessage(
      `Toolloom: MCP client configuration copied (${packages.length} package(s)). Paste into your MCP client config (e.g. Claude Desktop, Cursor).`
    );
  });

  const removePackageDisposable = vscode.commands.registerCommand(
    'toolloom.removePackage',
    async () => {
      const packages = getConfiguredPackages(context.workspaceState);
      if (packages.length === 0) {
        vscode.window.showInformationMessage('Toolloom: No configured packages to remove.');
        return;
      }

      type RemovePickItem = vscode.QuickPickItem & {
        actionKind: 'single' | 'all';
        pkg?: string;
      };

      const items: RemovePickItem[] = packages.map((pkg) => ({
        label: pkg,
        description: 'Remove this package from MCP config',
        actionKind: 'single',
        pkg,
      }));

      items.push({
        label: 'Remove All Configured Packages',
        description: `Clear all ${packages.length} configured package(s)`,
        actionKind: 'all',
      });

      const selection = await vscode.window.showQuickPick(items, {
        title: 'Remove Configured Package',
        placeHolder:
          packages.length === 1
            ? `Select "${packages[0]}" to remove it`
            : 'Select a package to remove, or remove all',
      });

      if (!selection) {
        return;
      }

      if (selection.actionKind === 'all') {
        await clearConfiguredPackages(context.workspaceState);
        outputChannel.appendLine(
          `[${new Date().toLocaleTimeString()}] Removed all configured packages (${packages.length}).`
        );
        vscode.window.showInformationMessage(
          `Toolloom: Removed all ${packages.length} configured package(s).`
        );
        return;
      }

      if (selection.pkg) {
        const remaining = await removeConfiguredPackage(context.workspaceState, selection.pkg);
        outputChannel.appendLine(
          `[${new Date().toLocaleTimeString()}] Removed "${selection.pkg}". Remaining: ${remaining.length}.`
        );
        vscode.window.showInformationMessage(
          `Toolloom: Removed ${selection.pkg} (${remaining.length} remaining).`
        );
      }
    }
  );

  context.subscriptions.push(disposable, copyConfigDisposable, removePackageDisposable);
}

export function deactivate() {
  void disposeActiveOrchestrator();
}
