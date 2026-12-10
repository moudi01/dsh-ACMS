import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { assert, isBusyError } from '../core/util.js';
import { reminderEventTypes, reminderFor } from './reminder-events.js';
import { windowsReminders } from './windows-reminders.js';

const categories = ['decisions', 'completed', 'failures'];
const defaults = { decisions: false, completed: false, failures: false };
const configStore = 'ownerReminderSettings', receipts = 'ownerReminderReceipts', clicks = 'ownerReminderClicks';
const marks = reminderEventTypes.map(() => '?').join(',');

function localUrl(value) {
  let url;
  try { url = new URL(value); } catch {}
  assert(url && ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    !url.username && !url.password && !url.search && !url.hash, 'INVALID_INPUT', '请从本机 DSH 工作台开启提醒。');
  return url;
}

export class OwnerReminders {
  constructor(company, { notifier = windowsReminders(), fence = () => {}, webOrigin = () => null } = {}) {
    this.company = company; this.store = company.store; this.notifier = notifier; this.fence = fence;
    this.webOrigin = webOrigin;
    this.wake = new EventEmitter(); this.wake.setMaxListeners(0);
    this.onEvent = event => { if (reminderEventTypes.includes(event.type)) this.schedule(); };
  }
  config() { return this.store.get(configStore, 'settings'); }
  view() {
    const config = this.config();
    return { supported: this.notifier.supported, categories: config?.categories ?? defaults,
      revision: config?.revision ?? 0, lastError: this.store.get(configStore, 'error')?.message ?? null };
  }
  configure(input) {
    const next = input.categories;
    assert(next && Object.keys(next).every(key => categories.includes(key)) && categories.every(key => typeof next[key] === 'boolean'),
      'INVALID_INPUT', '请选择提醒类别。');
    const any = categories.some(key => next[key]);
    assert(!any || this.notifier.supported, 'INVALID_INPUT', '本机系统未提供受支持的桌面通知。');
    this.store.transaction(() => {
      this.fence();
      const config = this.config(), cursor = this.store.cursor(), since = { ...config?.since };
      for (const key of categories) if (!config?.categories[key] || !next[key]) since[key] = cursor;
      let destination = null;
      if (any && input.workbench === 'desktop') destination = 'desktop';
      else if (any) {
        const page = localUrl(input.workbench), live = localUrl(this.webOrigin());
        assert(page.protocol === live.protocol && page.port === live.port && !page.pathname.startsWith('//'),
          'INVALID_INPUT', '请从当前宿主的本机工作台开启提醒。');
        destination = page.pathname;
      }
      assert(Number.isSafeInteger(input.revision), 'INVALID_INPUT', '需要当前提醒设置版本。');
      this.store.put(configStore, { id: 'settings', categories: next, since, destination }, input.revision);
      if (!this.store.get(configStore, 'cursor') || !any) this.store.put(configStore, { id: 'cursor', seq: cursor });
      this.store.put(configStore, { id: 'error', message: null });
    });
    if (this.active && (!next[this.active.category] || this.config().destination !== this.active.destination)) this.abort?.abort();
    this.updateSubscription();
    return this.view();
  }
  start() {
    this.started = true;
    this.updateSubscription();
  }
  updateSubscription() {
    const settings = this.started && this.notifier.supported && this.config();
    const enabled = !!settings && categories.some(key => settings.categories[key]);
    if (enabled && !this.listening) this.store.events.on('event', this.onEvent);
    if (!enabled && this.listening) this.store.events.off('event', this.onEvent);
    this.listening = enabled;
    if (enabled) this.schedule();
  }
  schedule() {
    if (!this.started) return;
    this.again = true;
    if (!this.working) this.working = Promise.resolve().then(async () => {
      do { this.again = false; await this.drain(); } while (this.again && this.started);
    }).catch(error => {
      if (this.started && (isBusyError(error) || error.code === 'ENGINE_BUSY') && !this.retry) {
        this.retry = setTimeout(() => { this.retry = null; this.schedule(); }, 1000);
      }
    })
      .finally(() => { this.working = null; if (this.again && this.started) this.schedule(); });
  }
  claim() {
    const config = this.config();
    if (!this.notifier.supported || !config || !categories.some(key => config.categories[key])) return null;
    return this.store.transaction(() => {
      this.fence();
      const before = this.store.get(configStore, 'cursor')?.seq ?? this.store.cursor();
      const rows = this.store.db.prepare('SELECT seq,type,entity_id,goal_id,body FROM events WHERE seq>? AND type IN (' + marks +
        ') ORDER BY seq LIMIT 64').all(before, ...reminderEventTypes);
      for (const row of rows) {
        const notice = reminderFor(this.company, row, key => config.categories[key] && row.seq > config.since[key]);
        if (!notice || this.store.get(receipts, notice.key)) continue;
        // Reserve before OS I/O. Replaying after a crash must never show a second notice.
        this.store.put(receipts, { id: notice.key, seq: row.seq });
        this.store.put(configStore, { id: 'cursor', seq: row.seq });
        return { ...notice, seq: row.seq, destination: config.destination };
      }
      const seq = rows.length === 64 ? rows.at(-1).seq : this.store.cursor();
      if (seq > before) this.store.put(configStore, { id: 'cursor', seq });
      return rows.length === 64 ? { more: true } : null;
    });
  }
  async drain() {
    while (this.started) {
      const notice = this.claim();
      if (!notice) return;
      if (notice.more) { await new Promise(resolve => setImmediate(resolve)); continue; }
      const controller = new AbortController();
      this.abort = controller; this.active = notice;
      try {
        if (!await this.notifier.show(notice.message, controller.signal) || controller.signal.aborted || !this.started) continue;
        const handoff = this.store.transaction(() => {
          this.fence();
          const config = this.config();
          if (!config?.categories[notice.category] || config.since[notice.category] >= notice.seq) return null;
          return this.store.put(clicks, { id: randomUUID(), target: notice.target, desktop: config.destination === 'desktop' });
        });
        if (handoff) {
          this.wake.emit('change');
          if (handoff.desktop) await this.notifier.open('dsh://open');
          else {
            const url = localUrl(this.webOrigin());
            url.pathname = notice.destination;
            url.searchParams.set('acmsReminder', handoff.id);
            await this.notifier.open(url.href);
          }
        }
      } catch {
        if (this.started && !controller.signal.aborted) this.store.transaction(() => {
          this.fence();
          this.store.put(configStore, { id: 'error', message: '提醒或工作台未能打开。请核对 Windows 通知设置和本机工作台。' });
        });
      } finally { this.abort = null; this.active = null; }
    }
  }
  target(clickId) {
    const click = this.store.get(clicks, clickId);
    if (!click) return null;
    const goal = this.store.get('goals', click.target.goalId);
    if (!goal || goal.status === 'deleted') return null;
    const task = click.target.taskId && this.store.get('tasks', click.target.taskId);
    return { id: click.id, target: task?.goalId === goal.id && task.status !== 'deleted' ? click.target : { goalId: goal.id } };
  }
  pending(desktop = true) {
    const row = this.store.db.prepare("SELECT id FROM entities WHERE collection=? AND json_extract(body,'$.desktop')=? AND json_extract(body,'$.opened') IS NULL ORDER BY rowid LIMIT 1").get(clicks, desktop ? 1 : 0);
    return row?.id ?? null;
  }
  async watch(signal) {
    if (!this.pending() && this.started && !signal?.aborted) await new Promise(resolve => {
      const done = () => { clearTimeout(timer); this.wake.off('change', done); signal?.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, 20000);
      this.wake.once('change', done); signal?.addEventListener('abort', done, { once: true });
    });
    return this.started ? this.pending() : null;
  }
  acknowledge(id) {
    this.store.transaction(() => {
      const click = this.store.get(clicks, id);
      if (click && !click.opened) this.store.put(clicks, { ...click, opened: true });
    });
  }
  async close() {
    this.started = false;
    clearTimeout(this.retry);
    this.updateSubscription();
    this.wake.emit('change');
    this.abort?.abort();
    await this.working;
  }
}
