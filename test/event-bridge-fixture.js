import { randomUUID } from 'node:crypto';
import { OWNER } from '../src/core/util.js';
import { EventDeliveries } from '../src/host/event-bridge.js';

// Exercise owner authorization, the durable event cursor and the exact wire payload.
export function captureGoalEvents(company, goal, categories) {
  const command = (name, args) => company.command(OWNER, randomUUID(), name, args);
  const { credential } = command('agentCredential.create', { name: 'Fixture receiver', commands: ['events.read'],
    projectIds: [goal.projectId], goalIds: [goal.id] });
  command('eventSubscription.save', { credentialId: credential.id, goalId: goal.id,
    receiverUrl: 'http://127.0.0.1/fixture', categories });
  const messages = [];
  const worker = new EventDeliveries(company.store, { transport: async (_url, request) => {
    messages.push(JSON.parse(request.body));
    return new Response(null, { status: 204 });
  } });
  return { messages, tick: () => worker.tick(), close: () => worker.close() };
}
