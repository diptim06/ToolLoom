const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const { runStdioCli } = require('../out/mcp/stdio-cli');
const { generateMcpConfig } = require('../out/extension-config');

/**
 * Runs the stdio CLI in-process with a stub resolver. Resolves once the CLI calls exit()
 * or reports that the server is ready (then closes stdin to shut it down).
 */
function runCli(argv, resolvePackage) {
  return new Promise((resolve) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let stderrText = '';
    let ready = false;
    let settled = false;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      resolve({ code, ready, stderr: stderrText });
    };

    stderr.on('data', (chunk) => {
      stderrText += chunk.toString();
      if (!ready && stderrText.includes('MCP stdio server ready')) {
        ready = true;
        stdin.end();
        stdin.destroy();
      }
    });

    runStdioCli(argv, {
      stdin,
      stdout,
      stderr,
      exit: finish,
      orchestratorOptions: { resolvePackage },
    }).catch((err) => {
      stderrText += `UNCAUGHT: ${err && err.stack}`;
      finish(-1);
    });
  });
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolloom-allow-partial-test-'));
  const pkgDir = path.join(tmpDir, 'good-pkg');

  try {
    fs.mkdirSync(pkgDir, { recursive: true });
    const pkgJson = { name: 'good-pkg', version: '1.0.0', main: 'index.js' };
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(pkgJson));
    fs.writeFileSync(
      path.join(pkgDir, 'index.js'),
      '/** @param {number} a */\nexports.double = function double(a) { return a * 2; };\n'
    );

    const resolvePackage = async (_workspaceManager, options) => {
      if (options.packageName !== 'good-pkg') {
        throw new Error(`simulated registry failure for ${options.packageName}`);
      }
      return {
        name: pkgJson.name,
        version: pkgJson.version,
        description: '',
        tarballUrl: 'https://example.invalid/good-pkg-1.0.0.tgz',
        tempWorkspacePath: pkgDir,
        packagePath: pkgDir,
        packageJson: pkgJson,
      };
    };

    // 1. Generated client config always includes --allow-partial before the packages
    const config = generateMcpConfig('/ext/out/mcp/stdio-cli.js', ['a@1.0.0', 'b@2.0.0']);
    assert.deepStrictEqual(config.mcpServers.toolloom.args, [
      '/ext/out/mcp/stdio-cli.js',
      '--allow-partial',
      '--package',
      'a@1.0.0',
      '--package',
      'b@2.0.0',
    ]);
    console.log('PASS: generated MCP config includes --allow-partial');

    // 2. Without --allow-partial, one failing package aborts startup
    const strict = await runCli(['--package', 'good-pkg', '--package', 'bad-pkg'], resolvePackage);
    assert.strictEqual(strict.code, 1, strict.stderr);
    assert.strictEqual(strict.ready, false, 'server must not start');
    assert.match(strict.stderr, /Failed to load package "bad-pkg"/);
    console.log('PASS: without --allow-partial a failing package aborts startup');

    // 3. With --allow-partial, the server starts with the packages that loaded
    const partial = await runCli(
      ['--allow-partial', '--package', 'bad-pkg', '--package', 'good-pkg'],
      resolvePackage
    );
    assert.strictEqual(partial.ready, true, partial.stderr);
    assert.strictEqual(partial.code, 0, partial.stderr);
    assert.match(partial.stderr, /Continuing without 1 package\(s\) because --allow-partial is set: bad-pkg/);
    assert.match(partial.stderr, /MCP stdio server ready \(1 tool\(s\) registered\)/);
    console.log('PASS: with --allow-partial the server starts with the remaining packages');

    // 4. With --allow-partial, the server still refuses to start if nothing loads
    const none = await runCli(
      ['--allow-partial', '--package', 'bad-pkg', '--package', 'worse-pkg'],
      resolvePackage
    );
    assert.strictEqual(none.code, 1, none.stderr);
    assert.strictEqual(none.ready, false, 'server must not start with zero packages');
    assert.match(none.stderr, /No packages could be loaded/);
    console.log('PASS: with --allow-partial and no loadable packages the server exits 1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().then(
  () => process.exit(0),
  (err) => {
    console.error('FAIL:', err);
    process.exit(1);
  }
);
