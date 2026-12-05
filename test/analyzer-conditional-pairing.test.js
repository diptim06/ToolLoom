const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { analyzePackage } = require('../out/analyzer');
const { buildPackageTools, ToolRegistry, executeToolCall } = require('../out/mcp');

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolloom-cond-pair-'));
  try {
    // 1. Axios-style dual package: CJS index.d.cts uses `export =`, ESM index.d.ts has named exports
    const dualDir = path.join(tmpDir, 'dual-pkg');
    fs.mkdirSync(path.join(dualDir, 'dist/node'), { recursive: true });
    const dualPkgJson = {
      name: 'cond-dual-pkg',
      version: '1.0.0',
      type: 'module',
      exports: {
        '.': {
          types: {
            require: './index.d.cts',
            default: './index.d.ts',
          },
          default: {
            require: './dist/node/pkg.cjs',
            default: './index.js',
          },
        },
      },
    };
    fs.writeFileSync(path.join(dualDir, 'package.json'), JSON.stringify(dualPkgJson));
    fs.writeFileSync(
      path.join(dualDir, 'index.d.cts'),
      'declare const pkg: { version: string };\nexport = pkg;\n'
    );
    fs.writeFileSync(
      path.join(dualDir, 'index.d.ts'),
      'export declare function checkTag(input: string): string;\nexport declare class TagError extends Error {}\n'
    );
    fs.writeFileSync(
      path.join(dualDir, 'dist/node/pkg.cjs'),
      'module.exports = { version: "1.0.0-cjs" };\n'
    );
    fs.writeFileSync(
      path.join(dualDir, 'index.js'),
      'export function checkTag(input) { return "esm:" + input; }\nexport class TagError extends Error {}\n'
    );

    const dualPkgInfo = {
      name: dualPkgJson.name,
      version: dualPkgJson.version,
      description: '',
      tarballUrl: '',
      tempWorkspacePath: dualDir,
      packagePath: dualDir,
      packageJson: dualPkgJson,
    };

    const dualAnalysis = await analyzePackage(dualPkgInfo);
    assert.strictEqual(dualAnalysis.entryPoints.length, 1);
    const rootEp = dualAnalysis.entryPoints[0];
    assert.strictEqual(rootEp.subpath, '.');
    assert.strictEqual(rootEp.declarationPath, 'index.d.ts');
    assert.strictEqual(rootEp.runtimePath, 'index.js');
    assert.strictEqual(rootEp.moduleFormat, 'esm');
    assert.deepStrictEqual(rootEp.functions.map((f) => f.exportName), ['checkTag']);
    assert.deepStrictEqual(rootEp.classes.map((c) => c.exportName), ['TagError']);

    const dualTools = buildPackageTools(dualAnalysis);
    assert.strictEqual(dualTools.length, 1);
    assert.strictEqual(dualTools[0].name, 'cond-dual-pkg_checkTag');

    const registry = new ToolRegistry();
    registry.registerPackage(dualPkgInfo, dualAnalysis, dualTools);
    const execRes = await executeToolCall(
      { name: 'cond-dual-pkg_checkTag', arguments: { input: 'ok' } },
      registry
    );
    assert.strictEqual(execRes.isError, false);
    assert.strictEqual(execRes.content[0].text, 'esm:ok');

    // 2. CJS-only fixture
    const cjsDir = path.join(tmpDir, 'cjs-pkg');
    fs.mkdirSync(cjsDir, { recursive: true });
    const cjsPkgJson = {
      name: 'cond-cjs-pkg',
      version: '1.0.0',
      exports: {
        '.': {
          require: {
            types: './index.d.cts',
            default: './index.cjs',
          },
        },
      },
    };
    fs.writeFileSync(path.join(cjsDir, 'package.json'), JSON.stringify(cjsPkgJson));
    fs.writeFileSync(path.join(cjsDir, 'index.d.cts'), 'export declare function cjsAdd(a: number, b: number): number;\n');
    fs.writeFileSync(path.join(cjsDir, 'index.cjs'), 'exports.cjsAdd = (a, b) => a + b;\n');

    const cjsPkgInfo = {
      name: cjsPkgJson.name,
      version: cjsPkgJson.version,
      description: '',
      tarballUrl: '',
      tempWorkspacePath: cjsDir,
      packagePath: cjsDir,
      packageJson: cjsPkgJson,
    };

    const cjsAnalysis = await analyzePackage(cjsPkgInfo);
    assert.strictEqual(cjsAnalysis.entryPoints.length, 1);
    assert.strictEqual(cjsAnalysis.entryPoints[0].declarationPath, 'index.d.cts');
    assert.strictEqual(cjsAnalysis.entryPoints[0].runtimePath, 'index.cjs');
    assert.strictEqual(cjsAnalysis.entryPoints[0].moduleFormat, 'cjs');
    const cjsTools = buildPackageTools(cjsAnalysis);
    registry.registerPackage(cjsPkgInfo, cjsAnalysis, cjsTools);
    const cjsExec = await executeToolCall(
      { name: 'cond-cjs-pkg_cjsAdd', arguments: { a: 7, b: 8 } },
      registry
    );
    assert.strictEqual(cjsExec.isError, false);
    assert.strictEqual(cjsExec.content[0].text, '15');

    console.log('PASS: all conditional declaration/runtime pairing tests');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
