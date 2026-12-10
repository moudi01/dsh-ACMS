import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { manageMembers, memberDirectory } from '../src/core/project-members.js';
import { openInstallation } from '../src/standalone/config.js';
import { runHost } from '../src/standalone/host.js';
import { runNode } from '../src/standalone/node.js';

const [command, option, filename, ...extra] = process.argv.slice(2);
const commands = ['init', 'host', 'node', 'stop-host', 'stop-node', 'members'];
let context;
try {
  const memberInput = command === 'members' && extra.length === 2 && extra[0] === '--input' && path.isAbsolute(extra[1]);
  if (!commands.includes(command) || option !== '--config' || !filename || (extra.length && !memberInput)) {
    throw new Error('Usage: node scripts/acms-standalone.mjs <init|host|node|stop-host|stop-node|members> --config <absolute-config.json> [--input <absolute-member-request.json>]');
  }
  context = openInstallation(filename, command === 'init');
  const { config, installation, store } = context;
  if (command === 'init') {
    console.log(JSON.stringify({ projectId: installation.projectId, templateId: installation.templateId, ruleId: installation.ruleId,
      credentialFile: installation.tokenFile, discoveryFile: path.join(config.dataDir, 'agent-api.json') }));
  } else if (command === 'members') {
    const result = memberInput ? manageMembers(store, JSON.parse(await readFile(extra[1], 'utf8'))) : { members: memberDirectory(store) };
    console.log(JSON.stringify(result));
  } else if (command.startsWith('stop-')) {
    const service = command.slice(5);
    store.transaction(() => {
      const current = store.get('standaloneServices', service);
      if (current) store.put('standaloneServices', { ...current, stopRequested: current.sessionId });
    });
  } else {
    const abort = new AbortController();
    for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => abort.abort());
    const onReady = info => console.log(JSON.stringify({ ready: command, nodeId: config.nodeId, ...info }));
    await (command === 'host' ? runHost : runNode)(context, { signal: abort.signal, onReady });
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { context?.store.close(); }
