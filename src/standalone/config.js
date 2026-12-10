import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Store } from '../core/store.js';
import { Company } from '../core/domain.js';
import { assert, digest, OWNER } from '../core/util.js';

export const capability = 'workspace.file-sha256';
const supported = ['win32', 'linux'];
const relativeTo = (root, candidate) => {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
};

export function openInstallation(configFile, initialize = false) {
  assert(supported.includes(process.platform), 'PLATFORM', 'Standalone supports Linux and Windows.');
  assert(path.isAbsolute(configFile), 'CONFIG', 'Supply an absolute --config path.');
  const input = JSON.parse(readFileSync(configFile, 'utf8'));
  assert(Object.keys(input).every(k => ['dataDir', 'projectRoot', 'inputFile', 'nodeId'].includes(k)), 'CONFIG', 'Unknown standalone config field.');
  assert([input.dataDir, input.projectRoot].every(v => typeof v === 'string' && path.isAbsolute(v)), 'CONFIG', 'dataDir and projectRoot must be absolute paths.');
  assert(typeof input.inputFile === 'string' && /^[a-z0-9][a-z0-9._-]{0,99}$/i.test(input.inputFile) && !input.inputFile.endsWith('.') &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(input.inputFile), 'CONFIG', 'inputFile must be a portable top-level file name.');
  const nodeId = input.nodeId ?? 'local-sha256';
  assert(typeof nodeId === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(nodeId), 'CONFIG', 'Invalid nodeId.');
  const projectRoot = realpathSync(input.projectRoot);
  assert(lstatSync(projectRoot).isDirectory() && !relativeTo(projectRoot, path.resolve(input.dataDir)), 'CONFIG', 'Use separate project and private data directories.');
  if (initialize) mkdirSync(input.dataDir, { mode: 0o700, recursive: true });
  const dataDir = realpathSync(input.dataDir), directory = lstatSync(dataDir);
  assert(directory.isDirectory() && !relativeTo(dataDir, projectRoot) && !relativeTo(projectRoot, dataDir), 'CONFIG', 'Project and data directories must be separate.');
  if (process.platform === 'linux') assert((directory.mode & 0o077) === 0 && directory.uid === process.getuid(), 'CONFIG', 'Use a private data directory owned by this user (0700).');
  const config = { dataDir, projectRoot, inputFile: input.inputFile, nodeId };
  const filename = path.join(dataDir, 'company.db');
  if (!existsSync(filename)) assert(initialize && readdirSync(dataDir).length === 0, 'CONFIG', 'Initialize an empty standalone data directory first.');
  else {
    // A DSH data directory must never be opened by a standalone initializer or scheduler.
    const db = new DatabaseSync(filename, { readOnly: true });
    try { assert(db.prepare("SELECT 1 FROM entities WHERE collection='standaloneConfig' AND id='installation'").get(), 'CONFIG', 'This database is not a standalone installation.'); }
    finally { db.close(); }
  }
  const store = new Store(filename, { requireWorktreeReady: true });
  try {
    let installation = store.get('standaloneConfig', 'installation');
    if (installation) assert(installation.configHash === digest(config), 'CONFIG', 'Config does not match this installation.');
    else {
      assert(initialize, 'CONFIG', 'Initialize the installation first.');
      const company = new Company(store);
      installation = store.transaction(() => {
        const command = (name, args) => company.command(OWNER, randomUUID(), name, args);
        command('policy.update', { patch: { allowedProjectRoots: [projectRoot] } });
        const project = command('project.save', { name: path.basename(projectRoot), repoRoot: projectRoot, mode: 'copy', checks: [] });
        const template = command('workflow.publish', { name: 'Workspace file SHA-256', phases: [{ id: 'plan', name: 'Plan' }, { id: 'execute', name: 'Verify file' }] });
        const issued = command('agentCredential.create', { name: 'Standalone operator', projectIds: [project.id], commands: ['event.submit', 'status.read', 'events.read', 'interaction.answer', 'goal.cancel', 'goal.pause', 'goal.resume'] });
        const rule = command('eventRule.save', { projectId: project.id, credentialId: issued.credential.id,
          eventType: capability, templateId: template.id, acceptance: 'Deliver the configured project file and its verified SHA-256.' });
        const tokenFile = path.join(dataDir, issued.credential.id + '.token');
        writeFileSync(tokenFile, issued.token + '\n', { flag: 'wx', mode: 0o600, flush: true });
        return store.put('standaloneConfig', { id: 'installation', instanceId: randomUUID(), configHash: digest(config),
          projectId: project.id, templateId: template.id, ruleId: rule.id, credentialId: issued.credential.id, tokenFile });
      });
      if (process.platform === 'linux') chmodSync(filename, 0o600);
    }
    return { config, store, installation };
  } catch (error) { store.close(); throw error; }
}
