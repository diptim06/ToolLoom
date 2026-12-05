const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { analyzePackage } = require('../out/analyzer');

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolloom-wildcard-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'locales'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'typed'), { recursive: true });

    const pkgJson = {
      name: 'wildcard-pkg',
      version: '1.0.0',
      exports: {
        './unsafe/*': './lib/*',
        './unsafe/utils.js': './lib/utils.js',
        './locales/*': './locales/*.js',
        './typed/*': './typed/*',
      },
    };
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify(pkgJson));
    fs.writeFileSync(path.join(tmpDir, 'lib/utils.js'), 'exports.utilFn = () => "u";\n');
    fs.writeFileSync(path.join(tmpDir, 'lib/axios.js'), 'exports.axiosFn = () => "a";\n');
    fs.writeFileSync(path.join(tmpDir, 'locales/en.js'), 'exports.en = () => "en";\n');
    fs.writeFileSync(path.join(tmpDir, 'locales/en.d.ts'), 'export declare function en(): string;\n');
    fs.writeFileSync(path.join(tmpDir, 'typed/foo.js'), 'exports.foo = () => 1;\n');
    fs.writeFileSync(path.join(tmpDir, 'typed/foo.d.ts'), 'export declare function foo(): number;\n');

    const analysis = await analyzePackage({
      name: pkgJson.name,
      version: pkgJson.version,
      description: '',
      tarballUrl: '',
      tempWorkspacePath: tmpDir,
      packagePath: tmpDir,
      packageJson: pkgJson,
    });

    const subpaths = analysis.entryPoints.map((e) => e.subpath);
    const epMap = new Map(analysis.entryPoints.map((e) => [e.subpath, e]));

    // 1. No duplicate ./unsafe/utils alongside ./unsafe/utils.js
    assert(!subpaths.includes('./unsafe/utils'), 'Should not strip .js for ./unsafe/* -> ./lib/*');
    assert.strictEqual(
      subpaths.filter((s) => s === './unsafe/utils.js').length,
      1,
      'Explicit + wildcard ./unsafe/utils.js must produce exactly one entry point'
    );

    // 2. ./unsafe/axios.js preserves extension
    assert(epMap.has('./unsafe/axios.js'), 'Expected ./unsafe/axios.js to preserve .js');
    assert.strictEqual(epMap.get('./unsafe/axios.js').runtimePath, path.join('lib', 'axios.js'));

    // 3. ./locales/* -> ./locales/*.js still produces ./locales/en with paired decl + runtime
    assert(epMap.has('./locales/en'), 'Expected ./locales/en');
    assert.strictEqual(epMap.get('./locales/en').runtimePath, path.join('locales', 'en.js'));
    assert.strictEqual(epMap.get('./locales/en').declarationPath, path.join('locales', 'en.d.ts'));

    // 4. ./typed/* -> ./typed/* pairs foo.js and foo.d.ts under ./typed/foo.js
    assert(epMap.has('./typed/foo.js'), 'Expected ./typed/foo.js');
    assert.strictEqual(epMap.get('./typed/foo.js').runtimePath, path.join('typed', 'foo.js'));
    assert.strictEqual(epMap.get('./typed/foo.js').declarationPath, path.join('typed', 'foo.d.ts'));

    console.log('PASS: all wildcard export subpath naming regression tests');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
