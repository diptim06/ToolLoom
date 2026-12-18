const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  ChildProcessExecutionRuntime,
  HardenedNodeExecutionRuntime,
  selectExecutionRuntime,
  DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS,
} = require('../out/mcp/runtime');

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code !== 'ESRCH';
  }
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolloom-runtime-test-'));
  const runtime = new ChildProcessExecutionRuntime();

  try {
    const modPath = path.join(tmpDir, 'mod.js');
    const pidFile = path.join(tmpDir, 'grandchild.pid');

    fs.writeFileSync(
      modPath,
      `
      const fs = require('fs');
      const { spawn } = require('child_process');

      exports.add = (a, b) => a + b;

      exports.fail = () => {
        throw new Error('intentional failure');
      };

      exports.stallOnExit = () => {
        // Prevent graceful process.exit() so host must trigger forced SIGKILL fallback
        process.exit = () => {};
        setInterval(() => {}, 1000);
        return 'stalled-result';
      };

      exports.hangForever = () => new Promise(() => {});

      exports.spawnGrandchildAndHang = () => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore',
        });
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
        return new Promise(() => {});
      };

      exports.returnSymbol = () => Symbol('tok');
      exports.returnFunction = () => function namedHelper() {};
      exports.returnUndefined = () => undefined;
      exports.returnCircular = () => {
        const obj = { a: 1 };
        obj.self = obj;
        return obj;
      };
      exports.returnObject = () => ({ ok: true, count: 2 });
      exports.returnArray = () => [1, 'two', false];
      `
    );

    // 1. Graceful result shutdown (success)
    const okRes = await runtime.execute(
      'test_add',
      tmpDir,
      {
        type: 'execute',
        modulePath: modPath,
        exportName: 'add',
        positionalArgs: [2, 3],
        usePositional: true,
      },
      { timeoutMs: 5000, maxHeapMb: 128 }
    );
    assert.strictEqual(okRes.isError, false);
    assert.strictEqual(okRes.content[0].text, '5');
    console.log('PASS: graceful success result shutdown');

    // 2. Graceful result shutdown (error result)
    const errRes = await runtime.execute(
      'test_fail',
      tmpDir,
      {
        type: 'execute',
        modulePath: modPath,
        exportName: 'fail',
        positionalArgs: [],
        usePositional: true,
      },
      { timeoutMs: 5000, maxHeapMb: 128 }
    );
    assert.strictEqual(errRes.isError, true);
    assert(errRes.content[0].text.includes('intentional failure'));
    console.log('PASS: graceful error result shutdown');

    // 3. Forced shutdown fallback when worker refuses to exit after sending result
    const t0 = Date.now();
    const stallRes = await runtime.execute(
      'test_stall',
      tmpDir,
      {
        type: 'execute',
        modulePath: modPath,
        exportName: 'stallOnExit',
        positionalArgs: [],
        usePositional: true,
      },
      { timeoutMs: 5000, maxHeapMb: 128 }
    );
    const stallElapsed = Date.now() - t0;
    assert.strictEqual(stallRes.isError, false);
    assert.strictEqual(stallRes.content[0].text, 'stalled-result');
    assert(
      stallElapsed >= DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS - 50 && stallElapsed < 2000,
      `Expected bounded shutdown fallback (~${DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS}ms), got ${stallElapsed}ms`
    );
    console.log(`PASS: forced shutdown fallback (${stallElapsed}ms)`);

    // 4. Execution timeout cleanup
    const timeoutRes = await runtime.execute(
      'test_hang',
      tmpDir,
      {
        type: 'execute',
        modulePath: modPath,
        exportName: 'hangForever',
        positionalArgs: [],
        usePositional: true,
      },
      { timeoutMs: 150, maxHeapMb: 128 }
    );
    assert.strictEqual(timeoutRes.isError, true);
    assert(timeoutRes.content[0].text.includes('timed out'));
    console.log('PASS: execution timeout cleanup');

    // 5. Descendant termination in fault-isolated mode (POSIX)
    if (process.platform !== 'win32') {
      const descRes = await runtime.execute(
        'test_grandchild',
        tmpDir,
        {
          type: 'execute',
          modulePath: modPath,
          exportName: 'spawnGrandchildAndHang',
          positionalArgs: [],
          usePositional: true,
        },
        { timeoutMs: 300, maxHeapMb: 128 }
      );
      assert.strictEqual(descRes.isError, true);
      assert(fs.existsSync(pidFile), 'Expected grandchild PID file to be written');
      const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      assert(Number.isInteger(grandchildPid) && grandchildPid > 0);
      // Give the kernel a brief moment to reap the SIGKILLed process group
      await new Promise((r) => setTimeout(r, 50));
      assert.strictEqual(
        isPidAlive(grandchildPid),
        false,
        `Grandchild PID ${grandchildPid} should have been terminated with the worker process group`
      );
      console.log(`PASS: descendant termination (grandchild PID ${grandchildPid} terminated)`);
    } else {
      console.log('SKIP: descendant process-group termination test (POSIX only)');
    }

    // 6. Result serialization regression tests
    const symRes = await runtime.execute(
      'test_symbol',
      tmpDir,
      { type: 'execute', modulePath: modPath, exportName: 'returnSymbol', positionalArgs: [], usePositional: true },
      { timeoutMs: 5000, maxHeapMb: 128 }
    );
    assert.strictEqual(symRes.isError, false);
    assert.strictEqual(symRes.content[0].text, 'Symbol(tok)');

    const fnRes = await runtime.execute(
      'test_fn',
      tmpDir,
      { type: 'execute', modulePath: modPath, exportName: 'returnFunction', positionalArgs: [], usePositional: true },
      { timeoutMs: 5000, maxHeapMb: 128 }
    );
    assert.strictEqual(fnRes.isError, false);
    assert(fnRes.content[0].text.includes('namedHelper'));

    const undefRes = await runtime.execute(
      'test_undef',
      tmpDir,
      { type: 'execute', modulePath: modPath, exportName: 'returnUndefined', positionalArgs: [], usePositional: true },
      { timeoutMs: 5000, maxHeapMb: 128 }
    );
    assert.strictEqual(undefRes.isError, false);
    assert.strictEqual(undefRes.content[0].text, 'undefined');

    const circRes = await runtime.execute(
      'test_circ',
      tmpDir,
      { type: 'execute', modulePath: modPath, exportName: 'returnCircular', positionalArgs: [], usePositional: true },
      { timeoutMs: 5000, maxHeapMb: 128 }
    );
    assert.strictEqual(circRes.isError, false);
    assert.strictEqual(circRes.content[0].text, '[object Object]');

    const objRes = await runtime.execute(
      'test_obj',
      tmpDir,
      { type: 'execute', modulePath: modPath, exportName: 'returnObject', positionalArgs: [], usePositional: true },
      { timeoutMs: 5000, maxHeapMb: 128 }
    );
    assert.strictEqual(objRes.isError, false);
    assert.deepStrictEqual(JSON.parse(objRes.content[0].text), { ok: true, count: 2 });

    const arrRes = await runtime.execute(
      'test_arr',
      tmpDir,
      { type: 'execute', modulePath: modPath, exportName: 'returnArray', positionalArgs: [], usePositional: true },
      { timeoutMs: 5000, maxHeapMb: 128 }
    );
    assert.strictEqual(arrRes.isError, false);
    assert.deepStrictEqual(JSON.parse(arrRes.content[0].text), [1, 'two', false]);

    console.log('PASS: result serialization (symbol, function, undefined, circular, object, array)');

    // 7. selectExecutionRuntime must not silently fall back to fault-isolated
    const unsupportedCaps = {
      permissionModelSupported: false,
      permissionFlag: null,
      maxOldSpaceSizeSupported: true,
    };
    const supportedCaps = {
      permissionModelSupported: true,
      permissionFlag: '--permission',
      maxOldSpaceSizeSupported: true,
    };

    assert.throws(
      () => selectExecutionRuntime({ mode: 'auto' }, unsupportedCaps),
      /Permission Model.*not supported/i
    );
    assert.throws(
      () => selectExecutionRuntime({ mode: 'permission-restricted' }, unsupportedCaps),
      /Permission Model.*not supported/i
    );
    const explicitFault = selectExecutionRuntime({ mode: 'fault-isolated' }, unsupportedCaps);
    assert.strictEqual(explicitFault.securityStatus, 'fault-isolated');
    const hardenedAuto = selectExecutionRuntime({ mode: 'auto' }, supportedCaps);
    assert(hardenedAuto instanceof HardenedNodeExecutionRuntime);
    assert.strictEqual(hardenedAuto.securityStatus, 'permission-restricted');
    console.log('PASS: selectExecutionRuntime fails closed without Permission Model unless explicitly configured');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
