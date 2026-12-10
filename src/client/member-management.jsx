import React, {useEffect,useState} from 'react';
import {api} from './api.js';

const labels={view:'查看',operate:'操作',approve:'审批'};
export function MemberManagement({projects}){
  const [directory,setDirectory]=useState({members:[]}),[selected,setSelected]=useState(null),[name,setName]=useState('');
  const [grants,setGrants]=useState([]),[invite,setInvite]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const reload=()=>api.members().then(result=>{setDirectory(result);return result;});
  useEffect(()=>{reload().catch(e=>setError(e.message));},[]);
  function edit(member){
    setSelected(member);setName(member?.name ?? '');setGrants(member?.grants ?? []);setInvite('');setError('');
  }
  function toggle(projectId,perm){
    setGrants(old=>{
      const others=old.filter(row=>row.projectId!==projectId),existing=old.find(row=>row.projectId===projectId)?.permissions ?? [];
      const next=existing.includes(perm)?(perm==='view'?[]:existing.filter(x=>x!==perm)):[...new Set(['view',...existing,perm])];
      return next.length?[...others,{projectId,permissions:next}]:others;
    });
  }
  async function save(action){
    setBusy(true);setError('');setInvite('');
    try{
      const input={action,requestId:crypto.randomUUID(),...(selected && {memberId:selected.id,revision:selected.revision})};
      if(action==='invite')input.name=name;
      if(['invite','update'].includes(action))input.grants=grants;
      const result=await api.manageMember(input);edit(result.member.status==='removed'?null:result.member);
      setInvite(result.invite ?? '');await reload();
    }catch(e){const latest=await reload().catch(()=>null);if(selected && latest)edit(latest.members.find(m=>m.id===selected.id && m.status!=='removed') ?? null);setError(e.message);}finally{setBusy(false);}
  }
  return <section className="acms-panel"><h2>项目成员</h2><p>在成员工作台登录后，成员按项目查看、操作或审批。邀请码有效期为 24 小时。</p>
    {directory.portalUrl && <p><a href={directory.portalUrl} target="_blank" rel="noreferrer">打开成员工作台</a> <code>{directory.portalUrl}</code></p>}
    <label>成员 <select value={selected?.id ?? ''} onChange={e=>edit(directory.members.find(m=>m.id===e.target.value) ?? null)}>
      <option value="">邀请新成员</option>{directory.members.filter(m=>m.status!=='removed').map(m=><option key={m.id} value={m.id}>{m.name} · {m.status==='invited'?'待接受':'已加入'}</option>)}</select></label>
    {!selected && <label>成员名称 <input maxLength={120} value={name} onChange={e=>setName(e.target.value)} /></label>}
    <div>{projects.map(p=><fieldset key={p.id}><legend>{p.name}</legend>{Object.entries(labels).map(([key,label])=><label key={key}>
      <input type="checkbox" checked={grants.some(g=>g.projectId===p.id && g.permissions.includes(key))} onChange={()=>toggle(p.id,key)}/>{label} </label>)}</fieldset>)}</div>
    <div className="acms-actions"><button disabled={busy||(!selected&&!name.trim())} onClick={()=>save(selected?'update':'invite')}>{selected?'保存项目权限':'创建邀请码'}</button>
      {selected && <><button disabled={busy} onClick={()=>save('reinvite')}>重置密钥并重新邀请</button><button disabled={busy} onClick={()=>save('remove')}>移除成员</button></>}</div>
    {invite && <p role="status">请将一次性邀请码私下交给成员 <code>{invite}</code> <button onClick={()=>setInvite('')}>已保存，隐藏</button></p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
