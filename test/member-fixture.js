import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createAgentApi} from '../src/host/agent-api.js';
import {createRoutes} from '../src/host/http.js';

export async function memberFixture(t,f){
  const listener=createAgentApi(f),{port}=await listener.start();
  t.after(()=>listener.close());
  const base='http://127.0.0.1:'+port+'/members/';
  const ownerRoute=createRoutes(f).find(route=>route.path==='/api/acms/members');
  async function owner(input){
    const res=await ownerRoute.fetch(new Request('http://localhost/api/acms/members',input && {method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify({requestId:randomUUID(),...input})}));
    assert.equal(res.status,200);return res.json();
  }
  async function api(token,input,params={},status=200){
    const res=await fetch(base+'api?'+new URLSearchParams(params),{method:input?'POST':'GET',
      headers:{...(token&&{authorization:'Bearer '+token}),...(input&&{'content-type':'application/json'})},...(input&&{body:JSON.stringify(input)})});
    if(res.status!==status){const failure=await res.json();assert.fail('Expected '+status+' but got '+res.status+' '+(failure.error?.code ?? 'successful response'));}
    return res.headers.get('content-type').includes('application/json')?res.json():res.text();
  }
  async function join(grants,name='成员甲'){
    const {invite}=await owner({action:'invite',name,grants});
    const session=await api(null,{action:'accept',key:invite});
    return {...session,invite};
  }
  return {base,owner,api,join};
}
