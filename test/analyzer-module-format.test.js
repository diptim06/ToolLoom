const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  discoverSourceEntryPoints,
  inferFormatFromCondition,
} = require('../out/analyzer/source-discovery');
const { analyzePackage } = require('../out/analyzer');

async function runTests() {
  // 1. Explicit .cjs overrides "type": "module"
  assert.strictEqual(
    inferFormatFromCondition(undefined, { type: 'module' }, 'dist/node/axios.cjs'),
    'cjs'
  );

  // 2. Explicit .mjs overrides "type": "commonjs"
  assert.strictEqual(
    inferFormatFromCondition(undefined, { type: 'commonjs' }, 'esm.mjs'),
    'esm'
  );

  // 3. Nested { default: { require: "./a.cjs", default: "./a.js" } }
  const nestedDefault = { default: { require: './a.cjs', default: './a.js' } };
  assert.strictEqual(inferFormatFromCondition(nestedDefault, { type: 'module' }, './a.cjs'), 'cjs');
  assert.strictEqual(inferFormatFromCondition(nestedDefault, { type: 'module' }, './a.js'), 'esm');
  assert.strictEqual(inferFormatFromCondition(nestedDefault, { type: 'commonjs' }, './a.js'), 'cjs');

  // 4. Nested { node: { import: "./a.mjs", require: "./a.cjs" } } -> dual
  const nestedDual = { node: { import: './a.mjs', require: './a.cjs' } };
  assert.strictEqual(inferFormatFromCondition(nestedDual, { type: 'commonjs' }, './a.cjs'), 'dual');

  // 5. Ordinary .js under "type": "module" -> esm; under "type": "commonjs" -> cjs
  assert.strictEqual(inferFormatFromCondition(undefined, { type: 'module' }, 'index.js'), 'esm');
  assert.strictEqual(inferFormatFromCondition(undefined, { type: 'commonjs' }, 'index.js'), 'cjs');
  assert.strictEqual(inferFormatFromCondition(undefined, {}, 'index.js'), 'cjs');

  // 6. End-to-end discovery + analyzePackage on axios-like nested exports under "type": "module"
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolloom-modfmt-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'dist/node'), { recursive: true });
    const pkgJson = {
      name: 'modfmt-pkg',
      version: '1.0.0',
      type: 'module',
      exports: {
        '.': {
          default: {
            require: './dist/node/pkg.cjs',
            default: './index.js',
          },
        },
        './esm-only': {
          default: './index.js',
        },
        './dual-node': {
          node: {
            import: './esm.mjs',
            require: './dist/node/pkg.cjs',
          },
        },
      },
    };
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify(pkgJson));
    fs.writeFileSync(path.join(tmpDir, 'dist/node/pkg.cjs'), 'exports.hello = () => "cjs";\n');
    fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export const hello = () => "esm";\n');
    fs.writeFileSync(path.join(tmpDir, 'esm.mjs'), 'export const hello = () => "mjs";\n');

    const discovered = await discoverSourceEntryPoints(tmpDir, pkgJson);
    const bySubpath = new Map(discovered.map((d) => [d.subpath, d]));
    assert.strictEqual(bySubpath.get('.').moduleFormat, 'cjs');
    assert.strictEqual(bySubpath.get('./esm-only').moduleFormat, 'esm');
    assert.strictEqual(bySubpath.get('./dual-node').moduleFormat, 'dual');

    const analysis = await analyzePackage({
      name: 'modfmt-pkg',
      version: '1.0.0',
      description: '',
      tarballUrl: '',
      tempWorkspacePath: tmpDir,
      packagePath: tmpDir,
      packageJson: pkgJson,
    });
    const epMap = new Map(analysis.entryPoints.map((e) => [e.subpath, e]));
    assert.strictEqual(epMap.get('.').moduleFormat, 'cjs');
    assert.strictEqual(epMap.get('./esm-only').moduleFormat, 'esm');
    assert.strictEqual(epMap.get('./dual-node').moduleFormat, 'dual');
    console.log('PASS: all module-format detection regression tests');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
