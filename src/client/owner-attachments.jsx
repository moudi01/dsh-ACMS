import React, { useEffect, useRef } from 'react';
import { attachmentKey, attachmentLimits, validAttachmentName } from '../core/owner-attachment-limits.js';

export function OwnerAttachmentList({ files, remove }) {
  if (!files?.length) return null;
  return <ul>{files.map(file => <li key={attachmentKey(file.name)}>
    <strong>{file.name}</strong> · {file.bytes.toLocaleString()} 字节
    {file.source && <> · {file.source === 'goal' ? '目标' : '阻塞回复'} <code>{file.sourceId}</code></>}
    <br />SHA-256 <code>{file.sha256}</code>
    {file.workspacePath && <><br /><code>{file.workspacePath}</code></>}
    {remove && <button type="button" onClick={() => remove(file)} aria-label={'移除附件 ' + file.name}>移除</button>}
  </li>)}</ul>;
}

async function readAttachment(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length !== file.size) throw new Error('文件大小已变化，请重新选择。');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const sha256 = Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 16384) chunks.push(String.fromCharCode(...bytes.subarray(i, i + 16384)));
  return { name: file.name, bytes: bytes.length, sha256, base64: btoa(chunks.join('')) };
}

export function OwnerAttachmentPicker({ scope, state, change, disabled }) {
  const epoch = useRef(0);
  useEffect(() => () => { epoch.current++; }, []);
  function cancelSelection() {
    epoch.current++;
    change({ files: state.files, pending: false, error: '' });
  }
  async function select(event) {
    const chosen = Array.from(event.target.files);
    event.target.value = '';
    if (!chosen.length) return;
    const current = ++epoch.current;
    change({ files: state.files, pending: true, error: '' });
    try {
      const sizes = new Map(state.files.map(f => [attachmentKey(f.name), f.bytes]));
      for (const f of chosen) {
        if (!validAttachmentName(f.name)) throw new Error('附件文件名无效。');
        if (f.size > attachmentLimits.fileBytes) throw new Error(f.name + ' 超过 2 MiB。');
        sizes.set(attachmentKey(f.name), f.size);
      }
      if (chosen.length > attachmentLimits.count || sizes.size > attachmentLimits.count ||
          [...sizes.values()].reduce((a, b) => a + b, 0) > attachmentLimits.totalBytes) throw new Error('每次最多 8 个附件，合计 4 MiB。');
      const next = new Map(state.files.map(f => [attachmentKey(f.name), f]));
      for (const f of chosen) {
        if (current !== epoch.current) return;
        try { next.set(attachmentKey(f.name), await readAttachment(f)); }
        catch (error) { throw new Error('无法读取「' + f.name + '」：' + error.message); }
      }
      if (current === epoch.current) change({ files: [...next.values()], pending: false, error: '' });
    } catch (error) {
      if (current === epoch.current) change({ files: state.files, pending: false, error: error.message });
    }
  }
  return <section><label>选择本机附件<input type="file" multiple disabled={disabled || state.pending} onChange={select} /></label>
    <p>支持图片、文本和其他二进制文件。单文件 2 MiB，每次最多 8 个，合计 4 MiB。{scope === 'goal' ? '本目标的任务可读取提交版本。' : '本任务及针对该任务交付的独立审查可读取回复材料。同名回复替换本任务使用的版本。'}</p>
    {state.pending && <p role="status">正在读取并计算版本…</p>}
    {state.error && <p role="alert">{state.error}</p>}
    {(state.pending || state.error) && <button type="button" onClick={cancelSelection}>撤销本次选择</button>}
    {!!state.files.length && <><p>待提交附件</p><OwnerAttachmentList files={state.files}
      remove={disabled || state.pending ? undefined : file => change({ ...state, files: state.files.filter(f => f !== file) })} /></>}
  </section>;
}
