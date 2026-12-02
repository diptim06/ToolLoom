const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SUPPORTED_MCP_PROTOCOL_VERSION } = require('../out/mcp');

function createStdioJsonRpcClient(child) {
  let stdoutBuffer = '';
  const pending = new Map();
  const unexpectedStdoutLines = [];

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split('\n');
    stdoutBuffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        unexpectedStdoutLines.push(trimmed);
        continue;
      }

      if (parsed && parsed.id !== undefined && parsed.id !== null) {
        const entry = pending.get(parsed.id);
        if (entry) {
          pending.delete(parsed.id);
          clearTimeout(entry.timer);
          entry.resolve(parsed);
          continue;
        }
      }
    }
  });

  function request(method, params, id, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for JSON-RPC response to "${method}" (id=${id}).`));
      }, timeoutMs);

      pending.set(id, { resolve, reject, timer });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      child.stdin.write(payload, 'utf8');
    });
  }

  function notify(method, params) {
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    child.stdin.write(payload, 'utf8');
  }

  function assertStdoutClean() {
    assert.strictEqual(
      unexpectedStdoutLines.length,
      0,
      `Expected clean JSON-RPC stdout, but found non-JSON lines: ${JSON.stringify(unexpectedStdoutLines)}`
    );
    assert.strictEqual(
      stdoutBuffer.trim(),
      '',
      `Expected no trailing partial non-JSON stdout data, got: ${JSON.stringify(stdoutBuffer)}`
    );
  }

  function cleanupPending() {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
    }
    pending.clear();
  }

  return { request, notify, assertStdoutClean, cleanupPending };
}

function waitForExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting ${timeoutMs}ms for stdio-cli child process to exit.`));
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolloom-mcp-stdio-test-'));
  const pkgDir = path.join(tmpDir, 'fixture-pkg');
  const preloadPath = path.join(tmpDir, 'preload-resolver.js');
  const cliPath = path.resolve(__dirname, '../out/mcp/stdio-cli.js');
  const resolverPath = path.resolve(__dirname, '../out/npm/resolver.js');

  let child = null;
  let client = null;

  try {
    // 1. Create temporary fixture package
    fs.mkdirSync(pkgDir, { recursive: true });
    const pkgJson = {
      name: 'stdio-fixture-pkg',
      version: '1.0.0',
      description: 'Fixture package for stdio CLI integration test',
      main: 'index.js',
    };
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(pkgJson, null, 2));
    fs.writeFileSync(
      path.join(pkgDir, 'index.js'),
      `
      /**
       * Multiplies two numbers.
       * @param {number} a First number.
       * @param {number} b Second number.
       */
      exports.multiply = function multiply(a, b) {
        return a * b;
      };
      `
    );

    // Preload stub for resolveAndDownloadPackage so stdio-cli loads the local fixture
    // without making live network calls to registry.npmjs.org.
    fs.writeFileSync(
      preloadPath,
      `
      const resolver = require(${JSON.stringify(resolverPath)});
      resolver.resolveAndDownloadPackage = async () => ({
        name: ${JSON.stringify(pkgJson.name)},
        version: ${JSON.stringify(pkgJson.version)},
        description: ${JSON.stringify(pkgJson.description)},
        tarballUrl: 'https://example.invalid/stdio-fixture-pkg-1.0.0.tgz',
        tempWorkspacePath: ${JSON.stringify(pkgDir)},
        packagePath: ${JSON.stringify(pkgDir)},
        packageJson: ${JSON.stringify(pkgJson)},
      });
      `
    );

    // 2. Launch out/mcp/stdio-cli.js as a real child process
    child = spawn(
      process.execPath,
      ['-r', preloadPath, cliPath, '--package', 'stdio-fixture-pkg'],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );

    let stderrText = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrText += chunk;
    });

    client = createStdioJsonRpcClient(child);

    // 3. Send initialize over real stdin/stdout
    const initResp = await client.request(
      'initialize',
      {
        protocolVersion: SUPPORTED_MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'stdio-test-client', version: '1.0.0' },
      },
      1
    );
    assert.strictEqual(initResp.error, undefined);
    assert.strictEqual(initResp.result.protocolVersion, SUPPORTED_MCP_PROTOCOL_VERSION);
    assert.strictEqual(initResp.result.serverInfo.name, 'toolloom-mcp-server');
    console.log('PASS: stdio initialize');

    // 4. Send notifications/initialized
    client.notify('notifications/initialized', {});
    console.log('PASS: stdio notifications/initialized');

    // 5. Send tools/list and verify fixture tool is discoverable
    const listResp = await client.request('tools/list', {}, 2);
    assert.strictEqual(listResp.error, undefined);
    assert(Array.isArray(listResp.result.tools));
    assert.strictEqual(listResp.result.tools.length, 1);
    assert.strictEqual(listResp.result.tools[0].name, 'stdio-fixture-pkg_multiply');
    assert.deepStrictEqual(listResp.result.tools[0].inputSchema.required, ['a', 'b']);
    console.log('PASS: stdio tools/list');

    // 6. Send tools/call and verify execution result
    const callResp = await client.request(
      'tools/call',
      {
        name: 'stdio-fixture-pkg_multiply',
        arguments: { a: 6, b: 7 },
      },
      3
    );
    assert.strictEqual(callResp.error, undefined);
    assert.strictEqual(callResp.result.isError, false);
    assert.strictEqual(callResp.result.content[0].text, '42');
    console.log('PASS: stdio tools/call');

    // 7. Verify diagnostics went to stderr and did not contaminate stdout
    assert(
      stderrText.includes('[toolloom] MCP stdio server ready'),
      `Expected diagnostic readiness log on stderr, got: ${stderrText}`
    );
    client.assertStdoutClean();
    console.log('PASS: stdout contains only valid JSON-RPC and diagnostics are on stderr');

    // 8. Close stdin to trigger graceful CLI shutdown and verify clean exit
    child.stdin.end();
    const exitInfo = await waitForExit(child, 5000);
    assert.strictEqual(exitInfo.code, 0, `Expected exit code 0, got ${JSON.stringify(exitInfo)}`);
    console.log('PASS: stdio-cli exited cleanly (code 0)');
  } finally {
    if (client) {
      client.cleanupPending();
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
