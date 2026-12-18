const assert = require('assert');
const { ToolloomOrchestrator } = require('../../out/orchestrator');
const {
  McpServer,
  InMemoryMcpTransport,
  SUPPORTED_MCP_PROTOCOL_VERSION,
} = require('../../out/mcp');

/**
 * 25-package real-world compatibility test matrix.
 * Each entry defines a package spec, candidate tool names (in priority order),
 * arguments to invoke, and a validator for the returned MCP tool result text.
 */
const PACKAGE_MATRIX = [
  {
    pkg: 'is-number',
    category: 'CJS / JS-only (no .d.ts)',
    pickTool: (tools) => tools.find((t) => t.name === 'is-number_default'),
    argsFor: (tool) => ({ [Object.keys(tool.inputSchema.properties)[0]]: 42 }),
    verify: (text) => assert.strictEqual(text, 'true'),
  },
  {
    pkg: 'ms',
    category: 'CJS / .d.ts single export',
    pickTool: (tools) => tools.find((t) => t.name === 'ms_default'),
    argsFor: (tool) => ({ [Object.keys(tool.inputSchema.properties)[0]]: '2 days' }),
    verify: (text) => assert.strictEqual(text, '172800000'),
  },
  {
    pkg: 'qs',
    category: 'CJS / multi-export + deps (side-channel)',
    pickTool: (tools) => tools.find((t) => t.name === 'qs_parse'),
    argsFor: () => ({ str: 'a=1&b=2', opts: {} }),
    verify: (text) => assert.deepStrictEqual(JSON.parse(text), { a: '1', b: '2' }),
  },
  {
    pkg: 'semver',
    category: 'CJS / multi-export JS source',
    pickTool: (tools) => tools.find((t) => t.name === 'semver_valid'),
    argsFor: (tool) => {
      const first = Object.keys(tool.inputSchema.properties)[0];
      const second = Object.keys(tool.inputSchema.properties)[1];
      return second ? { [first]: '1.2.3', [second]: {} } : { [first]: '1.2.3' };
    },
    verify: (text) => assert.strictEqual(text, '1.2.3'),
  },
  {
    pkg: 'mime-types',
    category: 'CJS / dep (mime-db) + JS source',
    pickTool: (tools) => tools.find((t) => t.name === 'mime-types_lookup'),
    argsFor: (tool) => ({ [Object.keys(tool.inputSchema.properties)[0]]: 'file.json' }),
    verify: (text) => assert.strictEqual(text, 'application/json'),
  },
  {
    pkg: 'nanoid@5.0.9',
    category: 'ESM / subpath exports + optional args',
    pickTool: (tools) => tools.find((t) => t.name === 'nanoid_nanoid'),
    argsFor: () => ({ size: 10 }),
    verify: (text) => assert.strictEqual(text.length, 10),
  },
  {
    pkg: 'escape-string-regexp',
    category: 'Pure ESM / .d.ts default export',
    pickTool: (tools) => tools.find((t) => t.name === 'escape-string-regexp_default'),
    argsFor: (tool) => ({ [Object.keys(tool.inputSchema.properties)[0]]: 'a.b+c?' }),
    verify: (text) => assert.strictEqual(text, 'a\\.b\\+c\\?'),
  },
  {
    pkg: 'axios@1.7.9',
    category: 'Dual CJS/ESM / conditional + wildcard + JSDoc optionals',
    pickTool: (tools) => tools.find((t) => t.name === 'axios_isAxiosError'),
    argsFor: () => ({ payload: { isAxiosError: true } }),
    verify: (text) => assert.strictEqual(text, 'true'),
  },
  {
    pkg: 'zod@4.6.7',
    category: 'Dual CJS/ESM / 60 subpaths + heavy TS',
    pickTool: (tools) => tools.find((t) => t.name === 'zod_string'),
    argsFor: () => ({}),
    verify: (text) => assert.ok(text.length > 0),
  },
  {
    pkg: 'uuid',
    category: 'ESM/Dual / .d.ts named exports',
    pickTool: (tools) => tools.find((t) => t.name === 'uuid_validate'),
    argsFor: (tool) => ({ [Object.keys(tool.inputSchema.properties)[0]]: 'not-a-uuid' }),
    verify: (text) => assert.strictEqual(text, 'false'),
  },
  {
    pkg: '@turf/helpers',
    category: 'Scoped package / TS declarations',
    pickTool: (tools) => tools.find((t) => t.name === 'turf_helpers_point'),
    argsFor: () => ({ coordinates: [10, 20] }),
    verify: (text) => {
      const parsed = JSON.parse(text);
      assert.strictEqual(parsed.type, 'Feature');
      assert.deepStrictEqual(parsed.geometry.coordinates, [10, 20]);
    },
  },
  {
    pkg: 'date-fns',
    category: 'ESM/CJS / large multi-export TS',
    pickTool: (tools) => tools.find((t) => t.name === 'date-fns_addDays'),
    argsFor: () => ({ date: 0, amount: 2, options: {} }),
    verify: (text) => assert.ok(text.includes('1970-01-03')),
  },
  {
    pkg: 'radash',
    category: 'TS / functional utilities + optional args',
    pickTool: (tools) => tools.find((t) => t.name === 'radash_camel'),
    argsFor: (tool) => ({ [Object.keys(tool.inputSchema.properties)[0]]: 'hello world' }),
    verify: (text) => assert.strictEqual(text, 'helloWorld'),
  },
  {
    pkg: 'validator',
    category: 'CJS / Babel interop object bag (no .d.ts)',
    pickTool: (tools) => tools.find((t) => t.name === 'validator_isEmail'),
    argsFor: (tool) => {
      const props = Object.keys(tool.inputSchema.properties);
      return props.length > 1
        ? { [props[0]]: 'user@example.com', [props[1]]: {} }
        : { [props[0]]: 'user@example.com' };
    },
    verify: (text) => assert.strictEqual(text, 'true'),
  },
  {
    pkg: 'change-case',
    category: 'Pure ESM / TS + subpaths',
    pickTool: (tools) => tools.find((t) => t.name === 'change-case_camelCase'),
    argsFor: (tool) => ({ [Object.keys(tool.inputSchema.properties)[0]]: 'foo_bar_baz' }),
    verify: (text) => assert.strictEqual(text, 'fooBarBaz'),
  },
  {
    pkg: 'json5',
    category: 'CJS/ESM / .d.ts parser',
    pickTool: (tools) => tools.find((t) => t.name === 'json5_parse'),
    argsFor: (tool) => ({ [Object.keys(tool.inputSchema.properties)[0]]: "{a: 1, b: 'ok'}" }),
    verify: (text) => assert.deepStrictEqual(JSON.parse(text), { a: 1, b: 'ok' }),
  },
  {
    pkg: 'yaml',
    category: 'Dual CJS/ESM / .d.ts parser',
    pickTool: (tools) => tools.find((t) => t.name === 'yaml_parse'),
    argsFor: (tool) => ({ [Object.keys(tool.inputSchema.properties)[0]]: 'name: toolloom\ncount: 3' }),
    verify: (text) => assert.deepStrictEqual(JSON.parse(text), { name: 'toolloom', count: 3 }),
  },
  {
    pkg: 'diff',
    category: 'CJS/ESM / .d.ts diffChars',
    pickTool: (tools) => tools.find((t) => t.name === 'diff_diffChars'),
    argsFor: () => ({ oldStr: 'abc', newStr: 'abd' }),
    verify: (text) => {
      const parts = JSON.parse(text);
      assert.ok(Array.isArray(parts) && parts.some((p) => p.added && p.value === 'd'));
    },
  },
  {
    pkg: 'commander@12.1.0',
    category: 'Class + factory exports / .d.ts',
    pickTool: (tools) => tools.find((t) => t.name === 'commander_createCommand'),
    argsFor: () => ({ name: 'mycli' }),
    verify: (text) => {
      const parsed = JSON.parse(text);
      assert.strictEqual(parsed._name, 'mycli');
    },
  },
  {
    pkg: 'klona',
    category: 'Dual CJS/ESM / subpath exports',
    pickTool: (tools) => tools.find((t) => t.name === 'klona_klona'),
    argsFor: (tool) => ({ [Object.keys(tool.inputSchema.properties)[0]]: { nested: [1, 2] } }),
    verify: (text) => assert.deepStrictEqual(JSON.parse(text), { nested: [1, 2] }),
  },
  {
    pkg: 'fast-deep-equal',
    category: 'CJS / export = + subpath',
    pickTool: (tools) => tools.find((t) => t.name === 'fast-deep-equal_default'),
    argsFor: () => ({ a: { x: 1 }, b: { x: 1 } }),
    verify: (text) => assert.strictEqual(text, 'true'),
  },
  {
    pkg: 'minimatch',
    category: 'TS + dep (brace-expansion) / dual',
    pickTool: (tools) => tools.find((t) => t.name === 'minimatch_match'),
    argsFor: () => ({ list: ['a.js', 'b.ts'], pattern: '*.ts' }),
    verify: (text) => assert.deepStrictEqual(JSON.parse(text), ['b.ts']),
  },
  {
    pkg: 'base64-js',
    category: 'CJS / .d.ts binary utils',
    pickTool: (tools) => tools.find((t) => t.name === 'base64-js_byteLength'),
    argsFor: () => ({ b64: 'SGVsbG8=' }),
    verify: (text) => assert.strictEqual(text, '5'),
  },
  {
    pkg: 'mustache',
    category: 'ESM / mutated object default export',
    pickTool: (tools) => tools.find((t) => t.name === 'mustache_render'),
    argsFor: () => ({ template: 'Hello {{name}}', view: { name: 'ToolLoom' }, partials: {}, config: {} }),
    verify: (text) => assert.strictEqual(text, 'Hello ToolLoom'),
  },
  {
    pkg: 'marked',
    category: 'ESM / .d.ts markdown parser',
    pickTool: (tools) => tools.find((t) => t.name === 'marked_marked'),
    argsFor: () => ({ src: '# Hello' }),
    verify: (text) => assert.ok(text.includes('<h1>Hello</h1>')),
  },
];

function classifyFailure(stage, message) {
  if (
    /timed out|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|HTTP 5\d\d|HTTP 429|fetch failed|network/i.test(
      message
    )
  ) {
    return 'EXTERNAL_NETWORK_FAILURE';
  }
  if (stage === 'tools/list' || stage === 'verify') {
    return 'TEST_INFRA_ERROR';
  }
  if (/No eligible MCP function tools were discovered/i.test(message)) {
    return 'PACKAGE_INCOMPATIBILITY';
  }
  return 'TOOL_LOOM_ERROR';
}

async function runOne(spec) {
  const start = Date.now();
  const orchestrator = new ToolloomOrchestrator();
  const server = new McpServer({ registry: orchestrator.getToolRegistry() });
  const transport = new InMemoryMcpTransport();
  let stage = 'loadPackage';

  try {
    const record = await orchestrator.loadPackage(spec.pkg);
    stage = 'mcpInit';
    await server.start(transport);
    const init = await transport.clientRequest(
      'initialize',
      {
        protocolVersion: SUPPORTED_MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'compat-25', version: '1.0.0' },
      },
      1
    );
    assert.ok(init.result, 'initialize failed');
    await transport.clientNotify('notifications/initialized', {});

    stage = 'tools/list';
    const listResp = await transport.clientRequest('tools/list', {}, 2);
    const tools = listResp.result?.tools || [];
    const targetTool = spec.pickTool(tools);
    if (!targetTool) {
      throw new Error(
        `Expected tool not found. Sample tools: ${tools.slice(0, 8).map((t) => t.name).join(', ')}`
      );
    }

    stage = 'tools/call';
    const args = spec.argsFor(targetTool);
    const callResp = await transport.clientRequest(
      'tools/call',
      { name: targetTool.name, arguments: args },
      3
    );
    const result = callResp.result;
    if (!result || result.isError) {
      throw new Error(`Tool execution error: ${result?.content?.[0]?.text || JSON.stringify(callResp)}`);
    }

    stage = 'verify';
    const text = result.content?.[0]?.text ?? '';
    spec.verify(text);

    return {
      pkg: spec.pkg,
      version: record.packageInfo.version,
      category: spec.category,
      status: 'PASS',
      entryPoints: record.analysis.entryPoints.length,
      toolsCount: tools.length,
      warningsCount: record.analysis.warnings.length,
      toolInvoked: targetTool.name,
      resultPreview: text.slice(0, 80).replace(/\n/g, '\\n'),
      durationMs: Date.now() - start,
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return {
      pkg: spec.pkg,
      category: spec.category,
      status: 'FAIL',
      failureCategory: classifyFailure(stage, error),
      stage,
      error,
      durationMs: Date.now() - start,
    };
  } finally {
    await server.stop();
    await orchestrator.dispose();
  }
}

async function main() {
  const results = [];
  for (const spec of PACKAGE_MATRIX) {
    const res = await runOne(spec);
    results.push(res);
    const icon = res.status === 'PASS' ? 'PASS' : 'FAIL';
    console.log(
      `[${icon}] ${res.pkg}${res.version ? '@' + res.version : ''} (${res.durationMs}ms)` +
        (res.status === 'PASS'
          ? ` -> ${res.toolInvoked} = ${res.resultPreview} (${res.toolsCount} tools, ${res.warningsCount} warnings)`
          : ` [${res.failureCategory}] @ ${res.stage}: ${res.error}`)
    );
  }
  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.length - passed;
  const byFailureCategory = {};
  for (const r of results) {
    if (r.status === 'FAIL') {
      byFailureCategory[r.failureCategory] = (byFailureCategory[r.failureCategory] || 0) + 1;
    }
  }
  console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed.`);
  if (failed > 0) {
    console.log('Failure breakdown:', JSON.stringify(byFailureCategory));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
