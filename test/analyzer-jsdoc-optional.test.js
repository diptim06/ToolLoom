const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { analyzePackage } = require('../out/analyzer');
const { buildPackageTools, ToolRegistry, executeToolCall } = require('../out/mcp');

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolloom-jsdoc-opt-'));
  try {
    // 1. JS package with JSDoc optional parameters, default parameters, and middle-optional
    const jsPkgDir = path.join(tmpDir, 'js-pkg');
    fs.mkdirSync(jsPkgDir, { recursive: true });
    const jsPkgJson = {
      name: 'jsdoc-opt-pkg',
      version: '1.0.0',
      main: 'index.js',
    };
    fs.writeFileSync(path.join(jsPkgDir, 'package.json'), JSON.stringify(jsPkgJson));
    fs.writeFileSync(
      path.join(jsPkgDir, 'index.js'),
      `
      /**
       * Builds a URL with optional options.
       * @param {string} url The base URL.
       * @param {Object} [params] Optional params.
       * @param {?(object|Function)} options Nullable/optional config.
       * @param {string=} suffix JSDoc optional= param.
       */
      exports.buildUrl = function (url, params, options, suffix) {
        return { url, hasOptions: Boolean(options) };
      };

      /**
       * Greets with a JSDoc default-bracketed name.
       * @param {string} [name=world] The name to greet.
       */
      exports.greet = function (name) {
        return 'hello ' + (name || 'world');
      };

      /**
       * Required, optional middle, required.
       * @param {string} first First arg.
       * @param {string} [middle] Optional middle arg.
       * @param {string} last Last arg.
       */
      exports.middleOpt = function (first, middle, last) {
        return { first, middle, last, argc: arguments.length };
      };

      /**
       * JS default parameter initializer.
       */
      exports.withJsDefault = function (requiredArg, optArg = 'def') {
        return { requiredArg, optArg };
      };
      `
    );

    const jsPkgInfo = {
      name: jsPkgJson.name,
      version: jsPkgJson.version,
      description: '',
      tarballUrl: '',
      tempWorkspacePath: jsPkgDir,
      packagePath: jsPkgDir,
      packageJson: jsPkgJson,
    };

    const jsAnalysis = await analyzePackage(jsPkgInfo);
    const jsTools = buildPackageTools(jsAnalysis);
    const jsToolMap = new Map(jsTools.map((t) => [t.name, t]));

    assert.deepStrictEqual(jsToolMap.get('jsdoc-opt-pkg_buildUrl').inputSchema.required, ['url']);
    assert.strictEqual(jsToolMap.get('jsdoc-opt-pkg_greet').inputSchema.required, undefined);
    assert.deepStrictEqual(jsToolMap.get('jsdoc-opt-pkg_middleOpt').inputSchema.required, ['first', 'last']);
    assert.deepStrictEqual(jsToolMap.get('jsdoc-opt-pkg_withJsDefault').inputSchema.required, ['requiredArg']);

    // Verify middle-optional runtime execution preserves positional alignment
    const registry = new ToolRegistry();
    registry.registerPackage(jsPkgInfo, jsAnalysis, jsTools);
    const midExec = await executeToolCall(
      { name: 'jsdoc-opt-pkg_middleOpt', arguments: { first: 'A', last: 'C' } },
      registry
    );
    assert.strictEqual(midExec.isError, false);
    assert.deepStrictEqual(JSON.parse(midExec.content[0].text), {
      first: 'A',
      middle: null,
      last: 'C',
      argc: 3,
    });

    // 2. Declaration (.d.ts) package with TS `?` and JSDoc `[extra]`
    const tsPkgDir = path.join(tmpDir, 'ts-pkg');
    fs.mkdirSync(tsPkgDir, { recursive: true });
    const tsPkgJson = {
      name: 'ts-opt-pkg',
      version: '1.0.0',
      main: 'index.js',
      types: 'index.d.ts',
    };
    fs.writeFileSync(path.join(tsPkgDir, 'package.json'), JSON.stringify(tsPkgJson));
    fs.writeFileSync(
      path.join(tsPkgDir, 'index.d.ts'),
      `
      /**
       * @param req Required param.
       * @param tsOpt TS optional param.
       * @param [jsDocOpt] JSDoc bracketed optional param.
       */
      export declare function combo(req: string, tsOpt?: number, jsDocOpt?: boolean): void;
      /**
       * @param [bracketOnly] Bracketed in d.ts without ?.
       */
      export declare function dtsBracket(req: string, bracketOnly: string): void;
      `
    );
    fs.writeFileSync(path.join(tsPkgDir, 'index.js'), 'exports.combo = () => {}; exports.dtsBracket = () => {};\n');

    const tsAnalysis = await analyzePackage({
      name: tsPkgJson.name,
      version: tsPkgJson.version,
      description: '',
      tarballUrl: '',
      tempWorkspacePath: tsPkgDir,
      packagePath: tsPkgDir,
      packageJson: tsPkgJson,
    });
    const tsTools = buildPackageTools(tsAnalysis);
    const tsToolMap = new Map(tsTools.map((t) => [t.name, t]));
    assert.deepStrictEqual(tsToolMap.get('ts-opt-pkg_combo').inputSchema.required, ['req']);
    assert.deepStrictEqual(tsToolMap.get('ts-opt-pkg_dtsBracket').inputSchema.required, ['req']);

    console.log('PASS: all JSDoc optional parameter regression tests');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
