import path from 'node:path';
import { promises as fs } from 'node:fs';
import { openInstallation } from '../src/standalone/config.js';
import { runNode } from '../src/standalone/node.js';

const context = openInstallation(process.argv[2]);
// Stall an actual file open after durable claim so the test can kill or cancel the process in-flight.
const open = fs.open.bind(fs);
fs.open = async (file, ...args) => {
  if (path.basename(file) === context.config.inputFile) {
    const released = new Promise(resolve => process.once('message', resolve));
    process.send('reading');
    const operation = await released;
    const handle = await open(file, ...args);
    if (operation === 'fail-close') handle.close = async () => { throw new Error('Injected close failure'); };
    return handle;
  }
  return open(file, ...args);
};
try {
  await runNode(context, { onReady: () => console.log(JSON.stringify({ ready: 'node' })) });
} finally { context.store.close(); process.disconnect(); }
