import { api } from './api.js';

let change;
let pending = null;
export function listenReminderTarget(open) {
  change ??= new EventTarget();
  const consume = () => { if (pending) open(pending.target, pending.applied); };
  change.addEventListener('open', consume); consume();
  return () => change.removeEventListener('open', consume);
}
export function currentWorkbench(location = globalThis.location) {
  if (location.protocol === 'dsh-app:' && location.hostname === 'app') return 'desktop';
  if (['http:', 'https:'].includes(location.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname))
    return location.origin + location.pathname;
  return null;
}

export function connectReminderNavigation(ctx, { location = globalThis.location, history = globalThis.history, transport = api } = {}) {
  const controller = new AbortController(), signal = controller.signal;
  const url = new URL(location.href), id = url.searchParams.get('acmsReminder');
  const desktop = currentWorkbench(location) === 'desktop';
  function arrive(notice) {
    return new Promise((resolve, reject) => {
      const finish = applied => {
        if (pending === entry) pending = null;
        signal.removeEventListener('abort', abort);
        if (applied) resolve(); else reject(signal.reason);
      };
      const abort = () => finish(false);
      const entry = { target: notice.target, applied: () => finish(true) };
      pending = entry; signal.addEventListener('abort', abort, { once: true });
      change?.dispatchEvent(new Event('open'));
    });
  }
  async function open(noticeId) {
    const { notice } = await transport.reminders({ open: noticeId }, signal);
    if (signal.aborted) return;
    if (notice) {
      ctx.layout?.selectPanel('acms');
      await arrive(notice);
    }
    await transport.reminderAction({ action: 'opened', id: noticeId }, signal);
  }
  (async () => {
    let initial = id && /^[a-f0-9-]{36}$/.test(id) ? id : null;
    let landing = !desktop && !initial;
    while ((initial || landing || desktop) && !signal.aborted) {
      try {
        if (landing) {
          initial = (await transport.reminders({ landing: 1 }, signal)).id;
          landing = false;
        } else if (initial) {
          await open(initial);
          if (!signal.aborted) { url.searchParams.delete('acmsReminder'); history.replaceState(history.state, '', url); }
          initial = null;
        } else {
          const response = await transport.reminders({ watch: 1 }, signal);
          if (response.id && !signal.aborted) await open(response.id);
        }
      } catch {
        if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 2500));
      }
    }
  })().catch(() => {});
  return () => controller.abort();
}
