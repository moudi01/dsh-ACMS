const content=document.querySelector('#content'),error=document.querySelector('#error'),secret=document.querySelector('#secret');
let session=sessionStorage.getItem('acms-member-session'),project='',version=0;
const node=(tag,value)=>{const element=document.createElement(tag);if(value!==undefined)element.textContent=value;return element;};
function displaySecret(title,value){
  secret.replaceChildren(node('h2',title),node('code',value),button('已保存，隐藏',()=>{secret.replaceChildren();secret.hidden=true;}));
  secret.hidden=false;
}
function button(label,act) {
  const b=node('button',label);
  b.type='button'; b.addEventListener('click',async()=>{b.disabled=true;error.textContent='';
    try{await act();}catch(e){error.textContent=e.message;}finally{b.disabled=false;}});
  return b;
}
function field(label,type='text',value=''){
  const wrapper=node('label',label),input=node(type==='textarea'?'textarea':'input');
  if(type!=='textarea')input.type=type;
  input.value=value; wrapper.append(input);return {wrapper,input};
}
function section(parent,title){
  const box=node('section');box.append(node('h2',title));parent.append(box);return box;
}
async function request(input,params={},binary=false){
  const response=await fetch('./api?'+new URLSearchParams(params),{method:input?'POST':'GET',credentials:'omit',cache:'no-store',
    headers:{...(session&&{authorization:'Bearer '+session}),...(input&&{'content-type':'application/json'})},...(input&&{body:JSON.stringify(input)})});
  if(!response.ok){const detail=await response.json();if(response.status===401){forget();login();}
    else if(response.status===403 && session){content.replaceChildren(button('重新加载我的项目',()=>{project='';return load();}));}
    throw new Error(detail.error?.message || '请求失败');}
  return binary?response.blob():response.json();
}
function forget(){session=null;sessionStorage.removeItem('acms-member-session');project='';version++;secret.hidden=true;secret.replaceChildren();}
function login(){
  content.replaceChildren();const box=section(content,'成员登录');
  const key=field('邀请码或个人登录密钥','password');key.input.autocomplete='off';
  box.append(key.wrapper,button('进入工作台',async()=>{
    const result=await request({action:key.input.value.trim().startsWith('acms_inv_')?'accept':'login',key:key.input.value.trim()});
    session=result.session;sessionStorage.setItem('acms-member-session',session);key.input.value='';
    if(result.loginKey)displaySecret('请保存个人登录密钥，下次登录时使用',result.loginKey);
    await load();
  }));
}
async function command(name,args){await request({action:'command',name,args,requestId:crypto.randomUUID()});await load();}
function decide(parent,label,makeDecision,onlyRevision=false){
  const reason=field('审批理由','textarea');parent.append(reason.wrapper);
  for(const [action,title] of [['approve','批准'],['reject','拒绝'],['revise','退回修改']])
    if(!onlyRevision || action==='revise')parent.append(button(title+label,()=>makeDecision(action,reason.input.value)));
}
function planSection(parent,plan,canApprove){
  const item=node('article');parent.append(item);
  item.append(node('h3','计划审批 · '+plan.approvalStatus),node('p',plan.rationale),
    node('p','合同 '+plan.goalContractVersion+' · 规划代次 '+plan.generation),node('pre',JSON.stringify(plan.scope,null,2)));
  for(const task of plan.tasks)item.append(node('p',task.title+' · '+(task.acceptance ?? task.description)+' · 依赖 '+(task.dependencies.join('、') || '无')));
  if(plan.cost)item.append(node('p','费用估算（微美元）'),node('pre',JSON.stringify(plan.cost,null,2)));
  if(canApprove && ['pending','rejected'].includes(plan.approvalStatus))decide(item,'计划',(action,reason)=>command('plan.approval.decide',{
    planId:plan.id,fingerprint:plan.fingerprint,generation:plan.generation,goalContractVersion:plan.goalContractVersion,action,reason}),plan.approvalStatus==='rejected');
}
function deliverySection(parent,goal){
  const item=node('article');parent.append(item);
  item.append(node('h3','候选交付审批'),node('p','候选版本 '+goal.candidate.version+' · 树 '+goal.candidate.tree));
  const ref=field('基准分支','text','refs/heads/main'),mode=node('select');
  for(const [value,label] of [['new','新交付分支'],['checkout','已检出的项目分支'],['bare','项目授权的裸仓库分支']]){
    const option=node('option',label);option.value=value;mode.append(option);}
  item.append(ref.wrapper,mode,button('预览本次交付',async()=>{
    await request({action:'preview',goalId:goal.id,version:goal.candidate.version,deliveryHash:goal.candidate.deliveryHash,basisRef:ref.input.value,targetMode:mode.value});
    await load();
  }));
  const preview=goal.preview;
  if(!preview)return;
  item.append(node('p','预览 '+preview.status+' · '+preview.version),node('p','目标 '+preview.targetRef+' · 基准 '+preview.basisRef+' @ '+preview.basisHead),
    node('pre',JSON.stringify({changes:preview.summary,checks:preview.checks},null,2)));
  if(preview.targetRoot)item.append(node('p',preview.targetRoot));
  if(preview.status==='previewed')decide(item,'交付',(action,reason)=>{
    const {status,summary,checks,...subject}=preview;return command('goal.candidate_merge.'+action,{id:goal.id,...subject,reason});});
}
function render(data){
  content.replaceChildren();const top=section(content,'我的项目'),select=node('select');
  for(const p of data.projects){const opt=node('option',p.name);opt.value=p.projectId;select.append(opt);}
  select.value=project;select.addEventListener('change',()=>{project=select.value;refresh();});
  top.append(select,button('刷新',load),button('退出',async()=>{await request({action:'logout'});forget();login();}));
  const grant=data.projects.find(p=>p.projectId===project);
  if(!grant){top.append(node('p','当前没有可访问的项目。'));return;}
  const operate=grant.permissions.includes('operate'),approve=grant.permissions.includes('approve');
  top.append(node('p','权限 · '+grant.permissions.map(p=>({view:'查看',operate:'操作',approve:'审批'})[p]).join('、')));
  if(operate){
    const form=section(content,'新建目标'),title=field('目标名称'),description=field('工作说明','textarea'),acceptance=field('验收标准','textarea');
    form.append(title.wrapper,description.wrapper,acceptance.wrapper,button('创建目标',()=>command('goal.create',{
      projectId:project,title:title.input.value,description:description.input.value,acceptance:acceptance.input.value})));
  }
  const goals=section(content,'项目目标');
  for(const goal of data.goals){
    const box=node('details');goals.append(box);box.append(node('summary',goal.title+' · '+goal.status),node('p',goal.description),node('p','验收标准 · '+goal.acceptance));
    if(operate)box.append(button(goal.paused?'恢复目标':'暂停目标',()=>command(goal.paused?'goal.resume':'goal.pause',{id:goal.id,expectedRevision:goal.revision})));
    for(const task of data.tasks.filter(t=>t.goalId===goal.id)){
      const item=node('article');box.append(item);item.append(node('h3',task.title),node('p',task.status+' · '+task.description));
      if(operate && !['succeeded','failed','cancelled','archived','deleted'].includes(task.status))
        item.append(button(task.status==='paused'?'恢复任务':'暂停任务',()=>command(task.status==='paused'?'task.resume':'task.pause',{id:task.id,expectedRevision:task.revision})));
      for(const ask of data.interactions.filter(i=>i.taskId===task.id)){
        item.append(node('p',ask.question));if(operate){const answer=field('回复','textarea');item.append(answer.wrapper,
          button('提交回复',()=>command('interaction.answer',{id:ask.id,answer:answer.input.value,expectedRevision:ask.revision})));}}
      for(const a of data.artifacts.filter(a=>a.taskId===task.id))item.append(button('下载 '+a.path,async()=>{
        const blob=await request(null,{artifactId:a.id},true),url=URL.createObjectURL(blob),link=node('a');
        link.href=url;link.download=a.path.split(/[\\/]/).pop();link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}));
    }
    for(const plan of data.plans.filter(p=>p.goalId===goal.id))planSection(box,plan,approve);
    if(goal.candidate && approve)deliverySection(box,goal);
  }
  const events=section(content,'最近项目事件');
  for(const e of data.events)events.append(node('p',e.at+' · '+e.type+' · '+e.actor.kind+' '+e.actor.id+(e.onBehalfOf?' 代表 '+e.onBehalfOf.id:'')));
  const delegates=section(content,'我的项目委托');
  for(const [p,label] of [['view','查看'],...(operate?[['operate','操作']]:[])])delegates.append(button('签发'+label+'委托',async()=>{
    const result=await request({action:'delegate',permission:p,projectId:project});displaySecret('七天有效的委托密钥',result.token);await load();}));
  for(const d of data.delegations.filter(d=>d.projectId===project))delegates.append(node('p',d.id+' · '+d.permissions.join('、')),button('撤销委托',async()=>{
    await request({action:'revokeDelegate',id:d.id});await load();}));
}
async function load(){
  if(!session){login();return;}
  const check=++version;const index=await request(null);
  if(check!==version)return;
  if(!index.projects.some(p=>p.projectId===project))project=index.projects[0]?.projectId ?? '';
  const data=project?await request(null,{projectId:project}):index;
  if(check===version)render(data);
}
function refresh(){load().catch(e=>{error.textContent=e.message;});}
window.addEventListener('pageshow',refresh);
