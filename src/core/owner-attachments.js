import { createHash } from 'node:crypto';
import { assert } from './util.js';
import { attachmentKey, attachmentLimits, validAttachmentName } from './owner-attachment-limits.js';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function mergeAttachments(...lists) {
  const current = new Map();
  for (const list of lists) for (const ref of list ?? []) current.set(attachmentKey(ref.name), ref);
  return [...current.values()];
}

export function saveOwnerAttachments(store, actor, files, source) {
  if (files === undefined) return [];
  assert(actor.kind === 'owner', 'OWNER_REQUIRED', '只有所有者可以提交附件。');
  assert(Array.isArray(files) && files.length <= attachmentLimits.count, 'ATTACHMENT_LIMIT', '每次最多提交 8 个附件。');
  const keys = new Set();
  let total = 0;
  return files.map(file => {
    assert(validAttachmentName(file?.name), 'ATTACHMENT_NAME', '附件需要有效的文件名。');
    const key = attachmentKey(file.name);
    assert(!keys.has(key), 'ATTACHMENT_NAME', '一次提交中不能有同名附件。');
    keys.add(key);
    assert(Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= attachmentLimits.fileBytes,
      'ATTACHMENT_LIMIT', '单个附件最大 2 MiB。');
    total += file.bytes;
    assert(total <= attachmentLimits.totalBytes, 'ATTACHMENT_LIMIT', '每次附件总量最大 4 MiB。');
    assert(typeof file.base64 === 'string' && file.base64.length === Math.ceil(file.bytes / 3) * 4 &&
      typeof file.sha256 === 'string' && /^[0-9a-f]{64}$/.test(file.sha256), 'ATTACHMENT_CONTENT', '附件缺少完整字节或 SHA-256 版本。');
    const bytes = Buffer.from(file.base64, 'base64');
    assert(bytes.length === file.bytes && bytes.toString('base64') === file.base64 && sha256(bytes) === file.sha256,
      'ATTACHMENT_CONTENT', '附件内容与选择的版本不符，请重新选择此文件。');
    // Resubmitting a verified version can restore a missing or damaged stored copy.
    store.db.prepare(`INSERT INTO owner_attachment_blobs(sha256,contents) VALUES(?,?)
      ON CONFLICT(sha256) DO UPDATE SET contents=excluded.contents WHERE contents != excluded.contents`).run(file.sha256, bytes);
    return { name: file.name, bytes: file.bytes, sha256: file.sha256, ...source };
  });
}

export function attachmentBytes(store, ref) {
  const row = store.db.prepare('SELECT contents FROM owner_attachment_blobs WHERE sha256=?').get(ref.sha256);
  assert(row && row.contents.length === ref.bytes && sha256(row.contents) === ref.sha256, 'ATTACHMENT_CONTENT',
    '已保存的附件缺失或版本不一致，请恢复或重新提交「' + ref.name + '」。');
  return row.contents;
}

export function assertAttachmentSet(refs) {
  assert(refs.length <= attachmentLimits.count && refs.reduce((sum, ref) => sum + ref.bytes, 0) <= attachmentLimits.totalBytes,
    'ATTACHMENT_LIMIT', '该任务的回复可保留最多 8 个、合计 4 MiB 的当前附件。可提交同名文件替换。');
}

export function taskAttachmentRefs(store, task) {
  if (!task.goalId) return [];
  const goal = store.require('goals', task.goalId);
  let sourceRefs;
  if (task.reviewOf) {
    const source = store.require('tasks', task.reviewOf);
    assert(source.goalId === goal.id && source.projectId === task.projectId, 'ATTACHMENT_SCOPE', '审查材料不属于当前目标。');
    sourceRefs = task.reviewOwnerAttachments;
  }
  return mergeAttachments(goal.attachments, sourceRefs, task.ownerAttachments);
}
