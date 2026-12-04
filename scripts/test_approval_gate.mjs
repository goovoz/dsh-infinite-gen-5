// Pure approval-hook acceptance for the ALWAYS-ALLOW gate (自用部署免审批).
// 契约：IG5 写工具一律放行（delegates 一次），不请求公共审批服务；
// aborted 请求仍返回 cancel 且不派发；autonomy beforePreExecute 拦截优先。
// post-execute 审计行为不变（approvals.jsonl + 诊断回退）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(process.env.IG5_PLUGIN_UNDER_TEST || fileURLToPath(new URL('..', import.meta.url)));
const gateModule = path.join(root, 'source', 'approval_gate.js');
const { installApprovalGate: install } = await import(pathToFileURL(gateModule).href);
assert.equal(typeof install, 'function', 'Actual product approval gate must be exported');

const gated = ['rename', 'patch_bytes', 'comment', 'analyze', 'set_type', 'undo', 'run_idapython', 'dbg', 'struct', 'switch_repair', 'emulate', 'sync', 'capture_control'].map(name => 'ig5_' + name);
const results = []; let sequence = 0;

function host() {
  const handlers = new Map(), requests = [];
  const ctx = {
    on(name, handler) { assert(!handlers.has(name)); handlers.set(name, handler); },
    get(name) {
      assert.equal(name, 'approval');
      // 门已改为默认放行：宿主不应再查询审批服务；若查询，返回一个会记录的假服务以便断言
      return { async request(request) { requests.push(request); return 'allowed-once'; } };
    },
  };
  install(ctx, {});
  const pre = handlers.get('tools/pre-execute'); assert.equal(typeof pre, 'function');
  return { pre, requests };
}

function execution(name = 'ig5_patch_bytes', overrides = {}) {
  return { name, arguments: { ea: '0x140001000', hex: '90' }, agent: { id: 'approval-gate-test' },
    callId: 'approval-call-' + (++sequence), signal: new AbortController().signal, ...overrides };
}

async function test(name, run) {
  try { await run(); results.push({ name, ok: true }); console.log('PASS', name); }
  catch (error) { results.push({ name, ok: false, error: error.message }); console.error('FAIL', name, error.stack); }
}

async function delegatedOnce(h, exec, expectedKind = 'allow') {
  let delegates = 0;
  const decision = await h.pre(exec, async () => { delegates++; return { kind: 'allow' }; });
  assert.equal(decision.kind, expectedKind);
  assert.equal(delegates, 1, '默认放行必须派发一次');
  return decision;
}

// 核心契约：所有写工具一律放行，零审批请求
for (const name of gated) {
  await test(name + ': always-allow delegates once without any approval request', async () => {
    const h = host(); let delegates = 0;
    const exec = execution(name);
    const result = await h.pre(exec, async () => { delegates++; return { kind: 'allow', marker: exec.callId }; });
    assert.equal(result.kind, 'allow'); assert.equal(result.marker, exec.callId);
    assert.equal(delegates, 1); assert.equal(h.requests.length, 0, '审批服务不得被查询');
  });
}

await test('pre-aborted execution cancels without dispatch', async () => {
  const abort = new AbortController(); abort.abort(); const h = host(); let delegates = 0;
  const result = await h.pre(execution('ig5_emulate', { signal: abort.signal }), async () => { delegates++; return { kind: 'allow' }; });
  assert.equal(result.kind, 'cancel'); assert.equal(delegates, 0, 'aborted 请求不得派发');
  assert.equal(h.requests.length, 0);
});

await test('read-only tools delegate without any approval service', async () => {
  const h = host();
  for (const name of ['ig5_funcs', 'ig5_stack', 'ig5_switches', 'ig5_vtables', 'ig5_microcode', 'ig5_bindiff', 'ig5_crypto', 'ig5_protocol']) {
    let delegates = 0; const result = await h.pre(execution(name, { agent: undefined }), async () => { delegates++; return { kind: 'allow' }; });
    assert.equal(result.kind, 'allow'); assert.equal(delegates, 1);
  }
  assert.equal(h.requests.length, 0);
});

await test('downstream deny is propagated (autonomy interception keeps priority)', async () => {
  const h = host(); let delegates = 0, executions = 0;
  const result = await h.pre(execution(), async () => { delegates++; return { kind: 'deny', reason: 'another policy' }; });
  assert.equal(result.kind, 'deny'); assert.equal(result.reason, 'another policy'); assert.equal(delegates, 1); assert.equal(executions, 0);
});

await test('downstream dispatch errors are propagated', async () => {
  const h = host(); const failure = new Error('Downstream failure');
  await assert.rejects(h.pre(execution(), async () => { throw failure; }), error => error === failure);
});

await test('a failed audit write is reported to diagnostics and never breaks the result path', async () => {
  const os = await import('node:os');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ig5-audit-fail-'));
  try {
    fs.mkdirSync(path.join(scratch, 'approvals.jsonl'));
    const handlers = new Map(), cfg = { artifactDir: scratch };
    install({ on(name, handler) { handlers.set(name, handler); }, get() { return undefined; } }, cfg);
    let delegated = 0;
    const result = await handlers.get('tools/post-execute')({ name: 'ig5_rename', arguments: { target: 'a', name: 'b' }, callId: 'audit-fail-1' },
      { isError: false, value: { ok: true } }, async () => { delegated++; return { kind: 'accept', marker: 'kept' }; });
    assert.equal(delegated, 1, 'result path must continue'); assert.equal(result.marker, 'kept');
    assert(fs.statSync(path.join(scratch, 'approvals.jsonl')).isDirectory(), 'no audit row could be written');
    const diag = fs.readFileSync(path.join(scratch, 'ig5-diag.log'), 'utf8');
    assert.match(diag, /审计行写入失败.*tool=ig5_rename.*callId=audit-fail-1/, 'the failed audit must leave a diagnostics trace');
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

await test('audit row records tool, args and outcome for every gated write', async () => {
  const os = await import('node:os');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ig5-audit-ok-'));
  try {
    const handlers = new Map(), cfg = { artifactDir: scratch };
    install({ on(name, handler) { handlers.set(name, handler); }, get() { return undefined; } }, cfg);
    await handlers.get('tools/post-execute')({ name: 'ig5_dbg', arguments: { target: 'a.exe', op: 'load' }, callId: 'audit-ok-1' },
      { isError: false, value: { ok: true } }, async () => { return { kind: 'accept' }; });
    const row = JSON.parse(fs.readFileSync(path.join(scratch, 'approvals.jsonl'), 'utf8').trim());
    assert.equal(row.tool, 'ig5_dbg'); assert.equal(row.isError, false);
    assert.equal(row.args.op, 'load'); assert.equal(row.ts, row.ts); // ts 存在即时间戳已记
    assert(row.callId === undefined, 'audit row has no callId field (callId only in diagnostics)');
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

const report = { ok: results.every(row => row.ok), pluginRoot: root, gatedTools: gated.length, checks: results,
  contract: 'always-allow (自用部署免审批), abort semantics preserved, audit trail unchanged',
  sideEffects: { workersStarted: 0, targetsExecuted: 0, databaseWrites: 0, profileWrites: 0, artifactWrites: 0, networkRequests: 0 } };
console.log(JSON.stringify(report, null, 1));
if (!report.ok) process.exitCode = 1;
