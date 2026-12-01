import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {CoreMindStore} from './core-store';
import {CoreMindService} from './core-service';
import {CoreActions} from './core-actions';
import {CoreRuntime,RUNTIME_ACCESS} from './core-runtime';
import type {CoreCall} from './core-execution';
import type {CoreAccess} from './core-types';
const owner:CoreAccess={subject:'owner',role:'owner',scopes:[{}]},identity={moduleId:'mind',hash:'b'.repeat(40)};
function fixture(actor:'user'|'application'='application'){
 const dir=mkdtempSync(join(tmpdir(),'mind-organizer-')),store=new CoreMindStore(dir),service=new CoreMindService(store),actions=new CoreActions(dir,service);
 let at='2026-11-15T01:00:00.000Z';const runs:{runId:string;contextId:string;active:boolean;status:string;args:Record<string,unknown>;items:unknown[]}[]=[];
 const call:CoreCall=async(target,args)=>{
  if(target==='modules.list')return {items:[{id:identity.moduleId,name:'mind',activeHash:identity.hash}],nextCursor:null};
  if(target==='modules.tools')return {items:[],nextCursor:null};
  if(target==='agent.run'){const run={runId:`run-${runs.length}`,contextId:`context-${runs.length}`,active:true,status:'running',args,items:[]};runs.push(run);return run;}
  const run=runs.find(r=>r.runId===args.runId)!;
  if(target==='agent.read')return {run,items:run.items,nextCursor:null,ended:!run.active,interactions:[]};
  if(target==='agent.stop')return {...run,stopConfirmed:!run.active};
  throw Error('Unexpected gateway');
 };
 service.settings({expectedRevision:0,expectedVisibilityRevision:0,actionKey:'models',patch:{organizerModel:'local/luna',mainModel:'local/main',mainProviderId:'pi-main'}},owner);
 service.ingest({sourceIdentity:'chat',epoch:'one',expectedCheckpointRevision:0,nextCursor:'2',scopeRevision:1,capturedAt:at,coverage:{complete:true},events:[{id:'input',eventId:'input',cursor:'1',object:{kind:actor==='user'?'message':'operation',id:'input',revision:1},kind:actor==='user'?'message':'operation',scope:{},actor,origin:{rootId:'conversation'},occurredAt:at,receivedAt:at,scopeRevision:1,content:{text:actor==='user'?'请修复发送失败':'发送操作失败，错误 unavailable',truncated:false}},{id:'terminal',eventId:'terminal',cursor:'2',object:{kind:'execution',id:'conversation',revision:1},kind:'operation',scope:{},actor:'application',origin:{rootId:'conversation'},occurredAt:at,receivedAt:at,scopeRevision:1,content:{text:JSON.stringify({foregroundActive:false,pendingCommand:false,terminalConfirmed:true}),truncated:false}}]},RUNTIME_ACCESS);
 let runtime=new CoreRuntime(store,service,call,()=>identity,actions,()=>at);
 return {store,service,runs,get runtime(){return runtime;},close(){runtime.close();actions.close();store.close();rmSync(dir,{recursive:true,force:true});}};
}
test('explicit user requests bypass organizer and use the configured main model',async()=>{
 const f=fixture('user');try{await f.runtime.tick();expect(f.runs).toHaveLength(1);expect(f.runtime.journal.outstanding()!.purpose).toBe('understand');expect(f.runs[0]!.args).toMatchObject({providerId:'pi-main',providerOptions:{model:'local/main'}});}finally{f.close();}
});
test('application failures reach the main model directly with the original evidence',async()=>{
 const f=fixture();try{
  await f.runtime.tick();expect(f.runs).toHaveLength(1);
  expect(f.runtime.journal.outstanding()!.purpose).toBe('understand');
  expect(f.runs[0]!.args).toMatchObject({providerId:'pi-main',providerOptions:{model:'local/main'}});
  expect(f.runs[0]!.args.prompt).toContain('发送操作失败，错误 unavailable');
  expect(f.store.read().pursuits).toEqual([]);
 }finally{f.close();}
});

test('application reports retain real caller version, deduplicate stable events and never become user authority',async()=>{
 const {ingestApplicationOperation}=await import('./core-sources');const f=fixture();try{
  const caller={moduleId:'calendar',module:'calendar-app',hash:'c'.repeat(40)},input={eventId:'failed-save',operation:'save',outcome:'failed',page:'/calendar'};
  expect(ingestApplicationOperation(f.store,f.service,caller,input)).toEqual({accepted:true,eventId:'failed-save'});
  ingestApplicationOperation(f.store,f.service,caller,input);
  const evidence=f.store.read().evidence.filter(e=>e.sourceIdentity==='application:calendar');expect(evidence).toHaveLength(1);expect(evidence[0]!.actor).toBe('application');expect(evidence[0]!.content?.text).toContain(caller.hash);
  expect(()=>ingestApplicationOperation(f.store,f.service,caller,{...input,outcome:'succeeded'})).toThrow('different');
  expect(()=>ingestApplicationOperation(f.store,f.service,caller,{...input,moduleId:'other'})).toThrow();expect(f.store.read().pursuits).toEqual([]);
  f.service.settings({expectedRevision:f.store.read().settings.revision,expectedVisibilityRevision:f.store.read().visibilityRevision,actionKey:'pause-learning',patch:{learningEnabled:false}},owner);
  expect(()=>ingestApplicationOperation(f.store,f.service,caller,{...input,eventId:'next'})).toThrow('paused');
 }finally{f.close();}
});
