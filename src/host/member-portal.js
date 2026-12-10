import { readFile } from 'node:fs/promises';
import { assert, digest } from '../core/util.js';
import { authenticateMember, currentGrants, requireProjectPermission, endMemberSession, signInMember, manageDelegate, listDelegateIds } from '../core/project-members.js';
import { candidateMergeSelection, hasRecordedDeliveryApproval } from '../core/candidate-confirmation.js';
import { checkCandidateMergeConfirmation, previewCandidateMerge } from '../runtime/candidate-merge.js';
import { readArtifactBytes } from './artifact-bytes.js';

const pick = (row, fields) => Object.fromEntries(fields.split(' ').filter(key=>row[key] !== undefined).map(key=>[key,row[key]]));
function previewView(request) {
  if (!request) return null;
  return { ...pick(request,'status summary basisHead basisRef targetRef targetMode approvalFingerprint'),
    previewId:request.id, version:request.selection.version, deliveryHash:request.selection.deliveryHash,
    ...(request.targetMode && request.targetMode !== 'new' && {targetRoot:request.targetRoot}),
    checks:request.checks.map(check=>pick(check,'id checkVersion code inputHash')) };
}
function scopedArtifact(store,actor,artifactId) {
  const artifact=store.get('artifacts',artifactId);
  const task=artifact && store.get('tasks',artifact.taskId),goal=task && store.get('goals',task.goalId);
  assert(goal && goal.status!=='deleted' && task.status!=='deleted','SCOPE_DENIED','此产物不可访问。');
  requireProjectPermission(store,actor,goal.projectId,'view');
  return artifact;
}
function memberView(company,authenticate,projectId) {
  const store=company.store;
  return store.readSnapshot(()=>{
    const actor=authenticate(),projects=currentGrants(store,actor);
    const result={actor,projects,delegations:listDelegateIds(store,actor)};
    if(!projectId) return result;
    requireProjectPermission(store,actor,projectId,'view');
    const approve=projects.some(p=>p.projectId===projectId && p.permissions.includes('approve'));
    const byParent=(collection,field,ids)=>store.db.prepare("SELECT body,revision FROM entities WHERE collection=? AND json_extract(body,'$."+field+"') IN (SELECT value FROM json_each(?)) ORDER BY rowid")
      .all(collection,JSON.stringify(ids)).map(row=>({...JSON.parse(row.body),revision:row.revision}));
    const goals=byParent('goals','projectId',[projectId]).filter(g=>g.status!=='deleted');
    const goalIds=goals.map(g=>g.id);
    const tasks=byParent('tasks','goalId',goalIds).filter(t=>t.status!=='deleted'),taskIds=tasks.map(t=>t.id);
    const events=store.db.prepare('SELECT seq,at,type,entity_id AS entityId,goal_id AS goalId,actor AS id,principal_kind AS kind,on_behalf_of AS behalf '+
      'FROM events WHERE goal_id IN (SELECT value FROM json_each(?)) ORDER BY seq DESC LIMIT 100').all(JSON.stringify(goalIds));
    return {...result,projectId,goals:goals.map(g=>{
      const candidate=g.deliveryApproval && approve && candidateMergeSelection(company,g);
      return {...pick(g,'id title description acceptance status revision'),paused:g.executionControl?.state==='paused',
        ...(candidate && {candidate:pick(candidate,'version deliveryHash tree')}),
        ...(approve && g.deliveryApproval && g.candidateMerge && {preview:previewView(g.candidateMerge)})};
    }), tasks:tasks.map(t=>pick(t,'id goalId title description acceptance status revision')),
      plans:byParent('plans','goalId',goalIds).filter(p=>p.approvalStatus).map(p=>({
        ...pick(p,'id goalId approvalStatus fingerprint generation goalContractVersion scope rationale'),
        tasks:p.proposalTasks.map(t=>pick(t,'key title description acceptance dependencies')),
        ...(p.costPlan && {cost:pick(p.costPlan,'status reason minimumMicros fullMicros selectedMicros selectedKeys requiredKeys')})})),
      interactions:byParent('interactions','taskId',taskIds).filter(i=>i.status==='pending').map(i=>pick(i,'id taskId question status revision')),
      artifacts:byParent('artifacts','taskId',taskIds).map(a=>pick(a,'id taskId path bytes hash')),
      events:events.map(({kind,id,behalf,...event})=>({...event,actor:{kind,id},...(behalf && {onBehalfOf:JSON.parse(behalf)})}))};
  });
}
async function memberWrite(runtime,token,input) {
  const {company,engine,workspaces}=runtime,store=company.store;
  if(['accept','login'].includes(input.action)) return signInMember(store,input.action,input.key);
  const authenticate=()=>authenticateMember(store,token);
  const actor=authenticate();
  if(input.action==='logout') {store.transaction(()=>endMemberSession(store,token)); return {signedOut:true};}
  if(input.action==='delegate' || input.action==='revokeDelegate') return store.transaction(()=>manageDelegate(store,authenticate(),
    {...input,action:input.action==='delegate'?'issue':'revoke'}));
  if(input.action==='preview') {
    const authorize=()=>{
      const identity=authenticate();
      const goal=typeof input.goalId==='string' && store.get('goals',input.goalId);
      requireProjectPermission(store,identity,goal?.projectId,'approve');
      assert(goal.deliveryApproval && goal.status!=='deleted','FORBIDDEN','此目标没有交付审批。');
    };
    authorize();
    return previewView(await previewCandidateMerge(company,workspaces,input,undefined,{actor,authorize}));
  }
  assert(input.action==='command' && typeof input.name==='string','INVALID_INPUT','请选择成员操作。');
  assert(typeof input.requestId==='string' && input.requestId.length>=8 && input.requestId.length<=128,'IDEMPOTENCY_REQUIRED','请提供稳定的请求编号。');
  const args=input.args ?? {};
  company.authorize(actor,input.name,args);
  if(input.name==='goal.candidate_merge.approve' && !hasRecordedDeliveryApproval(company,args)) {
    await checkCandidateMergeConfirmation(company,workspaces,args);
  }
  // The standalone owner can revoke a session from another process during Git I/O.
  // Re-read the session and project permissions in the same transaction as the action or replay.
  const result=store.transaction(()=>company.command(authenticate(),'member:'+digest([actor.id,input.requestId]),input.name,args,{
    planCostSource:engine.adapter?.taskCost,memberGoalTemplate:input.name==='goal.create' ? runtime.memberGoalTemplate?.(args.projectId) : undefined}));
  engine.kick();
  return {id:result.id};
}
export async function handleMemberPortal(runtime,request,response,readBody) {
  const host=request.headers.host;
  assert(typeof host==='string' && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host),'FORBIDDEN','仅接受本机成员入口。');
  const origin='http://'+host;
  assert(!request.headers.origin || request.headers.origin===origin,'FORBIDDEN','请在成员入口打开此页面。');
  const url=new URL(request.url,origin);
  response.setHeader('cache-control','no-store');
  response.setHeader('x-content-type-options','nosniff');
  response.setHeader('referrer-policy','no-referrer');
  response.setHeader('content-security-policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  const assets={'/members/':['./member-portal.html','text/html; charset=utf-8'],'/members/app.js':['./member-client.js','text/javascript; charset=utf-8'],
    '/members/style.css':['./member-style.css','text/css; charset=utf-8']};
  if(assets[url.pathname] && request.method==='GET') {
    const [filename,mime]=assets[url.pathname];
    const bytes=typeof __ACMS_MEMBER_ASSETS__ === 'undefined' ? await readFile(new URL(filename,import.meta.url)) : __ACMS_MEMBER_ASSETS__[filename];
    response.writeHead(200,{'content-type':mime}); response.end(bytes); return;
  }
  assert(url.pathname==='/members/api','NOT_FOUND','未知成员入口。');
  const token=request.headers.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
  const {company}=runtime,store=company.store;
  let value;
  if(request.method==='GET') {
    const actor=()=>authenticateMember(store,token);
    const artifactId=url.searchParams.get('artifactId');
    if(artifactId) {
      const artifact=store.readSnapshot(()=>scopedArtifact(store,actor(),artifactId));
      const bytes=await readArtifactBytes(company,artifact);
      const current=store.readSnapshot(()=>scopedArtifact(store,actor(),artifactId));
      assert(current.revision===artifact.revision,'CONFLICT','产物已变化，请重新下载。');
      response.writeHead(200,{'content-type':'application/octet-stream','content-disposition':'attachment',
        'content-length':bytes.length}); response.end(bytes); return;
    }
    value=memberView(company,actor,url.searchParams.get('projectId'));
  } else {
    assert(request.method==='POST','METHOD_NOT_ALLOWED','请使用 GET 或 POST。');
    assert(request.headers['content-type']?.split(';')[0]==='application/json','CONTENT_TYPE','请提交 JSON。');
    let input; const raw=await readBody(request);
    try {input=JSON.parse(raw);} catch {assert(false,'INVALID_INPUT','JSON 无效。');}
    assert(input && !Array.isArray(input) && typeof input==='object','INVALID_INPUT','成员请求无效。');
    value=await memberWrite(runtime,token,input);
  }
  response.writeHead(200,{'content-type':'application/json; charset=utf-8'}); response.end(JSON.stringify(value));
}
