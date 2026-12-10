import { DatabaseSync } from 'node:sqlite';
import { digest } from '../src/core/util.js';

// Dedicated local checkpoint database. Serialize observers, including different CLI
// processes, before reading the cursor so a replay cannot emit the same transition twice.
const applicationId = 0x41434d36;
const importantEvents = /(?:^goal\.contract\.changed$|^plan\.approval\.(?:proposed|decided)$|^goal\.candidate_merge\.(?:applied|rejected|failed)$|\.(?:blocked|failed|succeeded|cancelled)$)/;

function signals(snapshot) {
  const counts = snapshot.taskCounts;
  return {
    goal: snapshot.goal.status, contractVersion: snapshot.goal.contract.version, control: snapshot.goal.control,
    scheduler: { state: snapshot.scheduling.state, pauseMode: snapshot.scheduling.pauseMode, hasError: snapshot.scheduling.hasError },
    plan: snapshot.plan,
    tasks: Object.fromEntries(['succeeded', 'failed', 'cancelled', 'blocked', 'paused'].map(s => [s, counts[s] ?? 0])),
    questions: { total: snapshot.pendingInteractions.total, current: snapshot.pendingInteractions.entries.map(i => [i.id, i.expectedRevision]) },
    blockedTasks: snapshot.nonTerminalTasks.entries.filter(row => row.status === 'blocked' && row.blockerKind)
      .map(row => [row.id, row.blockerKind]),
    reconciliation: snapshot.slots.filter(s => s.phase === 'cleanupPending' || s.status === 'reconciling').map(s => [s.id, s.taskId]),
    review: snapshot.delivery.finalReview, publication: snapshot.delivery.publication, attention: snapshot.attention ?? null,
  };
}

function openLedger(filename) {
  const db = new DatabaseSync(filename, { timeout: 5000 });
  try {
    const application = db.prepare('PRAGMA application_id').get().application_id;
    if (application !== applicationId && (application !== 0 || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())) {
      throw new Error('监控交接需使用独立状态文件。');
    }
    db.exec('BEGIN IMMEDIATE');
    if (application !== applicationId) db.exec(`PRAGMA application_id=${applicationId}`);
    db.exec('CREATE TABLE IF NOT EXISTS monitor(goal TEXT PRIMARY KEY, record TEXT NOT NULL)');
    return db;
  } catch (error) { db.close(); throw error; }
}

export async function monitorGoal(goalId, file, get, showState = false) {
  if (typeof goalId !== 'string' || !goalId || typeof file !== 'string' || !file) throw new Error('monitor 需要 --goal 和 --state。');
  const db = openLedger(file);
  try {
    const stored = db.prepare('SELECT record FROM monitor WHERE goal=?').get(goalId);
    const previous = stored && JSON.parse(stored.record);
    let checkpoint = (await get('/checkpoint', { goalId, ifVersion: previous?.version })).value;
    let reset = !!previous && checkpoint.observed.cursor < previous.cursor;
    if (reset && checkpoint.unchanged) checkpoint = (await get('/checkpoint', { goalId })).value;
    let snapshot = checkpoint.unchanged ? previous.snapshot : checkpoint.snapshot;
    let links = checkpoint.unchanged ? { ...previous.links } : checkpoint.links;
    if (checkpoint.unchanged && snapshot.access.eventsRead) {
      links.events = '/events?goalId=' + encodeURIComponent(goalId) + '&after=' + checkpoint.observed.cursor;
    }
    let cursor = previous?.eventCursor ?? previous?.cursor ?? checkpoint.observed.cursor;
    const events = [];
    let important = 0;
    if (!reset && snapshot.access.eventsRead) {
      // Stop at this snapshot's observation even if more events arrive between GETs.
      while (cursor < checkpoint.observed.cursor) {
        let page;
        try { page = (await get('/events', { goalId, after: cursor, limit: 200 })).value; }
        catch (error) {
          if (error.code !== 'CURSOR_AHEAD') throw error;
          checkpoint = (await get('/checkpoint', { goalId })).value;
          snapshot = checkpoint.snapshot; links = checkpoint.links; reset = true;
          events.length = 0; important = 0;
          break;
        }
        for (const event of page.entries) {
          if (event.seq > cursor && event.seq <= checkpoint.observed.cursor && importantEvents.test(event.type)) {
            important++;
            if (events.length === 12) events.shift();
            events.push({ seq: event.seq, type: event.type, entityId: event.entityId });
          }
        }
        if (page.nextCursor <= cursor) throw new Error('事件游标未前进，保留上次监控交接。');
        cursor = Math.min(page.nextCursor, checkpoint.observed.cursor);
      }
    }
    if (reset) cursor = checkpoint.observed.cursor;
    const current = signals(snapshot);
    const changed = previous && Object.keys(current).filter(key => digest(current[key] ?? null) !== digest(previous.signals?.[key] ?? null));
    const priorChecks = new Set(previous?.snapshot.delivery.recentVerifications.map(row => row.id));
    const newFailedChecks = previous && !reset ? snapshot.delivery.recentVerifications
      .filter(row => !row.passed && !priorChecks.has(row.id)).map(({ id, taskId, artifactHash }) => ({ id, taskId, artifactHash })) : [];
    const report = !previous || reset || changed.length || important || newFailedChecks.length ? {
      goalId, kind: !previous ? 'baseline' : reset ? 'rebaseline' : 'change',
      checkedAt: checkpoint.observed.checkedAt, version: checkpoint.version, cursor: checkpoint.observed.cursor, eventCursor: cursor,
      status: snapshot.goal.status, contractVersion: snapshot.goal.contract.version,
      summary: [
        '目标状态 ' + snapshot.goal.status + '，合同 v' + snapshot.goal.contract.version + '，待答事项 ' + snapshot.pendingInteractions.total,
        current.attention?.githubFailure && 'PR #' + current.attention.githubFailure.number + ' 检查失败',
        current.attention?.pendingCostReceipt && '等待核对执行费用 ' + current.attention.pendingCostReceipt.attemptId,
        current.attention?.costBreachAttemptId && '费用上界需核对 ' + current.attention.costBreachAttemptId,
        current.reconciliation.length && ('等待清理核对 ' + current.reconciliation.length),
      ].filter(Boolean).join('。'),
      changes: changed ?? [], pendingQuestions: snapshot.pendingInteractions.total, taskCounts: snapshot.taskCounts,
      blockedTaskIds: current.blockedTasks.slice(0, 12).map(([id]) => id),
      cleanupIds: current.reconciliation.slice(0, 12).map(([id]) => id),
      attention: current.attention,
      newFailedChecks,
      events, omittedEvents: important - events.length, links,
    } : null;
    const record = { schema: 'acms-monitor-handoff/1', goalId, version: checkpoint.version,
      cursor: checkpoint.observed.cursor, eventCursor: cursor, observed: checkpoint.observed, snapshot, signals: current, links,
      lastReport: report ?? previous?.lastReport };
    db.prepare('INSERT INTO monitor(goal,record) VALUES(?,?) ON CONFLICT(goal) DO UPDATE SET record=excluded.record').run(goalId, JSON.stringify(record));
    db.exec('COMMIT');
    if (showState) {
      const prior = record.lastReport;
      return { source: 'live-checkpoint', goalId, version: record.version, observed: record.observed, eventCursor: cursor, snapshot, links,
        lastReport: prior ? { source: 'saved-report', kind: prior.kind, version: prior.version, checkedAt: prior.checkedAt } : null };
    }
    return report;
  } finally { db.close(); }
}
