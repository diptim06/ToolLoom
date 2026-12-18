# Changelog

All notable changes to Toolloom are documented in this file.

## [0.0.1] - Preview

First preview release.

### Added
- **Toolloom: Convert Package to MCP** command: resolves, downloads, verifies, and analyzes an npm package, then pins the resolved `name@version` for the workspace.
- **Toolloom: Copy MCP Client Config** command: copies an `mcpServers` configuration for Claude Desktop, Cursor, and other MCP clients.
- **Toolloom: Remove Configured Package** command: removes one or all configured packages.
- Standalone stdio MCP server (`out/mcp/stdio-cli.js`) serving `initialize`, `tools/list`, and `tools/call`.
- Static API analysis of TypeScript declarations with a JavaScript/JSDoc fallback, covering CommonJS, ES modules, conditional and wildcard `exports`, re-exports, overloads, and optional parameters.
- `--allow-partial` server option, included in the generated config, so one package that fails to load at startup does not stop the others.

### Security
- Package code runs in a separate Node.js process under the Node.js Permission Model: filesystem writes, child processes, worker threads, FFI, and WASI are denied, and reads are limited to the package. Network access is **not** restricted.
- Execution fails with an error, rather than running unrestricted, when the Permission Model is unavailable.
- Tarball integrity (SRI/shasum) verification, download size limits, and Tar Slip / symlink traversal protection during extraction.

### Requirements
- VS Code 1.101 or newer.
- Node.js 20 or newer on the `PATH` used by your MCP client (22.13+ recommended).

### Known limitations
- Only callable top-level functions become tools; classes and constants are not exposed.
- Packages that build their exports inside a wrapper function, such as `lodash`, produce no tools.
