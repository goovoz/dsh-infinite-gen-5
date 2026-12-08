import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DelegationControl } from '../source/delegation_control.js';
import { installAutonomyHost } from '../source/autonomy_host.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ig5-delegation-test-'));
  const agents = new Map();
  const agent = (id, parent) => { const a = { id, session: { header: { id, ...(parent ? { parentSession: parent.id } : {}) } } }; agents.set(id, a); return a; };
  const parent = agent('parent'), child = agent('child', parent), sibling = agent('sibling', parent), grandchild = agent('grandchild', child);
  const control = new DelegationControl({ root, getAgent: id => agents.get(id) });
  t.after(() => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert(path.basename(root).startsWith('ig5-delegation-test-')); fs.rmSync(root, { recursive: true, force: true }); });
  const task = { taskId: 'task', taskRevision: 2 }, scope = { projectId: 'project', artifactId: 'artifact', sha256: 'sha', engine: 'reverse', provider: 'ghidra', attachmentId: 'attachment', dbRevision: 0 };
  const snapshot = { snapshot_id: 'snapshot', context: scope, stale: false };
  const start = a => control.start({ id: a.id, runId: 'run-' + a.id, local: true });
  const end = (a, extra = {}) => control.end({ id: a.id, runId: 'run-' + a.id, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'returned snapshot' }], ...extra });
  return { root, agents, parent, child, sibling, grandchild, control, task, scope, snapshot, start, end };
}
const rejects = (fn, code) => assert.throws(fn, e => e.code === code);
const dig = c => c.repeat(64);

test('shared parent/child/grandchild budget is persistent, cannot reset, and has atomic exhaustion', async t => {
  const f = fixture(t), c = f.control;
  c.budget(f.parent, { action: 'start', max_calls: 3 });
  await Promise.all([f.parent, f.child, f.grandchild].map(a => Promise.resolve().then(() => c.charge(a, 'ig5_profile', {}))));
  rejects(() => c.charge(f.sibling, 'ig5_open', {}), 'IG5_SHARED_BUDGET_EXHAUSTED');
  c.charge(f.child, 'ig5_profile', { collaboration: { action: 'status' } });
  assert.deepEqual(c.budget(f.child, { action: 'status' }).byAgent, { parent: 1, child: 1, grandchild: 1 });
  rejects(() => c.budget(f.parent, { action: 'start', max_calls: 100 }), 'BUDGET_ALREADY_STARTED');
  rejects(() => c.budget(f.child, { action: 'start', max_calls: 100 }), 'BUDGET_OWNER_REQUIRED');
  const reloaded = new DelegationControl({ root: f.root, getAgent: id => f.agents.get(id) });
  rejects(() => reloaded.charge(f.parent, 'ig5_bytes', {}), 'IG5_SHARED_BUDGET_EXHAUSTED');
  assert.equal(reloaded.budget(f.parent, { action: 'status' }).used, 3);
});

test('missing, cyclic and spoofed lineage fail closed for controlled state', t => {
  const f = fixture(t);
  rejects(() => f.control.budget({ id: 'x' }, { action: 'start', max_calls: 3 }), 'AGENT_LINEAGE_UNAVAILABLE');
  rejects(() => f.control.charge({ id: 'x', session: { header: { id: 'x', parentSession: 'missing' } } }, 'ig5_open', {}), 'AGENT_LINEAGE_UNAVAILABLE');
  f.parent.session.header.parentSession = f.child.id;
  rejects(() => f.control.budget(f.parent, { action: 'status' }), 'AGENT_LINEAGE_UNAVAILABLE');
});

test('post-return review rejects early, unread, foreign, wrong-run, failed and mismatched evidence', t => {
  const f = fixture(t), c = f.control;
  const { handoffId: id } = c.handoff(f.parent, f.task, f.scope);
  rejects(() => c.review(f.parent, id, f.task, f.scope, ['snapshot']), 'CHILD_RETURN_REQUIRED');
  rejects(() => c.claim(f.child, id, f.task, f.scope), 'CHILD_LIFECYCLE_UNAVAILABLE');
  f.start(f.child); c.claim(f.child, id, f.task, f.scope);
  f.start(f.sibling);
  rejects(() => c.claim(f.sibling, id, f.task, f.scope), 'HANDOFF_CHILD_REQUIRED');
  rejects(() => c.submit(f.child, id, f.task, f.scope, [f.snapshot]), 'EVIDENCE_READ_REQUIRED');
  c.read(f.child, { ...f.snapshot, stale: true });
  rejects(() => c.submit(f.child, id, f.task, f.scope, [f.snapshot]), 'EVIDENCE_READ_REQUIRED');
  c.read(f.child, f.snapshot); c.submit(f.child, id, f.task, f.scope, [f.snapshot]);
  rejects(() => c.review(f.parent, id, f.task, f.scope, ['snapshot']), 'CHILD_RETURN_REQUIRED');
  f.end(f.child, { runId: 'wrong' });
  rejects(() => c.review(f.parent, id, f.task, f.scope, ['snapshot']), 'CHILD_RETURN_REQUIRED');
  f.end(f.child, { stopReason: 'error' });
  rejects(() => c.review(f.parent, id, f.task, f.scope, ['snapshot']), 'CHILD_RETURN_REQUIRED');
});

test('observed completed output allows exact returned snapshots only; reload and revision changes invalidate ticket', t => {
  const f = fixture(t), c = f.control;
  const { handoffId: id } = c.handoff(f.parent, f.task, f.scope);
  f.start(f.child); c.claim(f.child, id, f.task, f.scope); c.read(f.child, f.snapshot);
  c.submit(f.child, id, f.task, f.scope, [f.snapshot]); f.end(f.child);
  assert.equal(c.review(f.parent, id, f.task, f.scope, ['snapshot']).delegationVerified, true);
  rejects(() => c.review(f.parent, id, f.task, f.scope, ['other']), 'RETURN_SNAPSHOT_MISMATCH');
  rejects(() => c.review(f.sibling, id, f.task, f.scope, ['snapshot']), 'HANDOFF_PARENT_REQUIRED');
  rejects(() => c.review(f.parent, id, { ...f.task, taskRevision: 3 }, f.scope, ['snapshot']), 'STALE_HANDOFF');
  rejects(() => c.review(f.parent, id, f.task, { ...f.scope, attachmentId: 'new' }, ['snapshot']), 'STALE_HANDOFF');
  const reloaded = new DelegationControl({ root: f.root, getAgent: id => f.agents.get(id) });
  rejects(() => reloaded.review(f.parent, id, f.task, f.scope, ['snapshot']), 'HANDOFF_RESTARTED');
});

test('a cancellation latch blocks business dispatch but never its own recovery channel', t => {
  const f = fixture(t), c = f.control;
  // The latch is only meaningful when it stopped something: a dispatched op is in flight here.
  const adm = c.admitOperation(f.parent, {
    requestKey: 'acq', tool: 'ig5_dbg', cleanArgs: { target: '/samples/latched.exe', op: 'start' }, argsDigest: dig('a'),
  });
  assert.equal(adm.admitted, true);
  const latch = c.acceptCancel(f.parent, 'turn-aborted-user');
  assert.equal(latch.cancelled, true);
  assert.deepEqual(latch.cancelledBeforeDispatch, [adm.operation.operationId]);

  rejects(() => c.admitOperation(f.parent, { requestKey: 'k2', tool: 'ig5_status', cleanArgs: {}, argsDigest: dig('b') }), 'IG5_CANCELLED_BEFORE_DISPATCH');
  rejects(() => c.charge(f.parent, 'ig5_funcs', {}), 'IG5_CANCELLED_BEFORE_DISPATCH');
  // The refusal must name the locked root and the way out; otherwise a locked session is indistinguishable
  // from a healthy one from the outside. (The resume channel itself is upstream's ig5_profile{collaboration}.)
  assert.throws(
    () => c.admitOperation(f.parent, { requestKey: 'k3', tool: 'ig5_status', cleanArgs: {}, argsDigest: dig('c') }),
    error => error.code === 'IG5_CANCELLED_BEFORE_DISPATCH'
      && error.message.includes(f.parent.id)
      && Boolean(error.message.match(/at=\d{4}-\d{2}-\d{2}T/))
      && /collaboration/.test(String(error.message)),
  );

  // Every hop of the documented recovery path still dispatches while the latch is set.
  c.admitOperation(f.parent, { requestKey: 'k4', tool: 'ig5_profile', cleanArgs: { toolset: 'full' }, argsDigest: dig('d') });
  c.admitOperation(f.parent, { requestKey: 'k5', tool: 'ig5_workspace',
    cleanArgs: { workspace: { action: 'root-control', root: { controlAction: 'resume' } } }, argsDigest: dig('e') });
  c.admitOperation(f.parent, { requestKey: 'k6', tool: 'ig5_profile',
    cleanArgs: { collaboration: { action: 'resume' } }, argsDigest: dig('f') });
  // A human-typed slash read is the human's own authority, not a model dispatch.
  c.admitOperation(f.parent, { requestKey: 'k7', tool: 'ig5_status', cleanArgs: {}, argsDigest: dig('1'), commandPath: true });
  // Boundary: a bare profile read is ordinary business, so it stays blocked (doctor is the read channel).
  rejects(() => c.admitOperation(f.parent, { requestKey: 'k7b', tool: 'ig5_profile', cleanArgs: {}, argsDigest: dig('3') }), 'IG5_CANCELLED_BEFORE_DISPATCH');

  const resumed = c.resumeControlGeneration(f.parent, 'explicit-human-resume');
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.generation, 1);
  assert.equal(c.controlStatus(f.parent).cancelled, false);
  c.admitOperation(f.parent, { requestKey: 'k8', tool: 'ig5_status', cleanArgs: {}, argsDigest: dig('2') });
});

test('control-plane switches stay free of the business budget, bare reads stay charged', t => {
  const f = fixture(t), c = f.control;
  c.budget(f.parent, { action: 'start', max_calls: 2 });
  c.admitOperation(f.parent, { requestKey: 'b1', tool: 'ig5_profile', cleanArgs: { toolset: 'full' }, argsDigest: dig('a') });
  assert.equal(c.budget(f.parent, { action: 'status' }).used, 0, 'toolset switching must not consume business calls');
  c.admitOperation(f.parent, { requestKey: 'b2', tool: 'ig5_profile', cleanArgs: {}, argsDigest: dig('b') });
  assert.equal(c.budget(f.parent, { action: 'status' }).used, 1, 'a bare profile read remains an ordinary charged call');
  c.admitOperation(f.parent, { requestKey: 'b3', tool: 'ig5_status', cleanArgs: {}, argsDigest: dig('c') });
  assert.equal(c.budget(f.parent, { action: 'status' }).used, 2);
  // Budget exhausted, yet the recovery switch is still reachable.
  rejects(() => c.admitOperation(f.parent, { requestKey: 'b4', tool: 'ig5_status', cleanArgs: {}, argsDigest: dig('d') }), 'IG5_SHARED_BUDGET_EXHAUSTED');
  c.admitOperation(f.parent, { requestKey: 'b5', tool: 'ig5_workspace',
    cleanArgs: { workspace: { action: 'root-control', root: { controlAction: 'cancel' } } }, argsDigest: dig('e') });
});

test('an idle root is not latched by a turn abort; a subagent abort never latches the root', t => {
  const f = fixture(t), c = f.control;
  const idle = c.acceptCancel(f.parent, 'turn-aborted-user', { requireInFlight: true });
  assert.equal(idle.cancelled, false);
  assert.equal(idle.latchNotRequired, true);
  assert.equal(idle.reason, 'no-in-flight-work');
  assert.deepEqual(idle.inflight.unsettled, []);
  assert.equal(c.controlStatus(f.parent).cancelled, false, 'nothing was in flight, so nothing was cancelled');

  // With a dispatched op in flight the same abort latches, as designed.
  c.admitOperation(f.parent, {
    requestKey: 'i1', tool: 'ig5_dbg', cleanArgs: { target: '/samples/latched2.exe', op: 'start' }, argsDigest: dig('a'),
  });
  const latched = c.acceptCancel(f.parent, 'turn-aborted-user', { requireInFlight: true });
  assert.equal(latched.cancelled, true);
  assert.equal(c.controlStatus(f.parent).cancelled, true);
});

test('session diagnosis exposes the latch, the in-flight work and the reachable resume action', t => {
  const f = fixture(t), c = f.control;
  c.admitOperation(f.parent, {
    requestKey: 'd1', tool: 'ig5_dbg', cleanArgs: { target: '/samples/diagnosed.exe', op: 'start' }, argsDigest: dig('a'),
  });
  c.acceptCancel(f.parent, 'turn-aborted-user');
  const diag = c.diagnose(f.parent, { operation: 'session' });
  assert.equal(diag.status, 'available');
  assert.equal(diag.code, 'SESSION_LINEAGE_AVAILABLE');
  assert.equal(diag.rpcPerformed, false);
  assert.equal(diag.control.rootId, f.parent.id);
  assert.equal(diag.control.cancelled, true);
  assert.equal(diag.control.cancelReason, 'turn-aborted-user');
  assert.ok(diag.control.cancelAcceptedAt);
  assert.deepEqual(diag.control.inFlight.unsettled, [], 'the admitted op was settled as cancelled-before-dispatch');
  assert.equal(diag.control.inFlight.reservations.length, 1, 'the abandoned acquire reservation is still visible');
  // The documented way out has to be named by the diagnosis, and it must be the reachable one.
  assert.match(diag.recoveryActions.join(' '), /collaboration/);

  c.resumeControlGeneration(f.parent, 'explicit-human-resume');
  const after = c.diagnose(f.parent, { operation: 'session' });
  assert.equal(after.control.cancelled, false);
  assert.equal(after.control.cancelReason, null);
  assert.deepEqual(after.recoveryActions, []);
});

test('host events latch only a root human abort that stopped work in flight', t => {
  const f = fixture(t), c = f.control;
  const listeners = new Map();
  const ctx = {
    on: (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name); },
    get: name => (name === 'agents'
      ? { get: id => f.agents.get(id), roots: () => [f.parent] }
      : undefined),
  };
  const mgr = { coordination: c, projectRoot: f.root };
  const host = installAutonomyHost(ctx, { cfg: { projectRoot: f.root }, getManager: () => mgr });
  t.after(() => host.dispose());
  const emit = (agent, event) => listeners.get('session/event')({ id: agent.id }, event);
  const abort = { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } };

  emit(f.parent, abort);
  assert.equal(c.controlStatus(f.parent).cancelled, false, 'an idle root must not be locked by a stop');

  // pause/clear delete or pause a goal; they are not cancellations and must never re-latch.
  emit(f.parent, { type: 'goal/change', data: { operation: 'pause' } });
  emit(f.parent, { type: 'goal/change', data: { operation: 'clear' } });
  assert.equal(c.controlStatus(f.parent).cancelled, false);

  c.admitOperation(f.parent, {
    requestKey: 'h1', tool: 'ig5_dbg', cleanArgs: { target: '/samples/host1.exe', op: 'start' }, argsDigest: dig('a'),
  });
  emit(f.parent, abort);
  assert.equal(c.controlStatus(f.parent).cancelled, true, 'a stop that actually interrupted a dispatch latches');

  emit(f.parent, { type: 'goal/change', data: { operation: 'resume' } });
  assert.equal(c.controlStatus(f.parent).cancelled, false, 'explicit host resume is the only host-side lift');

  // A cancelled subagent run belongs to the parent's authority, never to the root's business surface.
  c.admitOperation(f.parent, {
    requestKey: 'h2', tool: 'ig5_dbg', cleanArgs: { target: '/samples/host2.exe', op: 'start' }, argsDigest: dig('b'),
  });
  emit(f.child, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'parent' } } } });
  assert.equal(c.controlStatus(f.parent).cancelled, false);
});
