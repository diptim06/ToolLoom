const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parsePackageDeclarations } = require('../out/analyzer/declaration-parser');

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolloom-ns-boundary-'));
  const pkgDir = path.join(tmpDir, 'pkg');
  fs.mkdirSync(pkgDir, { recursive: true });

  try {
    fs.writeFileSync(path.join(tmpDir, 'outside.d.ts'), 'export declare function secret(): void;\n');
    fs.writeFileSync(path.join(pkgDir, 'valid.d.cts'), 'export declare function ok(): void;\n');
    fs.writeFileSync(
      path.join(pkgDir, 'chain.d.cts'),
      [
        'import * as validNs from "./valid.cjs";',
        'export { validNs };',
      ].join('\n')
    );

    // 1. Valid relative namespace import & valid namespace import through re-export chain
    fs.writeFileSync(
      path.join(pkgDir, 'index.d.cts'),
      [
        'import * as localNs from "./valid.cjs";',
        'export { localNs };',
        'export * from "./chain.cjs";',
      ].join('\n')
    );

    const resValid = await parsePackageDeclarations(
      [path.join(pkgDir, 'index.d.cts')],
      pkgDir,
      { entryPoint: '.', fileCache: new Map() }
    );
    assert.strictEqual(resValid.warnings.length, 0);
    const valMap = new Map(resValid.values.map((v) => [v.exportName, v]));
    assert.strictEqual(valMap.get('localNs').confidence, 'confirmed');
    assert.strictEqual(valMap.get('localNs').typeText, 'namespace');
    assert.strictEqual(valMap.get('localNs').sourceFile, 'valid.d.cts');
    assert.strictEqual(valMap.get('validNs').confidence, 'confirmed');
    assert.strictEqual(valMap.get('validNs').typeText, 'namespace');
    assert.strictEqual(valMap.get('validNs').sourceFile, 'valid.d.cts');
    console.log('PASS: valid relative namespace import & re-export chain');

    // 2. Namespace import escaping package boundary
    fs.writeFileSync(
      path.join(pkgDir, 'escape.d.cts'),
      [
        'import * as escNs from "../outside";',
        'export { escNs };',
      ].join('\n')
    );

    const resEscape = await parsePackageDeclarations(
      [path.join(pkgDir, 'escape.d.cts')],
      pkgDir,
      { entryPoint: './escape', fileCache: new Map() }
    );
    assert(
      resEscape.warnings.some((w) => w.code === 'UNRESOLVED_REEXPORT' && w.message.includes('../outside')),
      'Expected UNRESOLVED_REEXPORT warning for escaping namespace import'
    );
    assert.strictEqual(resEscape.values[0].exportName, 'escNs');
    assert.strictEqual(resEscape.values[0].confidence, 'uncertain');
    assert.notStrictEqual(resEscape.values[0].confidence, 'confirmed');
    console.log('PASS: escaping namespace import emitted UNRESOLVED_REEXPORT and remained uncertain');

    // 3. Missing relative namespace target
    fs.writeFileSync(
      path.join(pkgDir, 'missing.d.cts'),
      [
        'import * as missNs from "./does-not-exist.cjs";',
        'export { missNs };',
      ].join('\n')
    );

    const resMissing = await parsePackageDeclarations(
      [path.join(pkgDir, 'missing.d.cts')],
      pkgDir,
      { entryPoint: './missing', fileCache: new Map() }
    );
    assert(
      resMissing.warnings.some(
        (w) => w.code === 'UNRESOLVED_REEXPORT' && w.message.includes('./does-not-exist.cjs')
      ),
      'Expected UNRESOLVED_REEXPORT warning for missing relative namespace target'
    );
    assert.strictEqual(resMissing.values[0].exportName, 'missNs');
    assert.strictEqual(resMissing.values[0].confidence, 'uncertain');
    console.log('PASS: missing relative namespace target emitted UNRESOLVED_REEXPORT and remained uncertain');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
