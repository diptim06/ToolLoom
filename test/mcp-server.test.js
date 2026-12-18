const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { analyzePackage } = require('../out/analyzer');
const {
  McpServer,
  InMemoryMcpTransport,
  SUPPORTED_MCP_PROTOCOL_VERSION,
  ToolRegistry,
  buildPackageTools,
} = require('../out/mcp');

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolloom-mcp-server-test-'));
  const registry = new ToolRegistry();
  const server = new McpServer({ registry });
  const transport = new InMemoryMcpTransport();

  try {
    // 1. Create temporary fixture package
    const pkgJson = {
      name: 'mcp-fixture-pkg',
      version: '1.0.0',
      description: 'Minimal fixture package for MCP server integration test',
      main: 'index.js',
    };
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify(pkgJson, null, 2));
    fs.writeFileSync(
      path.join(tmpDir, 'index.js'),
      `
      /**
       * Greets a user by name.
       * @param {string} name The name to greet.
       */
      exports.greet = function greet(name) {
        return 'Hello, ' + name;
      };
      `
    );

    const packageInfo = {
      name: pkgJson.name,
      version: pkgJson.version,
      description: pkgJson.description,
      tarballUrl: 'https://example.invalid/mcp-fixture-pkg-1.0.0.tgz',
      tempWorkspacePath: tmpDir,
      packagePath: tmpDir,
      packageJson: pkgJson,
    };

    // 2. Analyze, build tools, and register in ToolRegistry
    const analysis = await analyzePackage(packageInfo);
    const tools = buildPackageTools(analysis);
    const registered = registry.registerPackage(packageInfo, analysis, tools);
    assert.strictEqual(registered.length, 1, 'Expected 1 registered tool');

    // 3. Connect in-memory transport
    await server.start(transport);
    assert.strictEqual(server.isRunning(), true);

    // 4. Send initialize
    const initResp = await transport.clientRequest(
      'initialize',
      {
        protocolVersion: SUPPORTED_MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'integration-test-client', version: '1.0.0' },
      },
      1
    );
    assert.strictEqual(initResp.error, undefined);
    assert.strictEqual(initResp.result.protocolVersion, SUPPORTED_MCP_PROTOCOL_VERSION);
    assert.strictEqual(initResp.result.serverInfo.name, 'toolloom-mcp-server');
    assert.strictEqual(initResp.result.serverInfo.version, '0.0.1');
    console.log('PASS: initialize handshake');

    // 5. Send notifications/initialized
    await transport.clientNotify('notifications/initialized');
    console.log('PASS: notifications/initialized');

    // 6. Send tools/list
    const listResp = await transport.clientRequest('tools/list', {}, 2);
    assert.strictEqual(listResp.error, undefined);
    assert(Array.isArray(listResp.result.tools));
    assert.strictEqual(listResp.result.tools.length, 1);
    const greetTool = listResp.result.tools[0];
    assert.strictEqual(greetTool.name, 'mcp-fixture-pkg_greet');
    assert.strictEqual(greetTool.inputSchema.type, 'object');
    assert(greetTool.inputSchema.properties.name, 'Expected "name" input property');
    assert.deepStrictEqual(greetTool.inputSchema.required, ['name']);
    console.log('PASS: tools/list returned expected tool and inputSchema');

    // 7. Send tools/call with valid arguments
    const callResp = await transport.clientRequest(
      'tools/call',
      {
        name: 'mcp-fixture-pkg_greet',
        arguments: { name: 'Toolloom' },
      },
      3
    );
    assert.strictEqual(callResp.error, undefined);
    assert.strictEqual(callResp.result.isError, false);
    assert.strictEqual(callResp.result.content[0].text, 'Hello, Toolloom');
    console.log('PASS: tools/call invoked fixture function and returned result');

    // 8. Send tools/call with unknown tool name
    const unknownResp = await transport.clientRequest(
      'tools/call',
      {
        name: 'mcp-fixture-pkg_nonexistent',
        arguments: {},
      },
      4
    );
    assert.strictEqual(unknownResp.error, undefined);
    assert.strictEqual(unknownResp.result.isError, true);
    assert(
      unknownResp.result.content[0].text.includes('Unknown tool'),
      'Expected Unknown tool error message'
    );
    console.log('PASS: tools/call with unknown tool returned MCP error result');

    // 9. Reject non-object params.arguments with JSON-RPC -32602 Invalid params
    for (const [idx, badArgs] of ['not-an-object', [1, 2], 42, null].entries()) {
      const badResp = await transport.clientRequest(
        'tools/call',
        {
          name: 'mcp-fixture-pkg_greet',
          arguments: badArgs,
        },
        10 + idx
      );
      assert.strictEqual(badResp.result, undefined);
      assert.ok(badResp.error, `Expected JSON-RPC error for arguments=${JSON.stringify(badArgs)}`);
      assert.strictEqual(badResp.error.code, -32602);
    }
    console.log('PASS: tools/call rejects non-object arguments with -32602 Invalid params');
  } finally {
    await server.stop();
    registry.clear();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
