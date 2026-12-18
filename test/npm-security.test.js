const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const tar = require('tar');

const { downloadTarball, verifyTarballIntegrity } = require('../out/npm/downloader');
const { extractTarball } = require('../out/npm/extractor');
const { installProductionDependencies } = require('../out/npm/dependency-installer');
const { DEFAULT_SAFETY_LIMITS } = require('../out/npm/types');

function buildRawTarBuffer(entries) {
  const blocks = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const nameBytes = Buffer.from(entry.name, 'utf8');
    nameBytes.copy(header, 0, 0, Math.min(nameBytes.length, 100));

    const mode = entry.mode || (entry.type === '2' ? '0000777' : '0000644');
    header.write(`${mode}\0`, 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');

    const data = entry.content ? Buffer.from(entry.content, 'utf8') : Buffer.alloc(0);
    const sizeOctal = data.length.toString(8).padStart(11, '0') + '\0';
    header.write(sizeOctal, 124, 12, 'ascii');

    const mtimeOctal = Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0';
    header.write(mtimeOctal, 136, 12, 'ascii');

    header.fill(0x20, 148, 156); // checksum placeholder spaces
    header.write(entry.type || '0', 156, 1, 'ascii');

    if (entry.linkname) {
      const linkBytes = Buffer.from(entry.linkname, 'utf8');
      linkBytes.copy(header, 157, 0, Math.min(linkBytes.length, 100));
    }

    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');

    let sum = 0;
    for (let i = 0; i < 512; i++) {
      sum += header[i];
    }
    const checksumStr = sum.toString(8).padStart(6, '0') + '\0 ';
    header.write(checksumStr, 148, 8, 'ascii');

    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) {
        blocks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }
  blocks.push(Buffer.alloc(1024, 0)); // EOF two zero blocks
  return Buffer.concat(blocks);
}

async function startTestServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolloom-npm-security-'));

  try {
    // 1. Valid tarball extraction with tar@8.x
    const validSrc = path.join(tmpDir, 'valid-src', 'package');
    fs.mkdirSync(validSrc, { recursive: true });
    fs.writeFileSync(
      path.join(validSrc, 'package.json'),
      JSON.stringify({ name: 'valid-pkg', version: '1.0.0', main: 'index.js' })
    );
    fs.writeFileSync(path.join(validSrc, 'index.js'), 'exports.ok = () => true;\n');
    const validTgz = path.join(tmpDir, 'valid.tgz');
    await tar.c({ gzip: true, file: validTgz, cwd: path.join(tmpDir, 'valid-src') }, ['package']);

    const validDest = path.join(tmpDir, 'valid-dest');
    const extracted = await extractTarball(validTgz, validDest);
    assert.strictEqual(extracted.packageJson.name, 'valid-pkg');
    assert.ok(fs.existsSync(path.join(extracted.packageRoot, 'index.js')));
    console.log('PASS: valid tarball extraction with tar@8.x');

    // 2. Tar Slip path traversal & symlink traversal blocked + destination cleaned up
    const slipTar = buildRawTarBuffer([
      { name: 'package/../evil.txt', content: 'pwned' },
    ]);
    const slipTgz = path.join(tmpDir, 'slip.tgz');
    fs.writeFileSync(slipTgz, zlib.gzipSync(slipTar));
    const slipDest = path.join(tmpDir, 'slip-dest');
    await assert.rejects(() => extractTarball(slipTgz, slipDest));
    assert.strictEqual(fs.existsSync(path.join(tmpDir, 'evil.txt')), false, 'Tar Slip must not write outside dest');
    assert.strictEqual(fs.existsSync(slipDest), false, 'slip-dest should be cleaned up on failure');

    const symlinkTar = buildRawTarBuffer([
      { name: 'package/escape', type: '2', linkname: '../../outside' },
    ]);
    const symlinkTgz = path.join(tmpDir, 'symlink.tgz');
    fs.writeFileSync(symlinkTgz, zlib.gzipSync(symlinkTar));
    const symlinkDest = path.join(tmpDir, 'symlink-dest');
    await assert.rejects(() => extractTarball(symlinkTgz, symlinkDest));
    assert.strictEqual(fs.existsSync(symlinkDest), false, 'symlink-dest should be cleaned up on failure');
    console.log('PASS: Tar Slip and symlink traversal rejected with cleanup');

    // 3. Extraction limits (file count / size) and corrupt archive cleanup
    const limitDest = path.join(tmpDir, 'limit-dest');
    await assert.rejects(
      () =>
        extractTarball(validTgz, limitDest, undefined, {
          ...DEFAULT_SAFETY_LIMITS,
          maxFileCount: 1,
        }),
      /file count limit exceeded/i
    );
    assert.strictEqual(fs.existsSync(limitDest), false);

    const corruptTgz = path.join(tmpDir, 'corrupt.tgz');
    fs.writeFileSync(corruptTgz, 'not a valid gzip archive');
    const corruptDest = path.join(tmpDir, 'corrupt-dest');
    await assert.rejects(() => extractTarball(corruptTgz, corruptDest), /TAR_BAD_ARCHIVE|zlib|incorrect header/i);
    assert.strictEqual(fs.existsSync(corruptDest), false);
    console.log('PASS: extraction limits and corrupt archive cleanup');

    // 4. downloadTarball streamed size limit (no uncaught throw, no timeout mislabel, partial file removed)
    const bigPayload = Buffer.alloc(64 * 1024, 0x61);
    const server = await startTestServer((req, res) => {
      if (req.url === '/stream-big') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.write(bigPayload.subarray(0, 32 * 1024));
        setTimeout(() => {
          res.end(bigPayload.subarray(32 * 1024));
        }, 10);
      } else if (req.url === '/header-big') {
        res.writeHead(200, { 'Content-Length': String(100 * 1024) });
        res.end('tiny');
      } else {
        res.writeHead(404, 'Not Found');
        res.end();
      }
    });

    try {
      const streamDest = path.join(tmpDir, 'stream-big.tgz');
      await assert.rejects(
        () =>
          downloadTarball(`${server.url}/stream-big`, streamDest, undefined, {
            ...DEFAULT_SAFETY_LIMITS,
            maxDownloadBytes: 1024,
          }),
        /download exceeded limit/i
      );
      assert.strictEqual(fs.existsSync(streamDest), false, 'partial streamed file must be deleted');

      const headerDest = path.join(tmpDir, 'header-big.tgz');
      await assert.rejects(
        () =>
          downloadTarball(`${server.url}/header-big`, headerDest, undefined, {
            ...DEFAULT_SAFETY_LIMITS,
            maxDownloadBytes: 1024,
          }),
        /exceeds limit/i
      );
      assert.strictEqual(fs.existsSync(headerDest), false);

      const missingDest = path.join(tmpDir, 'missing.tgz');
      await assert.rejects(
        () => downloadTarball(`${server.url}/missing`, missingDest),
        /HTTP 404/
      );
      assert.strictEqual(fs.existsSync(missingDest), false);
    } finally {
      await server.close();
    }
    console.log('PASS: downloadTarball size limit and HTTP failure cleanup');

    // 5. verifyTarballIntegrity: dist.integrity (sha512), multi-SRI, dist.shasum fallback, and mismatches
    const tgzBytes = fs.readFileSync(validTgz);
    const sha512B64 = crypto.createHash('sha512').update(tgzBytes).digest('base64');
    const sha1Hex = crypto.createHash('sha1').update(tgzBytes).digest('hex');

    await verifyTarballIntegrity(validTgz, { integrity: `sha512-${sha512B64}` });
    await verifyTarballIntegrity(validTgz, { integrity: `sha1-deadbeef sha512-${sha512B64}` });
    await verifyTarballIntegrity(validTgz, { shasum: sha1Hex.toUpperCase() });

    const copyForBadSri = path.join(tmpDir, 'bad-sri.tgz');
    fs.copyFileSync(validTgz, copyForBadSri);
    await assert.rejects(
      () => verifyTarballIntegrity(copyForBadSri, { integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}` }),
      /sha512 mismatch/i
    );
    assert.strictEqual(fs.existsSync(copyForBadSri), false, 'tampered tarball must be deleted on SRI mismatch');

    const copyForBadSha1 = path.join(tmpDir, 'bad-sha1.tgz');
    fs.copyFileSync(validTgz, copyForBadSha1);
    await assert.rejects(
      () => verifyTarballIntegrity(copyForBadSha1, { shasum: '0'.repeat(40) }),
      /shasum mismatch/i
    );
    assert.strictEqual(fs.existsSync(copyForBadSha1), false, 'tampered tarball must be deleted on shasum mismatch');

    // Fail closed when both integrity and shasum are missing or malformed
    const copyMissingMeta = path.join(tmpDir, 'missing-meta.tgz');
    fs.copyFileSync(validTgz, copyMissingMeta);
    await assert.rejects(
      () => verifyTarballIntegrity(copyMissingMeta, {}),
      /missing both dist\.integrity and dist\.shasum/i
    );
    assert.strictEqual(fs.existsSync(copyMissingMeta), false, 'tarball must be deleted when integrity metadata is missing');

    const copyMalformedSri = path.join(tmpDir, 'malformed-sri.tgz');
    fs.copyFileSync(validTgz, copyMalformedSri);
    await assert.rejects(
      () => verifyTarballIntegrity(copyMalformedSri, { integrity: 'not-a-valid-sri' }),
      /Unsupported or invalid tarball integrity/i
    );
    assert.strictEqual(fs.existsSync(copyMalformedSri), false, 'tarball must be deleted when SRI is malformed');
    console.log('PASS: verifyTarballIntegrity SRI and shasum verification & mismatch cleanup');

    // 6. installProductionDependencies omits devDependencies during install and restores original package.json
    const depPkgDir = path.join(tmpDir, 'dep-pkg');
    fs.mkdirSync(depPkgDir, { recursive: true });
    const origPkgRaw = JSON.stringify(
      {
        name: 'dep-pkg',
        version: '1.0.0',
        dependencies: { 'fake-prod': '^1.0.0' },
        devDependencies: { webpack: '^5.0.0', karma: '^6.0.0' },
      },
      null,
      2
    );
    fs.writeFileSync(path.join(depPkgDir, 'package.json'), origPkgRaw);
    const seenDevDepsFile = path.join(tmpDir, 'seen-devdeps.txt');
    const mockNpmPath = path.join(tmpDir, process.platform === 'win32' ? 'mock-npm.cmd' : 'mock-npm.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(
        mockNpmPath,
        `@echo off\r\n"${process.execPath}" -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json','utf8'));fs.writeFileSync(${JSON.stringify(seenDevDepsFile)}, String(Boolean(p.devDependencies)));fs.mkdirSync('node_modules',{recursive:true});"\r\n`
      );
    } else {
      fs.writeFileSync(
        mockNpmPath,
        `#!/bin/sh\n"${process.execPath}" -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync("package.json","utf8"));fs.writeFileSync(${JSON.stringify(seenDevDepsFile)}, String(Boolean(p.devDependencies)));fs.mkdirSync("node_modules",{recursive:true});'\n`,
        { mode: 0o755 }
      );
    }
    const depRes = await installProductionDependencies(depPkgDir, { npmExecutable: mockNpmPath });
    assert.strictEqual(depRes.status, 'installed');
    assert.strictEqual(fs.readFileSync(seenDevDepsFile, 'utf8'), 'false');
    assert.strictEqual(fs.readFileSync(path.join(depPkgDir, 'package.json'), 'utf8'), origPkgRaw);
    console.log('PASS: installProductionDependencies omits devDependencies during install and restores package.json');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
