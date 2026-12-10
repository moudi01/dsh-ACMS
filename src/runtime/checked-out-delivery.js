import { lstatSync } from 'node:fs';
import path from 'node:path';
import { assert } from '../core/util.js';

const outputLimit = 4 * 1024 * 1024;
const dirty = '项目索引或工作副本已有改动。请先保留本地改动并核对当前分支。';
const blockedOperations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START', 'sequencer', 'rebase-merge', 'rebase-apply'];

async function checkedGit(invoke, root, args, failure = dirty) {
  const result = await invoke('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], root, { maxOutput: outputLimit });
  assert(result.code === 0 && !result.timedOut, 'TARGET_CHANGED', failure);
  assert(result.stdout.length < outputLimit, 'CHANGE_LIMIT', '项目路径清单超出核对范围。');
  return result.stdout;
}

export async function verifyCheckedOutDelivery(target, invoke) {
  const { targetRoot, targetGitPaths, basisRef, basisHead } = target;
  const git = (args, failure) => checkedGit(invoke, targetRoot, args, failure);
  const wrongBranch = '请在已授权的项目工作副本中检出所选分支，再重新预览。';
  assert((await git(['symbolic-ref', '--no-recurse', '--quiet', 'HEAD'], wrongBranch)).trim() === basisRef, 'TARGET_CHANGED', wrongBranch);
  const entries = (await git(['worktree', 'list', '--porcelain', '-z'])).split('\0');
  assert(entries.filter(field => field === 'branch ' + basisRef).length === 1, 'TARGET_CHANGED', '所选分支同时出现在多个工作副本中。');
  assert(!blockedOperations.some(name => lstatSync(path.join(targetGitPaths.gitDir, name), { throwIfNoEntry: false })),
    'TARGET_CHANGED', '请先完成项目工作副本中正在进行的 Git 操作。');
  const tracked = await git(['ls-files', '-v', '-z']);
  assert(!tracked.split('\0').some(entry => /^[a-zS] /.test(entry)), 'TARGET_CHANGED', '索引含 assume-unchanged 或 skip-worktree 路径，无法核对完整工作副本。');
  await git(['diff-index', '--cached', '--quiet', '--ignore-submodules=none', basisHead, '--']);
  await git(['diff-files', '--quiet', '--ignore-submodules=none', '--']);
  assert((await git(['rev-parse', '--verify', 'HEAD'])).trim() === basisHead, 'TARGET_CHANGED', '项目 HEAD 已变化，请重新核对。');
}

function pathParts(name) {
  const normalized = name.replace(/\/$/, '').normalize('NFC');
  const parts = (process.platform === 'win32' || process.platform === 'darwin' ? normalized.toLowerCase() : normalized).split('/');
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}

// Git's two-tree checkout can overwrite ignored files. The same paths can
// also be left untracked if a checkout stops before publishing its index.
export async function verifyCheckoutPaths(target, invoke) {
  const { targetRoot, basisHead, integratedCommit } = target;
  const git = (args, failure) => checkedGit(invoke, targetRoot, args, failure);
  const changes = await git(['diff-tree', '-r', '--no-commit-id', '--no-renames', '--name-only', '-z', basisHead, integratedCommit, '--']);
  const changed = new Set(), ancestors = new Set();
  for (const name of changes.split('\0').filter(Boolean)) {
    const parts = pathParts(name);
    changed.add(parts.at(-1));
    for (const part of parts) ancestors.add(part);
  }
  const collision = '候选路径与项目中已有的未跟踪或忽略文件重叠，请先保留本地文件。';
  const others = await git(['ls-files', '--others', '--directory', '-z']);
  for (const name of others.split('\0').filter(Boolean)) {
    const parts = pathParts(name);
    assert(!parts.some(part => changed.has(part)), 'TARGET_CHANGED', collision);
    if (!ancestors.has(parts.at(-1))) continue;
    assert(name.endsWith('/'), 'TARGET_CHANGED', collision);
    const children = await git(['--literal-pathspecs', 'ls-files', '--others', '-z', '--', name]);
    for (const child of children.split('\0').filter(Boolean)) {
      const childParts = pathParts(child);
      assert(!ancestors.has(childParts.at(-1)) && !childParts.some(part => changed.has(part)), 'TARGET_CHANGED', collision);
    }
  }
}

export async function updateCheckedOutDelivery(target, invoke) {
  await verifyCheckedOutDelivery(target, invoke);
  await verifyCheckoutPaths(target, invoke);
  await checkedGit(invoke, target.targetRoot, ['read-tree', '--no-recurse-submodules', '-u', '-m', target.basisHead, target.integratedCommit],
    '无法同步候选到项目索引和工作副本，请核对本地文件。');
}
