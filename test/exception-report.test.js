import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fixture, until } from './helpers.js';
import { Store } from '../src/core/store.js';
import { SYSTEM, id } from '../src/core/util.js';
import { exceptionReport, exceptionSource, setExceptionThreshold } from '../src/core/exception-report.js';
import { createRoutes } from '../src/host/http.js';

const ask = (store, filters = {}, at) => exceptionReport(store, new URLSearchParams(filters),at);
const testSecret = 'private original prompt and ghp_abcdefghijk012345';
const url = 'http://localhost/api/acms/exceptions';
function route(f) { return createRoutes(f).find(r => r.path === '/api/acms/exceptions').fetch; }
function run(f, task, status, fields = {}) {
  return f.store.put('attempts',{ id: id('attempt'), taskId: task.id, taskGeneration: task.generation,
    goalContractVersion: 1, agentId: 'worker', status, startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(), resultAccepted: status === 'completed', summary: testSecret, ...fields });
}
function review(f, source, passed) {
  return f.store.transaction(() => {
    const reviewer = f.store.put('tasks',{...source,id:id('task'),kind:'review',reviewScope:'task',reviewOf:source.id,status:'succeeded'});
    const a = run(f,reviewer,'completed',{ agentId: 'reviewer' });
    const v = f.store.put('verifications',{ id: id('verification'), taskId: source.id, goalId: source.goalId, attemptId: a.id,
      kind: 'review', reviewerId: 'reviewer', passed, goalContractVersion: 1, taskGeneration: source.generation,
      summary: testSecret, findings: [testSecret], artifactHash: 'f'.repeat(64) });
    f.store.event('review.decided',reviewer.id,{ taskId: source.id,decision: passed ? 'approve' : 'changes_requested' },
      { kind: 'agent', id: 'reviewer' },{ goalId: source.goalId });
    return v;
  });
}
test('persisted incidents group failures, distinct review rounds and receipt cleanup with scoped exact source links', async t => {
  const f = await fixture(t), task = f.task();
  const second = f.command('project.save',{ name: testSecret,repoRoot: f.source, mode: 'copy' });
  const other = f.command('goal.create',{ projectId: second.id, title: testSecret,description: 'Second',acceptance: 'OK',plan: false });
  const outside = f.task({ goalId: other.id });
  const failed = f.store.transaction(() => {
    const a = run(f,task,'failed');
    f.store.event('attempt.finished',a.id,{ taskId: task.id,status: 'failed' },SYSTEM);
    f.store.event('attempt.failed',a.id,{ taskId: task.id,code: 'PRIVATE',message: testSecret },SYSTEM);
    run(f,task,'failed');
    run(f,outside,'failed');
    return a;
  });
  const first = review(f,task,false);
  assert.equal(ask(f.store,{type:'rework'}).total,0);
  const next = review(f,task,false);
  const clean = f.store.transaction(() => {
    const a = run(f,task,'reconciling',{cleanupPending:true,cleanupUncertain:true});
    f.store.event('attempt.cleanup.failed',a.id,{taskId:task.id,error:testSecret},SYSTEM);
    return a;
  });
  const original = ask(f.store), scoped = ask(f.store,{ projectId: f.project.id });
  assert.equal(original.openCount,4); assert.equal(scoped.total,3);
  assert.equal(scoped.rows.find(r=>r.kind==='failure').history.length,2);
  const history = scoped.rows.find(r=>r.kind==='rework').history;
  assert.deepEqual(history.map(r=>r.verificationId),[first.id,next.id]);
  const receive = route(f);
  const focused = await (await receive(new Request(url+'?source=verification&id='+next.id+'&goalId='+task.goalId))).json();
  assert.equal(focused.passed,false); assert.equal(focused.id,next.id);
  assert.equal((await receive(new Request(url+'?source=verification&id='+next.id+'&goalId='+other.id))).status,404);
  const payload = await receive(new Request(url+'?export=1&type=failure&state=open&projectId='+f.project.id));
  assert.match(payload.headers.get('content-disposition'),/attachment/);
  const bytes = await payload.text(); assert.doesNotMatch(bytes,/private original|ghp_|PRIVATE/);
  const doc = JSON.parse(bytes); assert.equal(doc.records.length,1);
  assert.equal(doc.records[0].history[0].attemptId,failed.id);
  assert.equal(doc.records[0].history[0].executorId,'worker');
  assert.equal(doc.records[0].history[0].actor.kind,'system');
  const watermark = f.store.cursor();
  const restored = new Store(path.join(f.dataDir,'company.db'));
  try { assert.deepEqual(ask(restored).rows,original.rows); } finally { restored.close(); }
  assert.equal(f.store.cursor(),watermark);
  review(f,task,true);
  f.store.transaction(() => {
    run(f,task,'completed');
    f.store.put('attempts',{...clean,status:'interrupted',cleanupPending:false,cleanupUncertain:false});
    f.store.event('attempt.cleanup.confirmed',clean.id,{taskId:task.id},SYSTEM);
    // Late replay of a prior business event must not recreate the old alert.
    f.store.event('attempt.cleanup.failed',clean.id,{taskId:task.id},SYSTEM);
    f.store.event('attempt.failed',failed.id,{taskId:task.id,retry:false},SYSTEM);
    f.store.event('review.decided',history[1].reviewTaskId,{taskId:task.id,decision:'changes_requested'},SYSTEM);
  });
  assert.equal(ask(f.store,{projectId:f.project.id}).total,0);
  assert.equal(ask(f.store,{projectId:f.project.id,state:'resolved'}).total,3);
  run(f,task,'failed');
  const again = ask(f.store,{projectId:f.project.id,type:'failure'});
  assert.equal(again.total,1);
  assert.notEqual(again.rows[0].id,doc.records[0].id);
  assert.equal(f.adapter.calls.length,0);
});

test('the first superseding owner edit keeps its actor, time and date filter after later task edits', async t => {
  const f = await fixture(t), task = f.task();
  f.store.transaction(() => {
    const a = run(f,task,'failed');
    f.store.event('attempt.failed',a.id,{ taskId: task.id,retry: false },SYSTEM);
  });
  const edit = title => f.command('task.edit',{ id: task.id,patch: { title } });
  edit('Second generation');
  const scope = { state: 'resolved',type: 'failure' };
  const first = ask(f.store,scope).rows[0].history.at(-1);
  assert.equal(first.actor.kind,'owner');
  assert.equal(f.store.db.prepare('SELECT type FROM events WHERE seq=?').get(first.eventSeq).type,'task.changed');
  edit('Third generation');
  assert.deepEqual(ask(f.store,scope).rows[0].history.at(-1),first);
  f.command('task.cancel',{id:task.id});
  assert.deepEqual(ask(f.store,scope).rows[0].history.at(-1),first);
  const filtered = ask(f.store,{...scope,from:first.at,to:first.at,export:'1'}).records;
  assert.ok(filtered[0].history.some(h => h.eventSeq === first.eventSeq));
  assert.equal(f.adapter.calls.length,0);
});

test('separate cleanup holds on the same attempt retain both intervals after event replay and a database restart', async t => {
  const f = await fixture(t), task = f.task(), a = run(f,task,'completed');
  const change = (held,type) => f.store.transaction(() => {
    f.store.put('attempts',{ ...a, status: held ? 'reconciling' : 'completed', cleanupPending: held, cleanupUncertain: held });
    return f.store.event(type,a.id,{ taskId:task.id, ...(held ? {} : {fact:{status:'stopped',cleanupConfirmed:true}}) },SYSTEM).seq;
  });
  const first = change(true,'attempt.cleanup.failed'), end = change(false,'attempt.recovery'), second = change(true,'attempt.cleanup.failed');
  f.store.transaction(() => f.store.event('attempt.cleanup.failed',a.id,{taskId:task.id},SYSTEM));
  const scoped = {type:'cleanup',goalId:task.goalId};
  const restored = new Store(path.join(f.dataDir,'company.db'));
  try {
    assert.deepEqual(ask(restored,scoped).rows[0].history.map(r=>r.eventSeq),[second]);
    assert.deepEqual(ask(restored,{...scoped,state:'resolved'}).rows[0].history.map(r=>r.eventSeq),[first,end]);
    assert.equal(ask(restored,{...scoped,state:'all'}).total,2);
  } finally { restored.close(); }
  assert.equal(f.adapter.calls.length,0);
});

test('blocked periods use committed transitions, survive restart and stay quiet on reads and threshold changes',async t=>{
  const f = await fixture(t), task = f.task();
  const receive = route(f);
  f.store.transaction(()=>f.engine.blockForOwner(task,'human',testSecret,testSecret));
  const b = f.store.db.prepare('SELECT * FROM exception_blocks WHERE task_id=?').get(task.id);
  const start = Date.parse(b.opened_at);
  assert.equal(ask(f.store,{},start+30000).openCount,0);
  assert.equal(ask(f.store,{},start+30000).nextThresholdAt,start+3600000);
  const changed = await receive(new Request(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({blockedMinutes:1,revision:0})}));
  assert.equal(changed.status,200);
  assert.equal(ask(f.store,{},start+60001).openCount,1);
  assert.equal(ask(f.store,{summary:'1'},start+60001).openCount,1);
  const db = new Store(path.join(f.dataDir,'company.db'));
  try { assert.equal(ask(db,{},start+60001).rows[0].id,ask(f.store,{},start+60001).rows[0].id); } finally { db.close(); }
  assert.throws(()=>setExceptionThreshold(f.store,5,0),{code:'CONFLICT'});
  assert.throws(()=>setExceptionThreshold(f.store,0,1),{code:'INVALID_INPUT'});
  assert.equal((await receive(new Request(url+'?from=nonsense'))).status,400);
  // Move the historical beginning into the past without waiting a minute in CI.
  const earlier = new Date(start-120000).toISOString();
  f.store.db.prepare('UPDATE exception_blocks SET opened_at=? WHERE id=?').run(earlier,b.id);
  const interaction = f.store.list('interactions').find(i=>i.taskId===task.id);
  f.command('interaction.answer',{id:interaction.id,answer:'Fixture resolved',expectedRevision:interaction.revision});
  const end = ask(f.store,{type:'blocked',state:'resolved'});
  assert.equal(end.total,1);
  assert.equal(end.rows[0].history[0].at,earlier);
  assert.equal(end.rows[0].history.at(-1).actor.kind,'owner');
  assert.ok(end.rows[0].history.at(-1).eventSeq);
  assert.equal(ask(f.store,{type:'blocked'}).total,0);
  assert.equal(f.adapter.calls.length,0);
});

test('cancelled executions retain genuine cleanup holds and source generation supersession clears integration failures',async t=>{
  const f = await fixture(t), task = f.task();
  const launch = f.adapter.start.bind(f.adapter); f.adapter.delay = 30000;
  f.adapter.start = async input => {
    const active = await launch(input);
    return {...active,async dispose(){await active.dispose();throw new Error('Fixture cleanup uncertain');}};
  };
  await f.start(); await until(()=>f.adapter.calls.length===1);
  f.command('goal.cancel',{id:task.goalId});
  await until(()=>!f.engine.live.size);
  const rows = ask(f.store,{type:'cleanup'}).rows;
  assert.equal(rows.length,1); assert.equal(rows[0].taskId,task.id);
  const recorded = f.adapter.calls.length;
  ask(f.store,{export:'1'}); ask(f.store,{summary:'1'});
  assert.equal(f.adapter.calls.length,recorded);
  const goal = f.command('goal.create',{projectId:f.project.id,title:'Delivery',description:'Fixture',acceptance:'OK',plan:false});
  const source = f.task({goalId:goal.id});
  const run = f.store.put('integrations',{id:id('integration'),taskId:source.id,goalId:goal.id,phase:'failed',generation:1,goalContractVersion:1});
  assert.equal(ask(f.store,{type:'failure',goalId:goal.id}).total,1);
  f.store.put('tasks',{...source,generation:2});
  assert.equal(ask(f.store,{type:'failure',goalId:goal.id}).total,0);
  assert.equal(exceptionSource(f.store,new URLSearchParams({source:'integration',id:run.id,goalId:goal.id})).status,'failed');
});
