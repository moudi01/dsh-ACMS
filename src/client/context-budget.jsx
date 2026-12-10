import React from 'react';
import { Field } from './components.jsx';

export function ContextLimit({ label, value, onChange }) {
  return <Field label={label} hint="每 KiB 为 1024 个 UTF-8 字节。0 表示本项不另设上限，同时配置时取最小正值。">
    <input type="number" min="0" max="65536" step="1" value={value ?? 0} onChange={event => onChange(Number(event.target.value))} />
  </Field>;
}

export function CompanyContextLimits({ form, providers, change }) {
  const configured = form.contextBudgetsByProvider ?? [];
  const names = [...new Set([...providers.map(item => item.name), ...configured.map(item => item.provider)])];
  const update = (name, patch) => {
    const row = { provider: name, limitKiB: 0, ...configured.find(item => item.provider === name), ...patch };
    change('contextBudgetsByProvider', [...configured.filter(item => item.provider !== name), row]);
  };
  return <section><h3>任务派发上下文</h3>
    <p>预算涵盖 ACMS 指令、当前合同、所有者消息和内联材料。超限时会优先引用历史材料。必需内容超限时等待调整。供应商 token 由执行器单独报告。</p>
    <ContextLimit label="派发上下文上限（KiB）" value={form.contextBudgetKiB} onChange={n => change('contextBudgetKiB', n)} />
    {names.map(name => <div key={name}><ContextLimit label={name + ' 入口上限（KiB）'}
      value={configured.find(item => item.provider === name)?.limitKiB} onChange={n => update(name, { limitKiB: n })} />
      <RetentionChoice label={name + ' 优先引用历史材料'} value={configured.find(item => item.provider === name)?.retention}
        onChange={retention => update(name, { retention })} /></div>)}
  </section>;
}

export function RetentionChoice({ label, value, onChange }) {
  return <label className="acms-checkbox"><input type="checkbox" checked={value === 'references'}
    onChange={event => onChange(event.target.checked ? 'references' : 'adaptive')} />{label}</label>;
}

const names = { reviewBodies: '审查正文', inputArtifacts: '依赖产物', modelCandidates: '模型候选', plans: '计划',
  decisionLog: '决策', tasks: '任务', attempts: '执行', artifacts: '产物', interactions: '待答问题' };
function omissionText(record) {
  return Object.entries(record ?? {}).filter(([, n]) => n > 0).map(([key, n]) => (names[key] ?? key) + ' ' + n).join('、');
}

export function DispatchContextEvidence({ attempt }) {
  const { promptContext: receipt, taskPrompt, managerContext, reviewContext, workHandoff } = attempt;
  if (!receipt && !taskPrompt && !workHandoff && !managerContext && !reviewContext) return null;
  const mode = taskPrompt?.mode ?? receipt?.mode;
  const thread = taskPrompt?.threadMode ?? receipt?.threadMode;
  const bytes = taskPrompt?.utf8Bytes ?? receipt?.submittedBytes;
  const history = workHandoff?.history ?? taskPrompt?.evidence?.history;
  const omitted = [omissionText(receipt?.omitted), omissionText(workHandoff?.omitted),
    managerContext?.omittedTasks ? '负责人任务 ' + managerContext.omittedTasks : null,
    reviewContext?.evidence?.some(item => item.omitted) ? '按需审查材料 ' + reviewContext.evidence.filter(item => item.omitted).length : null].filter(Boolean);
  return <>
    <dt>上下文派发</dt><dd>{bytes == null ? (attempt.preflightOnly ? '启动前结束' : '未取得提交回执') :
      (mode === 'delta' ? '增量' : '完整任务合同') + ' · ' + (thread === 'resumed' ? '已确认恢复线程' : thread === 'new' ? '新建上下文' : '线程状态未报告')}</dd>
    {receipt && <><dt>有效上下文上限</dt><dd>{receipt.limitBytes ? receipt.limitBytes + ' 字节' : '未另设上限'}</dd>
      <dt>准备的提示</dt><dd>{receipt.preparedBytes ?? receipt.requiredBytes} UTF-8 字节</dd></>}
    {bytes != null && <><dt>实发的提示</dt><dd>{bytes} UTF-8 字节</dd></>}
    {taskPrompt?.baseline && <><dt>续接的完整合同</dt><dd><code>{taskPrompt.baseline.sha256}</code>
      {taskPrompt.referencedOwnerMessages != null && ' · 已确认留在线程中的所有者消息 ' + taskPrompt.referencedOwnerMessages + ' 条'}</dd></>}
    {(history || managerContext?.sha256 || reviewContext?.sourceFingerprint) && <><dt>交接版本</dt><dd><code>{history?.sha256 ?? managerContext?.sha256 ?? reviewContext?.sourceFingerprint}</code></dd></>}
    {receipt?.materials && <><dt>按需材料版本</dt><dd><code>{receipt.materials.path}</code></dd></>}
    {!!omitted.length && <><dt>未内联的材料</dt><dd>{omitted.join(' · ')}</dd></>}
  </>;
}
