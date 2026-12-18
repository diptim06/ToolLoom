const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parsePackageDeclarations } = require('../out/analyzer/declaration-parser');
const { parsePackageSources } = require('../out/analyzer/source-parser');
const { analyzePackage } = require('../out/analyzer');
const { buildToolDefinition, ToolRegistry, executeToolCall } = require('../out/mcp');

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolloom-reexport-imports-'));

  try {
    // 1. Declaration parser: import { fn } from './mod'; export { fn }; and import x = require('./x'); export { x };
    const declPkg = path.join(tmpDir, 'decl-pkg');
    fs.mkdirSync(declPkg, { recursive: true });
    fs.writeFileSync(
      path.join(declPkg, 'math.d.ts'),
      'export declare function add(a: number, b: number): number;\n'
    );
    fs.writeFileSync(
      path.join(declPkg, 'parse.d.ts'),
      'declare function parse(text: string): unknown;\nexport = parse;\n'
    );
    const declEntry = path.join(declPkg, 'index.d.ts');
    fs.writeFileSync(
      declEntry,
      [
        "import { add } from './math';",
        "import parse = require('./parse');",
        'export { add, parse };',
      ].join('\n')
    );

    const declResult = await parsePackageDeclarations([declEntry], declPkg, { entryPoint: '.' });
    const declNames = declResult.functions.map((f) => f.exportName).sort();
    assert.deepStrictEqual(declNames, ['add', 'parse']);
    console.log('PASS: declaration parser resolves local ESM and import=require re-exports');

    // 2. Source parser: const fn = require('./fn'); const { helper } = require('./multi'); module.exports = { fn, helper };
    const srcPkg = path.join(tmpDir, 'src-pkg');
    fs.mkdirSync(srcPkg, { recursive: true });
    fs.writeFileSync(
      path.join(srcPkg, 'parse.js'),
      'module.exports = function parse(input) { return { input }; };\n'
    );
    fs.writeFileSync(
      path.join(srcPkg, 'multi.js'),
      'exports.stringify = function stringify(obj) { return JSON.stringify(obj); };\n'
    );
    const srcEntry = path.join(srcPkg, 'index.js');
    fs.writeFileSync(
      srcEntry,
      [
        "const parse = require('./parse');",
        "const { stringify } = require('./multi');",
        'module.exports = { parse: parse, stringify };',
      ].join('\n')
    );

    const srcResult = await parsePackageSources([srcEntry], srcPkg, { entryPoint: '.' });
    const srcNames = srcResult.functions.map((f) => f.exportName).sort();
    assert.deepStrictEqual(srcNames, ['parse', 'stringify']);
    console.log('PASS: source parser resolves local require() + module.exports object re-exports');

    // 3. Overload optionality: parameter required in first overload but optional in another is not required
    const overloadDecl = path.join(declPkg, 'overload.d.ts');
    fs.writeFileSync(
      overloadDecl,
      [
        'export declare function diffText(a: string, b: string, opts: { cb: () => void }): void;',
        'export declare function diffText(a: string, b: string, opts?: { ignoreCase?: boolean }): string[];',
      ].join('\n')
    );
    const ovResult = await parsePackageDeclarations([overloadDecl], declPkg, { entryPoint: '.' });
    const diffFn = ovResult.functions.find((f) => f.exportName === 'diffText');
    assert.ok(diffFn, 'Expected diffText function');
    const diffTool = buildToolDefinition(diffFn, 'ov-pkg');
    assert.deepStrictEqual(diffTool.inputSchema.required, ['a', 'b']);
    console.log('PASS: overload merging treats parameter optional in any overload as non-required');

    // 4. Declaration parser resolves .ts extension re-exports (`export * from './math.ts'`) to .d.ts
    const tsExtEntry = path.join(declPkg, 'ts-ext.d.ts');
    fs.writeFileSync(tsExtEntry, "export * from './math.ts';\n");
    const tsExtRes = await parsePackageDeclarations([tsExtEntry], declPkg, { entryPoint: '.' });
    assert.ok(tsExtRes.functions.some((f) => f.exportName === 'add'));
    console.log('PASS: declaration parser resolves .ts extension re-exports to .d.ts');

    // 5. Babel _interopRequireDefault + object bag + chained module.exports + execution
    const babelPkg = path.join(tmpDir, 'babel-pkg');
    fs.mkdirSync(path.join(babelPkg, 'lib'), { recursive: true });
    fs.writeFileSync(
      path.join(babelPkg, 'package.json'),
      JSON.stringify({ name: 'babel-bag-pkg', version: '1.0.0', main: 'index.js' })
    );
    fs.writeFileSync(
      path.join(babelPkg, 'lib', 'greet.js'),
      'Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = function greet(name) { return "hi " + name; };\n'
    );
    fs.writeFileSync(
      path.join(babelPkg, 'index.js'),
      [
        'function _interopRequireDefault(e) { return e && e.__esModule ? e : { default: e }; }',
        'var _greet = _interopRequireDefault(require("./lib/greet"));',
        'var bag = { greet: _greet.default };',
        'var _default = exports.default = bag;',
        'module.exports = exports.default;',
      ].join('\n')
    );
    const babelAnalysis = await analyzePackage({
      name: 'babel-bag-pkg',
      version: '1.0.0',
      description: 'test',
      tarballUrl: '',
      tempWorkspacePath: tmpDir,
      packagePath: babelPkg,
      packageJson: { name: 'babel-bag-pkg', version: '1.0.0', main: 'index.js' },
    });
    const babelReg = new ToolRegistry();
    babelReg.registerPackage(
      { name: 'babel-bag-pkg', version: '1.0.0', packagePath: babelPkg },
      babelAnalysis
    );
    const babelExec = await executeToolCall(
      { name: 'babel-bag-pkg_greet', arguments: { name: 'ToolLoom' } },
      babelReg
    );
    assert.strictEqual(babelExec.isError, false);
    assert.strictEqual(babelExec.content[0].text, 'hi ToolLoom');
    console.log('PASS: Babel _interopRequireDefault object-bag export analyzed and executed');

    // 6. ESM mutated object default export (`var lib = {}; lib.fn = ...; export default lib;`) + execution
    const mutatedPkg = path.join(tmpDir, 'mutated-esm-pkg');
    fs.mkdirSync(mutatedPkg, { recursive: true });
    fs.writeFileSync(
      path.join(mutatedPkg, 'package.json'),
      JSON.stringify({
        name: 'mutated-esm-pkg',
        version: '1.0.0',
        exports: { '.': { import: './index.mjs', require: './index.js' } },
      })
    );
    fs.writeFileSync(
      path.join(mutatedPkg, 'index.mjs'),
      [
        'var lib = { version: "1.0.0" };',
        'lib.shout = function shout(msg) { return msg.toUpperCase(); };',
        'export default lib;',
      ].join('\n')
    );
    fs.writeFileSync(path.join(mutatedPkg, 'index.js'), '// UMD placeholder');
    const mutatedAnalysis = await analyzePackage({
      name: 'mutated-esm-pkg',
      version: '1.0.0',
      description: 'test',
      tarballUrl: '',
      tempWorkspacePath: tmpDir,
      packagePath: mutatedPkg,
      packageJson: {
        name: 'mutated-esm-pkg',
        version: '1.0.0',
        exports: { '.': { import: './index.mjs', require: './index.js' } },
      },
    });
    const mutatedReg = new ToolRegistry();
    mutatedReg.registerPackage(
      { name: 'mutated-esm-pkg', version: '1.0.0', packagePath: mutatedPkg },
      mutatedAnalysis
    );
    const mutatedExec = await executeToolCall(
      { name: 'mutated-esm-pkg_shout', arguments: { msg: 'hello' } },
      mutatedReg
    );
    assert.strictEqual(mutatedExec.isError, false);
    assert.strictEqual(mutatedExec.content[0].text, 'HELLO');
    console.log('PASS: ESM mutated object default export analyzed and executed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
