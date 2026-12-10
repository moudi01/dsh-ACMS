import React from 'react';
import { Field } from './components.jsx';

const capabilities = { continuity: '任务续接', tools: '工具', sandbox: '沙箱', runningMessages: '运行中消息', verified: '已验证入口' };
const modes = { required: '必需', preferred: '优先', optional: '可选' };
const routeText = row => [row?.provider, row?.llmProvider, row?.model, row?.reasoningEffort].filter(Boolean).join(' / ');
const fallbackLabels = { depth_conflict: '深度与任务要求冲突', preference_depth_unavailable: '入口未声明支持偏好深度',
  unauthorized_provider: '入口未获授权', unauthorized_model: '模型未获授权', health_unavailable: '检测不可用',
  capability_mismatch: '不满足必要能力', capability_unknown: '必要能力或验证状态未知', route_mismatch: '入口条件不匹配',
  preference_model_absent: '目录没有该模型', explicit_binding_absent: '找不到角色绑定的入口' };

export function fallbackText(fallback) {
  return [fallback.model, fallback.reasoningEffort].filter(Boolean).join(' / ') + '：' + (fallbackLabels[fallback.reason] ?? fallback.reason);
}

export function taskConstraints(required = {}) {
  const constraints = Object.entries(capabilities).filter(([key]) => modes[required[key]])
    .map(([key, label]) => label + ' ' + modes[required[key]]);
  if (required.inheritsParentContext != null) constraints.push(required.inheritsParentContext ? '须继承父上下文' : '须独立于父上下文');
  if (required.isolation === 'independent-review') constraints.push('独立审查');
  const wanted = routeText(required);
  if (wanted) constraints.push(wanted);
  return constraints.join(' · ');
}

export function TaskRouteEvidence({ attempt }) {
  const { selection, submittedRoute, reportedRoute } = attempt;
  const required = selection?.taskRequirements ?? {};
  const constraints = taskConstraints(required);
  const choice = selection?.chosen;
  const candidate = choice && selection.considered?.find(item => item.candidateId === choice.candidateId);
  const unknown = candidate && Object.entries(capabilities).filter(([key]) => candidate[key] === 'unknown').map(([, label]) => label);
  if (candidate && candidate.inheritsParentContext === null) unknown.push('父上下文继承');
  return <>
    <dt>当轮角色绑定</dt><dd>{selection?.configuredBinding ? routeText(selection.configuredBinding) || '自动选择' : '历史记录未保存'}</dd>
    {selection?.routeDefault && <><dt>所选入口默认</dt><dd>{selection.routeDefault.model} · 深度 {selection.routeDefault.reasoningEffort || '未知'}</dd></>}
    {constraints && <><dt>任务要求</dt><dd>{constraints}</dd></>}
    {required.rationale && <><dt>任务选路理由</dt><dd>{required.rationale}</dd></>}
    {selection?.matchedPreference && <><dt>命中的偏好</dt><dd>{routeText(selection.matchedPreference)}</dd></>}
    <dt>所选模型与深度</dt><dd>{choice ? (choice.model + ' / ' + (choice.reasoningEffort || '入口默认未公开')) : '未记录'}</dd>
    {choice?.provider && <><dt>所选执行入口</dt><dd>{choice.provider}</dd></>}
    {!!unknown?.length && <><dt>入口未声明的能力</dt><dd>{unknown.join('、')}</dd></>}
    {!choice && (attempt.model || attempt.provider || attempt.reasoningEffort) && <><dt>历史记录的路线</dt><dd>{routeText(attempt)} · 来源未区分</dd></>}
    <dt>模型通道</dt><dd>{choice?.llmProvider || attempt.llmProvider || '未声明'}</dd>
    <dt>已提交参数</dt><dd>{submittedRoute ? routeText(submittedRoute) + (submittedRoute.reasoningEffort ? '' : ' · 深度未指定') :
      attempt.preflightOnly || selection?.status === 'blocked' ? '启动前结束' : '未确认'}</dd>
    <dt>实际模型与深度</dt><dd>{reportedRoute?.source === 'rerouted' ? '运行时报告改派，实际模型与深度未知' :
      reportedRoute?.model ? routeText(reportedRoute) + (reportedRoute.reasoningEffort ? '' : ' · 深度未知') +
        (reportedRoute.source === 'runner' ? '（配对执行器回执）' : '（Codex 本轮回执）') : '未知（无执行器回报）'}</dd>
    {!selection?.costComparison && <><dt>费率</dt><dd>未知（本轮未核价）</dd></>}
  </>;
}

export function TaskRouteRequirements({ value = {}, onChange }) {
  const set = (key, item) => onChange({ ...value, [key]: item });
  return <details><summary>模型与能力要求</summary>
    <Field label="任务必需思考深度" hint="使用入口声明的深度 ID；留空沿用角色、用户偏好或入口默认设置。">
      <input maxLength={80} value={value.reasoningEffort ?? ''} onChange={event => set('reasoningEffort', event.target.value || null)} /></Field>
    {Object.entries(capabilities).map(([key, label]) => <Field label={label + '要求'} key={key}><select value={value[key] ?? 'none'} onChange={event => set(key, event.target.value)}>
      <option value="none">无要求</option><option value="required">必需</option>
      <option value={key === 'continuity' ? 'preferred' : 'optional'}>{key === 'continuity' ? '优先' : '可选'}</option>
    </select></Field>)}
    <Field label="任务选路理由" hint="填写复杂度、失败后果或验收条件，例如为什么需要更深推理或已验证入口。">
      <textarea maxLength={500} value={value.rationale ?? ''} onChange={event => set('rationale', event.target.value)} /></Field>
  </details>;
}
