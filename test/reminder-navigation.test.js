import assert from 'node:assert/strict';
import test from 'node:test';
import { connectReminderNavigation, listenReminderTarget } from '../src/client/reminder-navigation.js';
import { until } from './helpers.js';

test('persisted clicks survive delayed panel registration, and a second desktop target waits for the first panel render', async t => {
  const ids = ['first','second'];
  const target = { first: { goalId: 'one', taskId: 'task-one' }, second: { goalId: 'two' } };
  const seen = [], confirmed = [];
  let registrations = 0;
  const ctx = { layout: { selectPanel(id) {
    assert.equal(id, 'acms');
    if (++registrations === 1) throw Error('main panel not registered yet');
  } } };
  const transport = {
    async reminders(query, signal) {
      if (query.open) return { notice: { id: query.open, target: target[query.open] } };
      if (ids.length) return { id: ids[0] };
      return new Promise(resolve => signal.addEventListener('abort', () => resolve({ id: null }), { once: true }));
    },
    async reminderAction({ id }) { confirmed.push(id); ids.shift(); },
  };
  const stop = connectReminderNavigation(ctx, { location: new URL('dsh-app://app/'), transport }); t.after(stop);
  await until(() => registrations > 1);
  assert.deepEqual(confirmed, []);
  const stopPanel = listenReminderTarget((item, applied) => seen.push({ item, applied }));
  t.after(stopPanel);
  assert.deepEqual(seen[0].item, target.first);
  assert.deepEqual(confirmed, []);
  seen[0].applied();
  await until(() => seen.length === 2);
  assert.deepEqual(confirmed, ['first']); assert.deepEqual(seen[1].item, target.second);
  seen[1].applied(); await until(() => confirmed.length === 2);
});
