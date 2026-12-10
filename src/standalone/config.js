import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { closeSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Store } from '../core/store.js';
import { Company } from '../core/domain.js';
import { AcmsError, assert, digest, OWNER } from '../core/util.js';

export const capability = 'workspace.file-sha256';
const supported = ['win32', 'linux'];
const relativeTo = (root, candidate) => {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
};

// Resolve existing ancestors before creating anything, including an 8.3 spelling of an ancestor.
function prospectivePath(value) {
  try { return realpathSync.native(value); }
  catch (error) {
    const parent = path.dirname(value);
    if (error.code !== 'ENOENT' || parent === value) throw error;
    return path.join(prospectivePath(parent), path.basename(value));
  }
}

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
  const projectRoot = realpathSync.native(input.projectRoot), destination = prospectivePath(path.resolve(input.dataDir));
  assert(lstatSync(projectRoot).isDirectory() && !relativeTo(projectRoot, destination) && !relativeTo(destination, projectRoot),
    'CONFIG', 'Use separate project and private data directories.');
  assert(projectRoot.length <= 4096, 'CONFIG', 'Project path exceeds the project contract limit.');
  if (initialize) mkdirSync(destination, { mode: 0o700, recursive: true });
  const dataDir = realpathSync.native(input.dataDir), directory = lstatSync(dataDir);
  assert(directory.isDirectory() && !relativeTo(dataDir, projectRoot) && !relativeTo(projectRoot, dataDir), 'CONFIG', 'Project and data directories must be separate.');
  if (process.platform === 'linux') assert((directory.mode & 0o077) === 0 && directory.uid === process.getuid(), 'CONFIG', 'Use a private data directory owned by this user (0700).');
  const config = { dataDir, projectRoot, inputFile: input.inputFile, nodeId };
  const filename = path.join(dataDir, 'company.db');
  let marker = initializationMarker(dataDir);
  if (process.platform === 'win32' && !stat(marker)) {
    const legacy = initializationMarker(realpathSync(input.dataDir));
    if (stat(legacy)?.isDirectory()) marker = legacy;
  }
  const anchor = stat(path.join(marker, 'database.anchor')), dbFile = stat(filename);
  if (anchor && dbFile) assert(sameFile(anchor, dbFile), 'CONFIG', 'The database no longer matches its initialization identity.');
  if (!initialized(filename)) {
    assert(initialize, 'CONFIG', 'Initialize the standalone installation first.');
    initializeDatabase(config, filename, marker);
  }
  const store = new Store(filename, { requireWorktreeReady: true });
  try {
    const installation = store.require('standaloneConfig', 'installation');
    if (installation.configHash === digest(config)) return { config, store, installation };
    // Older Windows hosts hashed and persisted the spelling returned by non-native realpathSync.
    // Keep its original workspace paths and token, but independently verify both physical roots and the full old hash.
    if (process.platform === 'win32') {
      const tokenDir = path.dirname(installation.tokenFile);
      const journaled = path.basename(installation.tokenFile) === 'operator.token' && /^\.acms-init-v1-[0-9a-f]{32}$/.test(path.basename(tokenDir));
      const savedData = journaled ? path.dirname(tokenDir) : tokenDir;
      const saved = { ...config, dataDir: savedData, projectRoot: store.require('projects', installation.projectId).repoRoot };
      if (installation.configHash === digest(saved) && realpathSync.native(savedData) === dataDir &&
          realpathSync.native(saved.projectRoot) === projectRoot) return { config: saved, store, installation };
    }
    throw new AcmsError('CONFIG', 'Config does not match this installation.');
  } catch (error) { store.close(); throw error; }
}

const stat = file => lstatSync(file, { bigint: true, throwIfNoEntry: false });

function initializationMarker(dataDir) {
  const dir = stat(dataDir);
  const name = '.acms-init-v1-' + digest([dataDir, String(dir.dev), String(dir.ino)]).slice(0, 32);
  return path.join(dataDir, name);
}

function sameFile(first, second) {
  return first?.isFile() && second?.isFile() && first.dev === second.dev && first.ino === second.ino;
}

// Both names refer to an inode created exclusively for this initialization. Never open a replacement for writing.
function claimFile(anchor, destination) {
  if (!stat(destination)) {
    const proof = stat(anchor);
    if (!proof) closeSync(openSync(anchor, 'wx', 0o600));
    else assert(proof.isFile() && proof.nlink === 1n && proof.size === 0n, 'CONFIG', 'Unexpected initialization anchor.');
    linkSync(anchor, destination);
  }
  const file = stat(destination);
  assert(sameFile(stat(anchor), file) && file.nlink === 2n, 'CONFIG', 'The file does not match its initialization identity.');
}

function initialized(filename) {
  const file = stat(filename);
  if (!file) return false;
  assert(file.isFile(), 'CONFIG', 'Expected a regular standalone database file.');
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='entities'").get()) return false;
    return !!db.prepare("SELECT 1 FROM entities WHERE collection='standaloneConfig' AND id='installation'").get();
  } finally { db.close(); }
}

function initializeDatabase(config, filename, marker) {
  const { dataDir, projectRoot } = config;
  const markerName = path.basename(marker);
  if (!stat(marker)) {
    if (!readdirSync(dataDir).length) {
      try { mkdirSync(marker, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    } else assert(stat(marker)?.isDirectory(), 'CONFIG', 'This database is not a standalone installation. Initialize an empty standalone data directory.');
  }
  assert(stat(marker)?.isDirectory(), 'CONFIG', 'Unexpected initialization marker.');
  const guardFile = path.join(marker, 'init.lock');
  const guardStat = stat(guardFile);
  assert(!guardStat || (guardStat.isFile() && guardStat.nlink === 1n && guardStat.size === 0n), 'CONFIG', 'Unexpected initialization lock.');
  const guard = new DatabaseSync(guardFile);
  try {
    guard.exec('PRAGMA busy_timeout=5000; BEGIN EXCLUSIVE');
    if (initialized(filename)) return;
    const allowed = new Set([markerName, 'company.db', 'company.db-wal', 'company.db-shm', 'company.db-journal']);
    assert(readdirSync(dataDir).every(name => allowed.has(name)), 'CONFIG', 'The data directory contains unrelated files.');
    const anchor = path.join(marker, 'database.anchor');
    if (!stat(filename)) assert(readdirSync(dataDir).length === 1, 'CONFIG', 'Database files without a matching database cannot be resumed.');
    claimFile(anchor, filename);
    const tokenAnchor = path.join(marker, 'token.anchor'), tokenFile = path.join(marker, 'operator.token');
    const store = new Store(filename, { requireWorktreeReady: true });
    try {
      assert(!store.db.prepare('SELECT 1 FROM entities LIMIT 1').get(), 'CONFIG', 'Refusing to initialize an existing company.');
      store.transaction(() => {
        const company = new Company(store);
        const command = (name, args) => company.command(OWNER, randomUUID(), name, args);
        command('policy.update', { patch: { allowedProjectRoots: [projectRoot] } });
        const basename = path.basename(projectRoot).trim();
        const name = basename && basename.length <= 200 ? basename : 'Workspace file verification';
        const project = command('project.save', { name, repoRoot: projectRoot, mode: 'copy', checks: [] });
        const template = command('workflow.publish', { name: 'Workspace file SHA-256', phases: [{ id: 'plan', name: 'Plan' }, { id: 'execute', name: 'Verify file' }] });
        const issued = command('agentCredential.create', { name: 'Standalone operator', projectIds: [project.id], commands: ['event.submit', 'status.read', 'events.read', 'interaction.answer', 'goal.cancel', 'goal.pause', 'goal.resume'] });
        const rule = command('eventRule.save', { projectId: project.id, credentialId: issued.credential.id,
          eventType: capability, templateId: template.id, acceptance: 'Deliver the configured project file and its verified SHA-256.' });
        claimFile(tokenAnchor, tokenFile);
        // An interrupted transaction has no live credential. Its private candidate token may be superseded on retry.
        writeFileSync(tokenFile, issued.token + '\n', { mode: 0o600, flush: true });
        store.put('standaloneConfig', { id: 'installation', instanceId: randomUUID(), configHash: digest(config),
          projectId: project.id, templateId: template.id, ruleId: rule.id, credentialId: issued.credential.id, tokenFile });
      });
    } finally { store.close(); }
    unlinkSync(tokenAnchor);
    unlinkSync(anchor);
  } finally { guard.close(); }
}
