const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChildProcessExecutionRuntime } = require('../out/mcp/runtime');
const { ToolRegistry, executeToolCall } = require('../out/mcp/execution');

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolloom-exec-test-'));
  const runtime = new ChildProcessExecutionRuntime();

  try {
    const modPath = path.join(tmpDir, 'index.js');
    fs.writeFileSync(
      modPath,
      `
      exports.zeroArgs = function () {
        return { argc: arguments.length };
      };
      exports.oneArg = function (name) {
        return 'hello ' + name;
      };
      exports.multiArgs = function (a, b, c) {
        return a + b + (c || 0);
      };
      exports.defaultTrailing = function (a = 10, b = 20) {
        return { a, b, argc: arguments.length };
      };
      exports.middleOptional = function (first, middle, last) {
        return { first, middle, last, argc: arguments.length };
      };
      `
    );
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'exec-test-pkg', version: '1.0.0', main: 'index.js' })
    );

    const packageInfo = {
      name: 'exec-test-pkg',
      version: '1.0.0',
      description: 'Test package',
      tarballUrl: 'https://example.invalid/exec-test-pkg.tgz',
      tempWorkspacePath: tmpDir,
      packagePath: tmpDir,
      packageJson: { name: 'exec-test-pkg', version: '1.0.0', main: 'index.js' },
    };

    const analysis = {
      packageName: 'exec-test-pkg',
      version: '1.0.0',
      packageDescription: 'Test package',
      packagePath: tmpDir,
      entryPoints: [
        {
          subpath: '.',
          moduleFormat: 'cjs',
          runtimePath: 'index.js',
          functions: [
            {
              symbolId: '.#zeroArgs',
              name: 'zeroArgs',
              exportName: 'zeroArgs',
              entryPoint: '.',
              sourceFile: 'index.js',
              parameters: [],
              isAsync: false,
              source: 'source-ast',
              confidence: 'inferred',
            },
            {
              symbolId: '.#oneArg',
              name: 'oneArg',
              exportName: 'oneArg',
              entryPoint: '.',
              sourceFile: 'index.js',
              parameters: [
                { name: 'name', optional: false, rest: false, typeText: 'string', confidence: 'inferred' },
              ],
              isAsync: false,
              source: 'source-ast',
              confidence: 'inferred',
            },
            {
              symbolId: '.#multiArgs',
              name: 'multiArgs',
              exportName: 'multiArgs',
              entryPoint: '.',
              sourceFile: 'index.js',
              parameters: [
                { name: 'a', optional: false, rest: false, typeText: 'number', confidence: 'inferred' },
                { name: 'b', optional: false, rest: false, typeText: 'number', confidence: 'inferred' },
                { name: 'c', optional: true, rest: false, typeText: 'number', confidence: 'inferred' },
              ],
              isAsync: false,
              source: 'source-ast',
              confidence: 'inferred',
            },
            {
              symbolId: '.#defaultTrailing',
              name: 'defaultTrailing',
              exportName: 'defaultTrailing',
              entryPoint: '.',
              sourceFile: 'index.js',
              parameters: [
                { name: 'a', optional: true, rest: false, typeText: 'number', confidence: 'inferred' },
                { name: 'b', optional: true, rest: false, typeText: 'number', confidence: 'inferred' },
              ],
              isAsync: false,
              source: 'source-ast',
              confidence: 'inferred',
            },
            {
              symbolId: '.#middleOptional',
              name: 'middleOptional',
              exportName: 'middleOptional',
              entryPoint: '.',
              sourceFile: 'index.js',
              parameters: [
                { name: 'first', optional: false, rest: false, typeText: 'string', confidence: 'inferred' },
                { name: 'middle', optional: true, rest: false, typeText: 'string', confidence: 'inferred' },
                { name: 'last', optional: false, rest: false, typeText: 'string', confidence: 'inferred' },
              ],
              isAsync: false,
              source: 'source-ast',
              confidence: 'inferred',
            },
          ],
          classes: [],
          values: [],
        },
      ],
      warnings: [],
      stats: { filesAnalyzed: 1, confirmedSymbols: 0, inferredSymbols: 3, uncertainSymbols: 0 },
    };

    const registry = new ToolRegistry();
    registry.registerPackage(packageInfo, analysis);

    // 1. Zero-argument function
    const zeroRes = await executeToolCall(
      { name: 'exec-test-pkg_zeroArgs', arguments: {} },
      registry,
      { runtime, timeoutMs: 5000 }
    );
    assert.strictEqual(zeroRes.isError, false);
    assert.deepStrictEqual(JSON.parse(zeroRes.content[0].text), { argc: 0 });
    console.log('PASS: zero-argument function invoked with arguments.length === 0');

    // 2. One-parameter function
    const oneRes = await executeToolCall(
      { name: 'exec-test-pkg_oneArg', arguments: { name: 'Toolloom' } },
      registry,
      { runtime, timeoutMs: 5000 }
    );
    assert.strictEqual(oneRes.isError, false);
    assert.strictEqual(oneRes.content[0].text, 'hello Toolloom');
    console.log('PASS: one-parameter function');

    // 3. Multi-parameter function
    const multiRes = await executeToolCall(
      { name: 'exec-test-pkg_multiArgs', arguments: { a: 10, b: 20, c: 5 } },
      registry,
      { runtime, timeoutMs: 5000 }
    );
    assert.strictEqual(multiRes.isError, false);
    assert.strictEqual(multiRes.content[0].text, '35');
    console.log('PASS: multi-parameter function');

    // 4. Multiple optional trailing parameters with JS defaults
    const defAllRes = await executeToolCall(
      { name: 'exec-test-pkg_defaultTrailing', arguments: {} },
      registry,
      { runtime, timeoutMs: 5000 }
    );
    assert.strictEqual(defAllRes.isError, false);
    assert.deepStrictEqual(JSON.parse(defAllRes.content[0].text), { a: 10, b: 20, argc: 0 });

    const defOneRes = await executeToolCall(
      { name: 'exec-test-pkg_defaultTrailing', arguments: { a: 99 } },
      registry,
      { runtime, timeoutMs: 5000 }
    );
    assert.strictEqual(defOneRes.isError, false);
    assert.deepStrictEqual(JSON.parse(defOneRes.content[0].text), { a: 99, b: 20, argc: 1 });
    console.log('PASS: multiple optional trailing parameters activated JS defaults');

    // 5. Omitted optional middle parameter preserves positional alignment for later arg
    const midRes = await executeToolCall(
      { name: 'exec-test-pkg_middleOptional', arguments: { first: 'one', last: 'three' } },
      registry,
      { runtime, timeoutMs: 5000 }
    );
    assert.strictEqual(midRes.isError, false);
    assert.deepStrictEqual(JSON.parse(midRes.content[0].text), {
      first: 'one',
      middle: null,
      last: 'three',
      argc: 3,
    });
    console.log('PASS: omitted middle parameter preserved positional alignment');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
