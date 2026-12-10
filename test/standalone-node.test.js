import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { promises as fs, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../src/core/util.js';
import { openInstallation } from '../src/standalone/config.js';
import { factFor } from '../src/standalone/protocol.js';
import { until } from './helpers.js';

const cli = fileURLToPath(new URL('../scripts/acms-standalone.mjs', import.meta.url));
const fixtureNode = fileURLToPath(new URL('./standalone-node-process.mjs', import.meta.url));

test('standalone host and local node verify work, cancel safely, and recover across node and host loss', { timeout: 120000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acms-standalone-'));
  const projectRoot = path.join(root, 'project'), configFile = path.join(root, 'settings.json');
  const dataDir = path.join(root, 'data'), inputFile = 'evidence.bin', bytes = Buffer.from([0,255,22,34,0]);
  await fs.mkdir(projectRoot);
  await fs.writeFile(path.join(projectRoot, inputFile), bytes);
  await fs.writeFile(configFile, JSON.stringify({ dataDir, projectRoot, inputFile }));
  const processes = new Set();
  let context;
  t.after(async () => {
    await Promise.all([...processes].map(async p => { p.child.kill('SIGKILL'); await p.done; }));
    context?.store.close();
    const canonical = await fs.realpath(root), temp = await fs.realpath(os.tmpdir());
    assert.equal(path.dirname(canonical), temp); assert.ok(path.basename(root).startsWith('acms-standalone-'));
    await fs.rm(canonical, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  function launch(mode, gate = false) {
    const args = gate ? [fixtureNode, configFile] : [cli, mode, '--config', configFile];
    const child = spawn(process.execPath, args, { stdio: ['ignore','pipe','pipe', ...(gate ? ['ipc'] : [])], windowsHide: true });
    const p = { child, out: '', err: '', claims: [] };
    p.done = new Promise((resolve, reject) => {
      child.once('error', reject); child.once('close', code => { processes.delete(p); resolve(code); });
    });
    child.stdout.on('data', chunk => { p.out += chunk; }); child.stderr.on('data', chunk => { p.err += chunk; });
    child.on('message', msg => p.claims.push(msg));
    processes.add(p); return p;
  }
  async function once(mode) {
    const p = launch(mode); assert.equal(await p.done, 0, p.err);
    return p.out.trim() ? JSON.parse(p.out) : null;
  }
  const installation = await once('init');
  assert.deepEqual(await once('init'), installation);
  const token = (await fs.readFile(installation.credentialFile, 'utf8')).trim();
  context = openInstallation(configFile);
  const { store } = context;
  const wait = (check, detail) => until(check, 18000, () => ({ detail, attempts: store.list('attempts').map(a => [a.kind,a.status,a.feedback,a.summary]),
    tasks: store.list('tasks').map(task => [task.kind,task.status,task.blocker]), processes: [...processes].map(p => [p.out,p.err]) }));
  const ready = async (mode, gate = false) => {
    const p = launch(mode, gate); await wait(() => { if (p.child.exitCode != null) throw new Error(p.err); return p.out.includes('"ready"'); }, mode); return p;
  };
  const kill = async p => { p.child.kill('SIGKILL'); await p.done; };
  let host = await ready('host'), node = await ready('node');
  const second = launch('node'); assert.notEqual(await second.done, 0); assert.match(second.err, /already holds/);
  const otherHost = launch('host'); assert.notEqual(await otherHost.done, 0);
  const api = async (endpoint, body) => {
    const { baseUrl } = JSON.parse(await fs.readFile(installation.discoveryFile, 'utf8'));
    const response = await fetch(baseUrl + endpoint, { method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const parsed = await response.json(); assert.equal(response.ok, true, JSON.stringify(parsed)); return parsed.value;
  };
  const submit = async () => (await api('/bridge/events', { eventId: randomUUID(), ruleId: installation.ruleId, type: 'workspace.file-sha256',
    title: 'Hash the registered input', description: 'Verify its isolated bytes' })).goalId;
  const goal = id => store.require('goals', id);
  const work = id => store.tasksForGoal(id).find(task => task.kind === 'work');
  const jobsFor = id => store.list('standaloneJobs').filter(job => job.contract.goalId === id && job.contract.execution.kind === 'work');
  const first = await submit();
  await wait(() => goal(first).status === 'succeeded', 'normal');
  const [initial] = jobsFor(first);
  const hash = createHash('sha256').update(bytes).digest('hex');
  assert.equal(initial.receipt.sha256, hash); assert.match(work(first).summary, new RegExp(hash));
  const [artifact] = store.list('artifacts'); assert.deepEqual(await fs.readFile(artifact.blob), bytes);
  assert.ok(path.relative(await fs.realpath(dataDir), await fs.realpath(work(first).workspace.path)).startsWith('workspaces' + path.sep));
  const attempt = store.require('attempts', initial.id);
  assert.equal(factFor(context, { ...attempt, contextKey: 'wrong' }).status, 'unknown');
  assert.equal(factFor(context, { ...attempt, nodeJobKey: 'wrong' }).status, 'unknown');
  // A local owner can manage scoped human access without a DSH owner panel.
  const inputPath = path.join(root, 'member-request.json');
  async function members(input) {
    if (input) await fs.writeFile(inputPath, JSON.stringify({ requestId: randomUUID(), ...input }));
    const args = [cli, 'members', '--config', configFile, ...(input ? ['--input', inputPath] : [])];
    const result = spawnSync(process.execPath, args, { encoding:'utf8', windowsHide:true });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const invitation = await members({action:'invite',name:'文件核验成员',grants:[{projectId:installation.projectId,permissions:['operate']}]});
  const {baseUrl: agentUrl} = JSON.parse(await fs.readFile(installation.discoveryFile, 'utf8'));
  const memberUrl = new URL('/members/api', agentUrl);
  const post = (body, session) => fetch(memberUrl, {method:'POST',headers:{'content-type':'application/json',
    ...(session && {authorization:'Bearer ' + session})},body:JSON.stringify(body)});
  const credentials = await (await post({action:'accept',key:invitation.invite})).json();
  const create = await post({action:'command',name:'goal.create',requestId:randomUUID(),args:{
    projectId:installation.projectId,title:'核验成员文件',description:'核验已配置的项目输入',acceptance:'归档和 SHA-256 一致'}}, credentials.session);
  assert.equal(create.status, 200);
  const created = await create.json();
  await wait(() => goal(created.id).status === 'succeeded', 'member goal uses the installed node workflow');
  assert.equal(jobsFor(created.id)[0].receipt.sha256, hash);
  const directory = await members();
  const member = directory.members.find(m => m.id === invitation.member.id);
  await members({ action:'remove',memberId:member.id,revision:member.revision });
  assert.equal((await fetch(memberUrl,{headers:{authorization:'Bearer '+credentials.session}})).status, 401);
  await fs.unlink(path.join(projectRoot, inputFile));
  const missing = await submit();
  await wait(() => work(missing)?.status === 'blocked', 'missing input requires an operator');
  const question = store.list('interactions').find(i => i.taskId === work(missing).id && i.status === 'pending');
  const repaired = Buffer.from('restored isolated bytes');
  await fs.writeFile(path.join(work(missing).workspace.path, inputFile), repaired);
  await api('/interactions/' + question.id + '/answer', { requestId: randomUUID(), expectedRevision: question.revision, answer: 'Restored the pinned input' });
  await wait(() => goal(missing).status === 'succeeded', 'operator reply resumes the same workspace');
  assert.equal(jobsFor(missing).at(-1).receipt.sha256, createHash('sha256').update(repaired).digest('hex'));
  await assert.rejects(fs.access(path.join(projectRoot, inputFile)), { code: 'ENOENT' });
  await fs.writeFile(path.join(projectRoot, inputFile), bytes);
  await once('stop-node'); assert.equal(await node.done, 0);
  node = await ready('node', true);
  const cancel = async id => api('/goals/' + id + '/cancel', { requestId: randomUUID(), expectedRevision: goal(id).revision, reason: 'Stop this verification' });
  const secondGoal = await submit();
  await wait(() => node.claims.length === 1, 'claim before cancel');
  await cancel(secondGoal); node.child.send('release');
  await wait(() => work(secondGoal).status === 'cancelled' && !store.require('attempts', jobsFor(secondGoal)[0].id).cleanupPending, 'cancelled');
  assert.equal(jobsFor(secondGoal).length, 1); assert.equal(jobsFor(secondGoal)[0].receipt.status, 'stopped');
  const interrupted = await submit();
  await wait(() => node.claims.length === 2, 'claim before disconnect');
  const [claimed] = jobsFor(interrupted);
  await kill(node);
  await wait(() => work(interrupted).status === 'reconciling', 'disconnect holds occupied slot');
  assert.equal(store.require('attempts', claimed.id).cleanupPending, true);
  await kill(host); host = await ready('host');
  assert.equal(jobsFor(interrupted).length, 1); assert.equal(store.require('attempts', claimed.id).cleanupPending, true);
  await cancel(interrupted);
  node = await ready('node', true);
  await wait(() => work(interrupted).status === 'cancelled', 'reconnected node proves cleanup');
  assert.equal(jobsFor(interrupted).length, 1); assert.equal(store.require('standaloneJobs', claimed.id).receipt.runKey, claimed.key);
  assert.equal(store.require('attempts', claimed.id).cleanupPending, false);
  const completedWhileOffline = await submit();
  await wait(() => node.claims.length === 1, 'claim before host loss');
  await kill(host); node.child.send('release');
  await wait(() => jobsFor(completedWhileOffline)[0].status === 'completed', 'node committed exact result without the host');
  host = await ready('host');
  await wait(() => goal(completedWhileOffline).status === 'succeeded', 'host recovered the matching terminal result');
  assert.equal(jobsFor(completedWhileOffline).length, 1);
  const failedClose = await submit();
  await wait(() => node.claims.length === 2, 'claim before file-close failure');
  node.child.send('fail-close');
  assert.notEqual(await node.done, 0);
  await wait(() => work(failedClose).status === 'reconciling', 'failed file close retains occupancy');
  assert.equal(jobsFor(failedClose)[0].receipt, undefined);
  await cancel(failedClose);
  node = await ready('node');
  await wait(() => work(failedClose).status === 'cancelled', 'exclusive replacement proves the old node stopped');
  assert.equal(jobsFor(failedClose).length, 1);
  assert.deepEqual(await fs.readFile(path.join(projectRoot, inputFile)), bytes);
  await once('stop-node'); assert.equal(await node.done, 0);
  await once('stop-host'); assert.equal(await host.done, 0);
  await assert.rejects(fs.access(installation.discoveryFile), { code: 'ENOENT' });
});

test('init recovers only its own interrupted database and token on a long project path', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acms-standalone-init-'));
  t.after(async () => {
    const dir = await fs.realpath(root);
    assert.equal(path.dirname(dir), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('acms-standalone-init-'));
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const projectRoot = path.join(root, 'p'.repeat(201)), dataDir = path.join(root, 'data'), config = path.join(root, 'config.json');
  await fs.mkdir(projectRoot);
  const settings = { projectRoot, dataDir, inputFile: 'input.bin' };
  await fs.writeFile(config, JSON.stringify(settings));
  // Kill the actual CLI after its credential is flushed but before its company transaction commits.
  const interrupt = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { pathToFileURL } from 'node:url';
    const write = fs.writeFileSync;
    fs.writeFileSync = (...args) => {
      write(...args);
      if (String(args[0]).endsWith('operator.token')) process.exit(91);
    };
    syncBuiltinESMExports();
    const [cli, config] = process.argv.slice(1);
    process.argv = [process.execPath, cli, 'init', '--config', config];
    await import(pathToFileURL(cli));
  `;
  const crash = () => spawnSync(process.execPath, ['--input-type=module', '--eval', interrupt, cli, config], { encoding: 'utf8', windowsHide: true });
  const init = () => spawnSync(process.execPath, [cli, 'init', '--config', config], { encoding: 'utf8', windowsHide: true });
  const interrupted = crash();
  assert.equal(interrupted.status, 91, interrupted.stderr);
  const [marker] = (await fs.readdir(dataDir)).filter(name => name.startsWith('.acms-init-v1-'));
  const candidate = await fs.readFile(path.join(dataDir, marker, 'operator.token'));
  const result = init();
  assert.equal(result.status, 0, result.stderr);
  const { projectId, credentialFile } = JSON.parse(result.stdout);
  assert.ok(!candidate.equals(await fs.readFile(credentialFile)), 'Uncommitted credential was not replaced');
  const live = openInstallation(config);
  try {
    assert.equal(live.store.require('projects', projectId).repoRoot, await fs.realpath(projectRoot));
    assert.equal(live.store.list('agentCredentials').length, 1);
    assert.equal(live.store.list('projects').length, 1);
    assert.equal(JSON.parse(init().stdout).credentialFile, credentialFile);
  } finally { live.store.close(); }
  const otherData = path.join(root, 'second');
  await fs.writeFile(config, JSON.stringify({ ...settings, dataDir: otherData }));
  assert.equal(crash().status, 91);
  const db = path.join(otherData, 'company.db');
  await fs.rename(db, path.join(otherData, 'own-interrupted.db'));
  const unrelated = Buffer.from('unrelated existing file; preserve exactly');
  await fs.writeFile(db, unrelated);
  assert.notEqual(init().status, 0);
  assert.deepEqual(await fs.readFile(db), unrelated);
});

test('equivalent directory spellings retain the same standalone identity and fixed input', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'acms-standalone-paths-')));
  t.after(async () => {
    assert.equal(path.dirname(root), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('acms-standalone-paths-'));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const projectRoot = path.join(root, 'project'), dataDir = path.join(root, 'data');
  await fs.mkdir(projectRoot);
  let alias;
  if (process.platform === 'win32') {
    const probe = spawnSync('cmd.exe', ['/d', '/c', 'for %I in (.) do @echo %~sI'], { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.equal(probe.status, 0, probe.stderr);
    const short = probe.stdout.trim();
    // Some Windows volumes disable 8.3 name creation. The old resolver preserved casing there as well.
    alias = /~\d/.test(short) ? short : root.toUpperCase();
  } else {
    alias = path.join(root, 'alias');
    await fs.symlink(root, alias);
  }
  const config = path.join(root, 'config.json');
  const settings = { dataDir: path.join(alias, 'data'), projectRoot: path.join(alias, 'project'), inputFile: 'input.bin' };
  const write = value => fs.writeFile(config, JSON.stringify(value));
  await write({ ...settings, projectRoot, dataDir: path.join(alias, 'project', 'unexpected') });
  assert.throws(() => openInstallation(config, true), /separate project and private data/);
  await assert.rejects(fs.access(path.join(projectRoot, 'unexpected')), { code: 'ENOENT' });
  await write(settings);
  const created = openInstallation(config, true);
  const { installation } = created;
  const saved = { ...created.config, projectRoot: realpathSync(settings.projectRoot), dataDir: realpathSync(settings.dataDir) };
  try {
    const project = created.store.require('projects', installation.projectId);
    assert.equal(project.repoRoot, projectRoot);
    assert.equal(created.config.dataDir, dataDir);
    if (process.platform === 'win32') {
      // Previous releases persisted these exact spellings in the project, config hash, and credential path.
      assert.notEqual(saved.dataDir, dataDir);
      created.store.transaction(() => {
        created.store.put('projects', { ...project, repoRoot: saved.projectRoot }, project.revision);
        created.store.put('standaloneConfig', { ...installation, configHash: digest(saved),
          tokenFile: path.join(saved.dataDir, path.relative(dataDir, installation.tokenFile)) }, installation.revision);
      });
    }
  } finally { created.store.close(); }
  for (const paths of [settings, { ...settings, projectRoot, dataDir }]) {
    await write(paths);
    const opened = openInstallation(config);
    try {
      assert.deepEqual(opened.config, saved);
      assert.equal(opened.installation.credentialId, installation.credentialId);
      assert.equal(await fs.realpath(opened.installation.tokenFile), installation.tokenFile);
    } finally { opened.store.close(); }
  }
  await write({ ...settings, inputFile: 'different.bin' });
  assert.throws(() => openInstallation(config), /Config does not match/);
});
