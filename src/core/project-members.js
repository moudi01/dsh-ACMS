import { randomBytes } from 'node:crypto';
import { assert, digest, id, text, OWNER } from './util.js';

export const memberPermissions = ['view','operate','approve'];
const keys = {
  invite: ['acms_inv_','memberInvites'], login: ['acms_person_','memberLogins'],
  session: ['acms_session_','memberSessions'], delegate: ['acms_delegate_','memberDelegates'],
};
const day = 86400000;
const memberCommands = {
  'goal.create': ['operate','projectId'], 'goal.pause': ['operate','goals'], 'goal.resume': ['operate','goals'],
  'task.pause': ['operate','tasks'], 'task.resume': ['operate','tasks'], 'interaction.answer': ['operate','interactions'],
  'plan.approval.decide': ['approve','plans'], 'goal.candidate_merge.approve': ['approve','goals'],
  'goal.candidate_merge.reject': ['approve','goals'], 'goal.candidate_merge.revise': ['approve','goals'],
};
export const projectActor = actor => actor?.kind === 'member' || actor?.kind === 'user-agent' && actor.onBehalfOf?.kind === 'member';
const publicMember = m => ({ id:m.id,name:m.name,status:m.status,grants:m.grants,revision:m.revision });
const liveProject = (store,id) => {
  const project = typeof id === 'string' && store.get('projects',id);
  assert(project && !['deleted','archived'].includes(project.status),'SCOPE_DENIED','此项目不可访问。');
  return project;
};
function issueKey(store,kind,member,ttl,extra={}) {
  const [prefix,collection] = keys[kind];
  const value = prefix + randomBytes(32).toString('base64url'), hash = digest(value);
  store.put(collection,{id:hash,memberId:member.id,epoch:member.epoch,expiresAt:ttl ? Date.now()+ttl : null,...extra});
  return value;
}
function lookup(store,kind,value) {
  const [prefix,collection] = keys[kind];
  const key = typeof value === 'string' && value.startsWith(prefix) && value.length < 128 && store.get(collection,digest(value));
  const member = key && store.get('projectMembers',key.memberId);
  assert(key && !key.revoked && (!key.expiresAt || key.expiresAt>Date.now()) && member &&
    member.epoch===key.epoch && member.status===(kind==='invite'?'invited':'active'),'UNAUTHORIZED','凭证无效或已到期。');
  return {key,member};
}
function grantsFor(store,grants) {
  assert(Array.isArray(grants) && grants.length<=200,'INVALID_INPUT','请设置项目授权。');
  const seen = new Set();
  return grants.map(({projectId,permissions})=>{
    liveProject(store,projectId);
    assert(!seen.has(projectId) && Array.isArray(permissions) && permissions.length && permissions.every(p=>memberPermissions.includes(p)),
      'INVALID_INPUT','每个项目只可设置一组有效权限。');
    seen.add(projectId);
    return {projectId,permissions:memberPermissions.filter(p=>p==='view'||permissions.includes(p))};
  });
}
export function manageMembers(store,input) {
  const action=input.action;
  assert(['invite','update','remove','reinvite'].includes(action),'INVALID_INPUT','未知成员管理操作。');
  return store.command(OWNER,input.requestId,'member.'+action,input,()=>{
    let member, invite;
    if(action==='invite'){
      member=store.put('projectMembers',{id:id('member'),name:text(input.name,'成员名称',120),status:'invited',epoch:1,grants:grantsFor(store,input.grants)});
      invite=issueKey(store,'invite',member,day);
    }else{
      const current=store.require('projectMembers',input.memberId);
      assert(current.status!=='removed' && Number.isSafeInteger(input.revision),'INVALID_INPUT','请重新读取成员状态。');
      if(action==='update') member=store.put('projectMembers',{...current,grants:grantsFor(store,input.grants)},input.revision);
      else{
        member=store.put('projectMembers',{...current,epoch:current.epoch+1,status:action==='remove'?'removed':'invited',
          grants:action==='remove'?[]:current.grants},input.revision);
        if(action==='reinvite') invite=issueKey(store,'invite',member,day);
      }
    }
    store.event('member.'+action,member.id,{memberId:member.id,grants:member.grants},OWNER);
    return {member:publicMember(member),...(invite&&{invite})};
  },{persistResult:v=>({member:v.member})});
}
export const memberDirectory = store => store.list('projectMembers').map(publicMember);
export function signInMember(store,action,value) {
  return store.transaction(()=>{
    const redeem=action==='accept';
    let {key,member}=lookup(store,redeem?'invite':'login',value);
    let loginKey;
    if(redeem){
      store.remove(keys.invite[1],key.id);
      member=store.put('projectMembers',{...member,status:'active'});
      loginKey=issueKey(store,'login',member,null);
      store.event('member.joined',member.id,{memberId:member.id},{kind:'member',id:member.id});
    }
    return {member:publicMember(member),session:issueKey(store,'session',member,day/2),...(loginKey&&{loginKey})};
  });
}
export function authenticateMember(store,token) {
  const delegated = typeof token==='string' && token.startsWith(keys.delegate[0]);
  const {key,member}=lookup(store,delegated?'delegate':'session',token);
  return delegated ? {kind:'user-agent',id:key.credentialId,onBehalfOf:{kind:'member',id:member.id}} :
    {kind:'member',id:member.id};
}
function principal(store,actor){
  const delegated = actor.kind==='user-agent',memberId=delegated ? actor.onBehalfOf?.id : actor.id;
  const member=projectActor(actor)&&store.get('projectMembers',memberId);
  assert(member?.status==='active','UNAUTHORIZED','成员会话已无效。');
  if(!delegated) return {member};
  const association = store.get('memberDelegateIds',actor.id);
  const key=association && store.get(keys.delegate[1],association.keyId);
  assert(key && !key.revoked && key.memberId===member.id && key.epoch===member.epoch && key.expiresAt>Date.now(),'UNAUTHORIZED','委托凭据已无效。');
  return {member,key};
}
export function currentGrants(store,actor){
  const {member,key}=principal(store,actor);
  return member.grants.flatMap(g=>{
    if(key && g.projectId!==key.projectId) return [];
    const project=store.get('projects',g.projectId);
    if(!project || ['deleted','archived'].includes(project.status))return [];
    const permissions=key ? g.permissions.filter(p=>key.permissions.includes(p)):g.permissions;
    return permissions.includes('view')?[{projectId:g.projectId,permissions,name:project.name}]:[];
  });
}
export function requireProjectPermission(store,actor,projectId,permission){
  assert(currentGrants(store,actor).some(g=>g.projectId===projectId && g.permissions.includes(permission)),
    'SCOPE_DENIED','当前身份没有此项目权限。');
}
export function authorizeMemberCommand(company,actor,command,args){
  const rule=Object.hasOwn(memberCommands,command) && memberCommands[command];
  assert(rule,'FORBIDDEN','成员工作台不支持该操作。');
  const [permission,collection]=rule,store=company.store;
  const fields = command === 'goal.create' ? ['projectId','title','description','acceptance'] :
    command === 'plan.approval.decide' ? ['planId','fingerprint','generation','goalContractVersion','action','reason'] :
    command.startsWith('goal.candidate_merge.') ? ['id','previewId','version','deliveryHash','basisRef','basisHead','targetRef','targetMode','targetRoot','approvalFingerprint','reason'] :
    command === 'interaction.answer' ? ['id','answer','expectedRevision'] : ['id','expectedRevision','reason','afterCurrent'];
  assert(args && typeof args==='object' && Object.keys(args).every(k=>fields.includes(k)), 'INVALID_INPUT','此操作包含不支持的字段。');
  let projectId=args.projectId,goal;
  if(collection!=='projectId'){
    const entityId=command==='plan.approval.decide'?args.planId:args.id;
    const subject=typeof entityId==='string' && store.get(collection,entityId);
    goal=subject && (collection==='goals'?subject:store.get('goals',subject.goalId ?? (subject.taskId && store.get('tasks',subject.taskId)?.goalId) ?? ''));
    assert(goal && goal.status!=='deleted' && subject.status!=='deleted','SCOPE_DENIED','此项目记录不可访问。');
    projectId=goal.projectId;

  }
  requireProjectPermission(store,actor,projectId,permission);
  if(command.startsWith('goal.candidate_merge.')) assert(goal.deliveryApproval,'FORBIDDEN','此目标没有交付审批。');
}
export function manageDelegate(store,actor,input){
  assert(actor.kind==='member','FORBIDDEN','只有成员本人可管理委托。');
  return store.transaction(()=>{
    const {member}=principal(store,actor);
    if(input.action==='revoke'){
      const index=store.get('memberDelegateIds',input.id),key=index&&store.get(keys.delegate[1],index.keyId);
      assert(key?.memberId===member.id,'SCOPE_DENIED','此委托不可访问。');
      store.put(keys.delegate[1],{...key,revoked:true});
      store.event('member.delegate.revoked',input.id,{projectId:key.projectId},actor);
      return {id:input.id};
    }
    assert(['view','operate'].includes(input.permission),'INVALID_INPUT','请选择查看或操作。');
    requireProjectPermission(store,actor,input.projectId,input.permission);
    const credentialId=id('delegate'),permissions=input.permission==='operate'?['view','operate']:['view'];
    const token=issueKey(store,'delegate',member,7*day,{credentialId,projectId:input.projectId,permissions});
    store.put('memberDelegateIds',{id:credentialId,keyId:digest(token),memberId:member.id});
    store.event('member.delegate.created',credentialId,{projectId:input.projectId,permissions},actor);
    return {id:credentialId,token};
  });
}
export function listDelegateIds(store,actor){
  if(actor.kind!=='member')return [];
  const projects=new Set(currentGrants(store,actor).map(g=>g.projectId));
  return store.list('memberDelegateIds').filter(x=>x.memberId===actor.id).flatMap(x=>{
    const key=store.get(keys.delegate[1],x.keyId);
    return key && projects.has(key.projectId) && !key.revoked && key.expiresAt>Date.now() && key.epoch===store.get('projectMembers',actor.id)?.epoch ?
      [{id:x.id,projectId:key.projectId,permissions:key.permissions,expiresAt:key.expiresAt}]:[];
  });
}
export function endMemberSession(store,token){
  const {key}=lookup(store,'session',token);
  store.remove(keys.session[1],key.id);
}
