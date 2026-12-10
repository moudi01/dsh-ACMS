// A task can enter or leave blocked without an interaction (for example a
// dependency becomes ready). Record those intervals in the business write's
// SQLite transaction. Reading the exception view never advances a cursor.
const value = (side, key) => "json_extract(" + side + ".body,'$." + key + "')";
const seq = '(SELECT coalesce(max(seq),0) FROM events)';
const start = `INSERT INTO exception_blocks(task_id,generation,opened_at,after_seq,kind)
  VALUES(NEW.id,coalesce(${value('NEW','generation')},1),${value('NEW','updatedAt')},${seq},${value('NEW','blocker.kind')});`;
const wasBlocked = value('OLD','status') + "='blocked'";
const isBlocked = value('NEW','status') + "='blocked'";
const differentGeneration = value('OLD','generation') + ' IS NOT ' + value('NEW','generation');
const boundaryFields = { tasks: ['generation','status'], goals: ['contractVersion','status','candidateMerge.id','compositionRecheck.id'] };
const terminal = ['succeeded','cancelled','archived','deleted','deferred'];
const fieldOf = (item, path) => path.split('.').reduce((value,key) => value?.[key],item) ?? null;
const cleanupHeld = (collection,item) => collection === 'integrations' ? item?.phase === 'reconciling' :
  !!item?.cleanupPending && (item.status === 'reconciling' || !!item.cleanupUncertain);
const starts = new Set(['task.blocked','task.created','blocker.coordinated','task.readiness','task.environment.blocked','task.cost_budget.blocked',
  'plan.approval.proposed','plan.approval.required','goal.timebox.warning','review.rework.gate']);
const ends = new Set(['interaction.answered','task.readiness','task.paused.requested','task.cancelled.requested','task.stop.completed','task.resumed',
  'task.environment.recovered','task.host.resumed','task.retry.scheduled','task.integration.resumed','task.budget.released','task.changed',
  'task.deleted','task.purged','plan.approval.decided','task.succeeded','goal.cancelled','goal.paused','goal.contract.changed']);
export const exceptionEventTypes = [...new Set([...starts,...ends,'task.blocked','blocker.coordinated','task.readiness','task.resumed','task.retry.scheduled','task.cancelled.requested',
  'task.stop.completed','interaction.answered','attempt.finished','attempt.failed','attempt.cleanup.failed','attempt.recovery',
  'attempt.cleanup.confirmed','attempt.result.recovered','review.decided','integration.reconciling','integration.failed',
  'integration.completed','integration.stopped','goal.cancelled','goal.contract.changed','goal.github.check_failed','goal.github.check_cleared',
  'goal.candidate_merge.previewed','goal.candidate_merge.reject','goal.candidate_merge.return','goal.delivery_approval.decided',
  'goal.composition.verified','goal.succeeded','goal.deleted','project.deleted','goal.contract.assessed'])];
export function rememberBoundaries(store,collection,old,next) {
  if (!store.inTransaction) return;
  if (collection === 'attempts' || collection === 'integrations') {
    const held = cleanupHeld(collection,next);
    if (held !== cleanupHeld(collection,old)) {
      const row = store.db.prepare("SELECT id FROM exception_boundaries WHERE entity_id=? AND field='cleanup' ORDER BY id DESC LIMIT 1").get(next.id);
      store.blockEdges.push({ entityId:next.id,id:row.id,field:'cleanup',held,position:store.pending.length });
    }
    return;
  }
  if (!old) return;
  const fields = boundaryFields[collection];
  if (!fields) return;
  for (const field of fields) {
    if (fieldOf(old,field) === fieldOf(next,field) || field === 'status' && !terminal.includes(next.status)) continue;
    const row = store.db.prepare('SELECT id FROM exception_boundaries WHERE entity_id=? AND field=? ORDER BY id DESC LIMIT 1').get(next.id,field);
    if (row) store.blockEdges.push({ entityId: next.id,goalId: collection === 'goals' ? next.id : next.goalId,
      projectId: next.projectId,field,id: row.id,position: store.pending.length });
  }
}
export function rememberBlockEdges(store, old, next) {
  const same = old?.status === next?.status && old?.generation === next?.generation;
  if (!store.inTransaction || same || old?.status !== 'blocked' && next?.status !== 'blocked') return;
  const task = next ?? old;
  for (const edge of ['start','end']) {
    if ((edge === 'start' ? next : old)?.status !== 'blocked') continue;
    const row = store.db.prepare('SELECT id FROM exception_blocks WHERE task_id=? AND closed_at IS ' +
      (edge === 'start' ? 'NULL' : 'NOT NULL') + ' ORDER BY id DESC LIMIT 1').get(task.id);
    if (row) store.blockEdges.push({ taskId: task.id, goalId: task.goalId, id: row.id, edge, position: store.pending.length });
  }
}
export function bindBlockSources(store) {
  const periods = Map.groupBy(store.blockEdges.filter(e => e.field === 'cleanup'), e => e.entityId);
  const discard = new Set();
  for (const changes of periods.values()) {
    // Intermediate values within a transaction were never visible as holds.
    for (const item of changes.slice(0,changes.length - changes.length % 2)) discard.add(item.id);
  }
  for (const change of store.blockEdges) {
    if (change.field === 'cleanup') {
      if (discard.has(change.id)) {
        store.db.prepare('DELETE FROM exception_boundaries WHERE id=?').run(change.id);
        continue;
      }
      const allowed = change.held ? ['attempt.cleanup.failed','attempt.recovery','attempt.failed','integration.reconciling'] :
        ['attempt.cleanup.confirmed','attempt.recovery','attempt.result.recovered','integration.completed','integration.failed','integration.stopped'];
      const matches = e => allowed.includes(e.type) && (e.entityId === change.entityId || e.integrationId === change.entityId);
      const source = store.pending.slice(change.position).find(matches) ?? store.pending.slice(0,change.position).findLast(matches);
      if (source) store.db.prepare('UPDATE exception_boundaries SET event_seq=? WHERE id=?').run(source.seq,change.id);
      continue;
    }
    if (change.field) {
      const allowed = change.field === 'generation' || change.field === 'contractVersion'
        ? ['task.changed','goal.contract.changed','goal.contract.assessed','task.retry.scheduled']
        : change.field === 'status' ? ['task.succeeded','goal.succeeded','goal.cancelled','task.cancelled.requested','task.stop.completed',
          'task.deleted','goal.deleted','project.deleted','goal.cost_budget.optional_deferred']
        : ['goal.candidate_merge.previewed','goal.candidate_merge.reject','goal.candidate_merge.return',
          'goal.delivery_approval.decided','goal.composition.verified','goal.contract.changed','goal.cancelled'];
      const matches = e => allowed.includes(e.type) && (e.entityId === change.entityId ||
        e.type.startsWith('goal.') && e.entityId === change.goalId || e.type === 'project.deleted' && e.entityId === change.projectId);
      const source = store.pending.slice(change.position).find(matches) ?? store.pending.slice(0,change.position).findLast(matches);
      if (source) store.db.prepare('UPDATE exception_boundaries SET event_seq=? WHERE id=?').run(source.seq,change.id);
      continue;
    }
    const allowed = change.edge === 'start' ? starts : ends;
    const matches = e => allowed.has(e.type) && (e.entityId === change.taskId || e.taskId === change.taskId ||
      e.gateTaskId === change.taskId || (e.type.startsWith('goal.') && e.entityId === change.goalId));
    const event = store.pending.slice(change.position).find(matches) ?? store.pending.slice(0,change.position).findLast(matches);
    if (event) store.db.prepare('INSERT OR IGNORE INTO exception_block_sources VALUES(?,?,?)').run(change.id,change.edge,event.seq);
  }
}
export function installExceptionBlocks(db) {
  const changes = {
    projects: ['name','status'], goals: ['title','status','projectId','contractVersion','supersededTaskIds','githubFailure','compositionRecheck.id','candidateMerge.id'],
    tasks: ['goalId','projectId','title','status','generation','goalContractVersion','activeAttemptId','reviewScope','reviewOf'],
    attempts: ['taskId','taskGeneration','goalContractVersion','status','resultAccepted','cleanupUncertain','cleanupPending','finishedAt'],
    integrations: ['phase','taskId','goalId','generation','finishedAt'], verifications: ['passed','attemptId','taskId','kind'],
  };
  const bump = 'UPDATE exception_projection SET revision=revision+1 WHERE id=1;';
  const collections = Object.keys(changes).map(key => "'" + key + "'").join(',');
  db.exec(`CREATE TABLE IF NOT EXISTS exception_projection (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO exception_projection VALUES(1,0);
    CREATE TRIGGER IF NOT EXISTS exception_projection_insert AFTER INSERT ON entities WHEN NEW.collection IN (${collections}) BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS exception_projection_delete AFTER DELETE ON entities WHEN OLD.collection IN (${collections}) BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS exception_projection_update AFTER UPDATE ON entities WHEN
    ${Object.entries(changes).map(([collection,keys]) => "(NEW.collection='" + collection + "' AND (" +
      keys.map(key => value('OLD',key) + ' IS NOT ' + value('NEW',key)).join(' OR ') + '))').join(' OR ')}
    BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS exception_projection_event AFTER INSERT ON events
      WHEN NEW.type IN (${exceptionEventTypes.map(key => "'" + key + "'").join(',')}) BEGIN ${bump} END;`);
  db.exec(`CREATE TABLE IF NOT EXISTS exception_blocks (
    id INTEGER PRIMARY KEY, task_id TEXT NOT NULL, generation INTEGER NOT NULL,
    opened_at TEXT NOT NULL, closed_at TEXT, after_seq INTEGER NOT NULL, close_seq INTEGER, kind TEXT, observed INTEGER DEFAULT 0);
    CREATE UNIQUE INDEX IF NOT EXISTS exception_block_open ON exception_blocks(task_id) WHERE closed_at IS NULL;
    CREATE INDEX IF NOT EXISTS exception_block_by_task ON exception_blocks(task_id,id);
    CREATE TABLE IF NOT EXISTS exception_block_sources(block_id INTEGER,edge TEXT,event_seq INTEGER,PRIMARY KEY(block_id,edge));
    CREATE TRIGGER IF NOT EXISTS exception_block_insert AFTER INSERT ON entities
      WHEN NEW.collection='tasks' AND ${isBlocked} BEGIN ${start} END;
    CREATE TRIGGER IF NOT EXISTS exception_block_update AFTER UPDATE ON entities
      WHEN NEW.collection='tasks' AND ((${wasBlocked}) IS NOT (${isBlocked}) OR (${wasBlocked} AND ${differentGeneration}))
      BEGIN
        UPDATE exception_blocks SET closed_at=${value('NEW','updatedAt')},close_seq=${seq}
          WHERE task_id=NEW.id AND closed_at IS NULL;
        INSERT INTO exception_blocks(task_id,generation,opened_at,after_seq,kind)
          SELECT NEW.id,coalesce(${value('NEW','generation')},1),${value('NEW','updatedAt')},${seq},${value('NEW','blocker.kind')}
          WHERE ${isBlocked};
      END;
    CREATE TRIGGER IF NOT EXISTS exception_block_remove AFTER DELETE ON entities
      WHEN OLD.collection='tasks' AND ${wasBlocked} BEGIN
        UPDATE exception_blocks SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),close_seq=${seq}
          WHERE task_id=OLD.id AND closed_at IS NULL;
      END;`);
  db.exec(`CREATE TABLE IF NOT EXISTS exception_boundaries(
    id INTEGER PRIMARY KEY,entity_id TEXT NOT NULL,field TEXT NOT NULL,old_value,new_value,at TEXT NOT NULL,event_seq INTEGER);
    CREATE INDEX IF NOT EXISTS exception_boundary_subject ON exception_boundaries(entity_id,field,id);`);
  for (const [collection,fields] of Object.entries(boundaryFields)) for (const field of fields) {
    const old = value('OLD',field), next = value('NEW',field);
    db.exec(`CREATE TRIGGER IF NOT EXISTS exception_boundary_${collection}_${field.replace('.','_')} AFTER UPDATE ON entities
      WHEN NEW.collection='${collection}' AND ${old} IS NOT ${next}
      ${field === 'status' ? 'AND ' + next + ' IN (' + terminal.map(v => "'" + v + "'").join(',') + ')' : ''}
      BEGIN INSERT INTO exception_boundaries(entity_id,field,old_value,new_value,at) VALUES(NEW.id,'${field}',${old},${next},${value('NEW','updatedAt')}); END;`);
  }
  for (const collection of ['attempts','integrations']) {
    const held = side => collection === 'integrations' ? "coalesce(" + value(side,'phase') + "='reconciling',0)" :
      "coalesce(" + value(side,'cleanupPending') + "=1 AND (" + value(side,'status') + "='reconciling' OR " + value(side,'cleanupUncertain') + "=1),0)";
    for (const operation of ['INSERT','UPDATE']) {
      const old = operation === 'INSERT' ? '0' : held('OLD'), next = held('NEW');
      db.exec(`CREATE TRIGGER IF NOT EXISTS exception_hold_${collection}_${operation} AFTER ${operation} ON entities
        WHEN NEW.collection='${collection}' AND ${old} IS NOT ${next}
        BEGIN INSERT INTO exception_boundaries(entity_id,field,old_value,new_value,at)
          VALUES(NEW.id,'cleanup',${old},${next},${value('NEW','updatedAt')}); END;`);
    }
  }
  // Upgraded records predate the interval journal. Their last stored update
  // proves they were blocked at least since then. Preserve that lower bound.
  db.exec(`INSERT OR IGNORE INTO exception_blocks(task_id,generation,opened_at,after_seq,kind,observed)
    SELECT id,coalesce(json_extract(body,'$.generation'),1),coalesce(json_extract(body,'$.updatedAt'),strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      ${seq},json_extract(body,'$.blocker.kind'),1 FROM entities WHERE collection='tasks' AND json_extract(body,'$.status')='blocked'`);
}
