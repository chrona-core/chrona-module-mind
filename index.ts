import {chrona,on,onDisconnect,ModelError,type Caller,type CallTarget} from 'chrona';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import meta from './meta.json';
import {CoreMindStore,coreDigest} from './core-store';
import {CoreMindService} from './core-service';
import {CoreRuntime,RUNTIME_ACCESS,deliveryRuntimeHooks} from './core-runtime';
import {CoreActions} from './core-actions';
import {CoreTaskView,latestTaskProgress,taskConversationId,taskOwnerAccess} from './core-task-view';
import {artifactToolResult} from './core-artifact';
import {CoreApplication} from './core-application';
import {CoreDelivery,workerDeliveryMaterial,workerDeliverySchema} from './core-delivery';
import {CoreDeliveryAdmission} from './core-delivery-admission';
import {CoreSources} from './core-sources';
import {ApplicationObservations} from './application-observations';
import {CoreObservationCoordinator} from './core-observation';
import {CoreNotifications} from './core-notifications';
import { syncFollowUps } from './core-follow-up';
import {CoreRecovery} from './core-recovery';
import {CoreError,type CoreAccess,type ContextInput} from './core-types';
import {automaticProviderSelection,type CoreCall} from './core-execution';
const store=new CoreMindStore(chrona.paths.data),service=new CoreMindService(store);
let application:CoreApplication|undefined;
const applicationAdapter=()=>application??=new CoreApplication(chrona.paths.data,service,rawCall,self().moduleId,
 pursuitId=>runtime.pendingControl(pursuitId),undefined,{
  request:(key,request)=>chrona.call('approvals.request',request,{mode:'async',key,reply:false}),
  async withdraw(approval,reason){await chrona.call('approvals.withdraw',{approval,reason});},
  async status(target,key){
   try{const state=await chrona.callStatus({target:target as CallTarget,key});return {...state,output:unwrapCall(state.output)};}
   catch(error){if(error instanceof ModelError&&error.code==='not_found')return undefined;throw error;}
  },
 });
const actions=new CoreActions(chrona.paths.data,service,applicationAdapter);
function unwrapCall(value:unknown){
 if(value&&typeof value==='object'&&'json'in value&&typeof value.json==='string')return JSON.parse(value.json) as unknown;
 return value;
}
const rawCall:CoreCall=async(target,args,options)=>unwrapCall(await (chrona.call as CoreCall)(target,args,options));
const recovery=new CoreRecovery(chrona.paths.data,store,service);
const applicationObservations = new ApplicationObservations(store, service);
const notifications=new CoreNotifications(store,rawCall,()=>chrona.dependencies['notify']);
const self=()=>chrona.self;
const runtime:CoreRuntime=new CoreRuntime(store,service,rawCall,self,actions,undefined,{...deliveryRuntimeHooks(()=>delivery,()=>proof),selectProvider:automaticProviderSelection(rawCall),reviewedReads:(moduleId,hash)=>applicationAdapter().reviewedReads(moduleId,hash),readApprovals:id=>applicationAdapter().readApprovals(id,RUNTIME_ACCESS)},self);
const proof=new CoreDeliveryAdmission(chrona.paths.data,runtime.journal);
const delivery:CoreDelivery=new CoreDelivery(chrona.paths.data,service,rawCall,{worker:runRef=>runtime.journal.all().find(e=>e.runId===runRef),verifyAdmission:async r=>proof.verify(r),assertMaySubmit:pursuitId=>{if(runtime.pendingControl(pursuitId))throw new ModelError('conflict','A pending user control holds delivery submission');}});
const observe:CoreCall=(target,args,options)=>runtime.observe(target,args,options,typeof target==='object'&&target.tool==='observation-scope'?'source-control':'source-data');
const sources=new CoreSources(store,service,observe,async()=>{const id=chrona.dependencies['chat'];if(!id)return undefined;const rows=await directoryRows((target,args)=>runtime.observe(target,args,undefined,'source-control'));const row=rows.find(m=>m.id===id||m.name===id);return row?.activeHash?{moduleId:row.id,hash:row.activeHash}:undefined;});
const TOOLS=['overview','detail','settings','context','remember','pursue','control','feedback','forget','applications','delivery','artifact','check','recovery'];
const taskView=new CoreTaskView(store,service,actions,()=>runtime.journal.all(),{chatIdentity:()=>chrona.dependencies['chat'],deliveries:delivery,readApprovals:id=>applicationAdapter().readApprovals(id,RUNTIME_ACCESS)});
const tools=new Set([...TOOLS,'delivery-prepare','updates','progress','action','organized','observe','verdict','admission-verdict','task-view','task-control','follow-up-authorized']);let pagesReady=false,maintaining=false,closed=false;
const log=(event:string,error:unknown)=>console.error(JSON.stringify({component:'mind',event,error:error instanceof Error?error.message.slice(0,500):String(error).slice(0,500)}));
async function directoryRows(call:CoreCall){
 const rows:{id:string;name:string;activeHash:string}[]=[],seen=new Set<string>();let cursor:string|undefined;
 for(let page=0;page<100;page++){
  const result=await call('modules.list',{limit:100,...(cursor?{cursor}:{})}) as {items:{id:string;name:string;activeHash:string}[];nextCursor?:string|null};
  if(!result||!Array.isArray(result.items)||result.items.some(row=>!row||typeof row.id!=='string'||typeof row.name!=='string'))throw Error('Invalid module directory');
  rows.push(...result.items);
  if(!result.nextCursor){if(new Set(rows.map(row=>row.id)).size!==rows.length)throw Error('Ambiguous module directory');return rows;}
  if(typeof result.nextCursor!=='string'||seen.has(result.nextCursor))throw Error('Invalid module directory cursor');seen.add(result.nextCursor);cursor=result.nextCursor;
 }
 throw Error('Module directory exceeds pagination bound');
}
async function verifyObservationSource(caller: Extract<Caller, {kind:'module'}>) {
 const inventory=applicationObservations.needsInventory(caller.moduleId,caller.hash);
 const info=await rawCall('modules.describe',{moduleId:caller.moduleId,...(inventory?{observationInventory:true}:{})});
 if(!object(info)||info.status!=='active'||info.name!==caller.module||info.activeHash!==caller.hash)
  throw new ModelError('conflict','Observation source is not the active application version');
 if(inventory){
  if(!info.observationInventory)throw new ModelError('invalid','The approved version has no observation inventory');
  applicationObservations.register(caller.moduleId,caller.hash,info.observationInventory);
 }
}
function access(caller:Caller|undefined,tool:string,executionRunId?:string):CoreAccess{
 if(caller?.kind==='owner')return {subject:`owner:${caller.via??'local'}`,role:'owner',scopes:[{}]};
 if(caller?.kind==='module'){
  if(caller.moduleId===self().moduleId&&caller.hash===self().hash){const bound=runtime.accessForCaller(`module:${caller.moduleId}:${caller.hash}`,true,executionRunId);if(['remember','pursue','control','feedback','progress','action','delivery','delivery-prepare','organized'].includes(tool)&&!bound.execution)throw new ModelError('forbidden','Only the current kernel-bound Mind execution may mutate understanding or work');return bound;}
  // Web is the explicitly approved owner UI host; only its real kernel principal is accepted, never a JSON owner flag.
  if(caller.moduleId===chrona.dependencies['web']&&['overview','detail','settings','context','control','feedback','forget','remember','pursue','artifact','applications','delivery','check','recovery'].includes(tool))return {subject:`web:${caller.moduleId}:${caller.hash}`,role:'owner',scopes:[{}]};
  return {subject:`module:${caller.moduleId}:${caller.hash}`,role:'application',scopes:[{}]};
 }
 throw new ModelError('forbidden','Mind requires a real owner or approved application caller');
}
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
function omitEmptyStrings(args:Record<string,unknown>,...fields:string[]) {
 for(const field of fields)if(args[field]==='')delete args[field];
}
const findingInput=z.object({recordOnly:z.literal(true),askInOrigin:z.boolean().optional(),actionKey:z.string().min(1).max(512),expectedVisibilityRevision:z.number().int().nonnegative(),
 semanticKey:z.string().min(1).max(512),goal:z.string().min(1).max(8192),completionCriteria:z.array(z.string().min(1).max(8192)).min(1).max(30),
 scope:z.object({projectId:z.string().optional(),sessionId:z.string().optional()}).strict(),evidenceRefs:z.array(z.string().min(1).max(512)).min(1).max(100)}).strict();
function contextInput(args:Record<string,unknown>):ContextInput{
 const scope=typeof args.scope==='string'?{sessionId:args.scope}:object(args.scope)?args.scope:{};
 return {scope,...(args.includeEvidence===true?{includeEvidence:true}:{}),...(typeof args.query==='string'?{query:args.query}:{}),...(typeof args.limit==='number'?{limit:args.limit}:{}),...(typeof args.maxBytes==='number'?{maxBytes:args.maxBytes}:{})};
}
async function publishMind(today: boolean) {
 const moduleId=chrona.dependencies.web;
 if(!moduleId||closed)return false;
 try{
  await chrona.call({moduleId,tool:'publish'},{topic:'mind.updated',payload:{},...(today?{invalidate:['today']}:{})});
  return true;
 }catch(error){log('web_publish_failed',error);return false;}
}
function workbenchStamp() {
 const state=store.inspect(tx=>({pursuits:tx.list('pursuit'),understandings:tx.list('understanding'),checkpoints:tx.list('checkpoint'),settings:tx.settings(),actions:tx.list('action'),candidates:tx.list('candidate'),visibility:tx.meta().visibilityRevision}));
 const work=state.pursuits.map(({id,revision,status,paused,waitFor,nextStep,waitReason,updatedAt})=>({id,revision,status,paused,waitFor,nextStep,waitReason,updatedAt,
  approval:status==='active'&&!paused?applicationAdapter().readApprovals(id,RUNTIME_ACCESS).at(-1):undefined}));
 const today=coreDigest([work,state.actions.map(({id,outcome,originalReceiptRef})=>({id,outcome,originalReceiptRef})),state.candidates.filter(c=>c.state==='applied').map(({id,revision,updatedAt})=>({id,revision,updatedAt})),
  delivery.changeStamp()]);
 const coverage=state.checkpoints.map(({sourceIdentity,epoch,scopeRevision,coverage})=>[sourceIdentity,epoch,scopeRevision,coverage.complete,coverage.gap??null]);
 return {today,overview:coreDigest([today,state.visibility,state.understandings.map(u=>[u.id,u.revision]),coverage,state.settings.revision,applicationAdapter().changeStamp()])};
}
type WorkbenchStamp = ReturnType<typeof workbenchStamp>;
let publishedWorkbench: WorkbenchStamp|undefined;
let pendingWorkbench: WorkbenchStamp|undefined;
let workbenchPublishTimer: ReturnType<typeof setTimeout>|undefined;
let publishingWorkbench=false;
async function flushWorkbench() {
 if(publishingWorkbench)return;
 publishingWorkbench=true;
 try{
  while(pendingWorkbench&&!closed){
   const next=pendingWorkbench;
   if(!await publishMind(next.today!==publishedWorkbench?.today))return;
   publishedWorkbench=next;
   if(pendingWorkbench===next)pendingWorkbench=undefined;
  }
 }finally{publishingWorkbench=false;}
}
function publishWorkbenchChanges() {
 if(closed||!chrona.dependencies.web)return;
 try{
  const next=workbenchStamp();
  if(!publishedWorkbench)publishedWorkbench=next;
  if(next.overview!==(pendingWorkbench??publishedWorkbench).overview){
   pendingWorkbench=publishingWorkbench||next.overview!==publishedWorkbench.overview?next:undefined;
  }
  if(pendingWorkbench&&!publishingWorkbench&&workbenchPublishTimer===undefined){
   // Let the SDK reply to the incoming Web call before publishing back to Web.
   workbenchPublishTimer=setTimeout(()=>{
    workbenchPublishTimer=undefined;
    if(!closed)void flushWorkbench();
   },0);
  }
 }catch(error){log('web_publish_failed',error);}
}
async function register(){
 if(maintaining)return;maintaining=true;
 try{
  if(!pagesReady&&chrona.dependencies['web']){
   const javascript=readFileSync(join(chrona.paths.module,'dist/workspace.js'),'utf8'),css=readFileSync(join(chrona.paths.module,'dist/workspace.css'),'utf8');
   await chrona.call({moduleId:chrona.dependencies.web,tool:'page-set'},{id:'main',title:meta.title,description:meta.descriptionEn,...('icon' in meta?{icon:meta.icon}:{}),
    localizations:{'zh-CN':{title:meta.titleZh,description:meta.description}},layout:'document',javascript,css,props:{view:'overview',moduleId:self().moduleId},tools:TOOLS});
   pagesReady=true;
  }
 }catch(error){log('page_registration_failed',error);}finally{maintaining=false;}
}
let sourceError:string|undefined;
const observationCoordinator:CoreObservationCoordinator=new CoreObservationCoordinator(async()=>{
 if(closed)return;
 try{
  try{if(!store.inspect(tx=>tx.settings().restoreBlocked)){const result=await sources.sync();sourceError=result.coverage.complete?undefined:result.unknowns.join(', ')||result.coverage.gap;}}
  catch(error){log('source_sync_failed',error);sourceError=error instanceof Error?error.message:'Source unavailable';}
  if(closed)return;
  await runtime.refreshCapabilities();
  if(closed)return;
  runtime.cleanupWithdrawn();await applicationAdapter().reconcileReadApprovals();await runtime.tick(false,false);runtime.cleanupWithdrawn();
  await syncFollowUps(store,service,rawCall,chrona.dependencies);
  await notifications.sync();
 }finally{publishWorkbenchChanges();}
},async manual=>{
 runtime.cleanupWithdrawn();if(!observationCoordinator.observing)await applicationAdapter().reconcileReadApprovals();
 const status=await runtime.tick(manual,false,!observationCoordinator.observing);runtime.cleanupWithdrawn();
 return {...status,...(sourceError?{sourceError}:{})};
},Date.now,error=>{log('observation_failed',error);});
async function background(manual=false){
 if(closed)return runtime.view();
 try{
  recovery.guard();
  if(!publishedWorkbench)publishWorkbenchChanges();
  return await observationCoordinator.check(manual);
 }catch(error){log('runtime_failed',error);return {...runtime.view(),error:error instanceof Error?error.message:'Runtime unavailable'};}
 finally{publishWorkbenchChanges();}
}
on('tool',async event=>{
 try{
  if(event.id==='before-agent-start'){
   const {sourceModuleId,conversationId,text,epoch,scopeRevision}=event.args;
   if(event.caller?.kind!=='kernel'||typeof sourceModuleId!=='string'||sourceModuleId!==chrona.dependencies.chat||typeof conversationId!=='string'||typeof text!=='string'||typeof epoch!=='string'||typeof scopeRevision!=='number')
    throw new ModelError('forbidden','Mind hook requires a verified Chat turn');
   const references=store.inspect(tx=>tx.turnReferences(conversationId,sourceModuleId,text,{epoch,scopeRevision}));
   return {result:references.length?{reference:references.join('\n\n')}:{} };
  }
  if(!tools.has(event.id))throw new ModelError('invalid','Unknown Mind tool');
  recovery.guard();const a=event.args,who=['task-view','task-control'].includes(event.id)?taskOwnerAccess(event.caller,event.call?.chain,chrona.dependencies):access(event.caller,event.id,event.call?.executionRunId);let result:unknown;
  if(store.inspect(tx=>tx.settings().restoreBlocked)&&who.role!=='owner'&&['context','updates','detail','artifact','overview'].includes(event.id))throw new CoreError('RESTORE_BLOCKED','Restored memory is unavailable until owner review');
  const command=event.id==='applications'||event.id==='delivery'?a:undefined;
  const changesWorkbench=['task-control','remember','pursue','control','feedback','forget','admission-verdict','verdict','observe','organized','progress','delivery-prepare','action'].includes(event.id)||
   event.id==='recovery'&&a.decision!==undefined||event.id==='settings'&&a.patch!==undefined||
   command?.operation!==undefined&&!['list','detail','tools'].includes(String(command.operation));
  if(changesWorkbench&&!publishedWorkbench)publishWorkbenchChanges();
  switch(event.id){
   case 'context':{
    if(object(a.scope))omitEmptyStrings(a.scope,'projectId','sessionId');
    result=service.context(contextInput(a),who);break;
   }
   case 'task-view':result=taskView.view(a as {id?:string;artifactRef?:string},who);break;
   case 'task-control':result=taskView.control(a as never,who);await runtime.executor.reconcile();break;
   case 'updates':{
    if(event.caller?.kind!=='module'||event.caller.moduleId!==chrona.dependencies['chat'])throw new ModelError('forbidden','Only the bound Chat application may read its conversation updates');
    result=service.conversationUpdates(event.caller.moduleId,String(a.conversationId??''),who,{epoch:a.epoch,scopeRevision:a.scopeRevision});break;
   }
   case 'follow-up-authorized': {
    if(event.caller?.kind!=='module')throw new ModelError('forbidden','Follow-up dispatch requires a channel module');
    const key=String(a.key), session=String(a.session), chat=chrona.dependencies.chat;
    const reply=a.reply===true;
    const route=service.followUpRoute(key,session,reply), source=route?.sourceModuleId;
    if(!route||event.caller.moduleId!==source&&(reply||event.caller.moduleId!==chrona.dependencies.notify))return {result:{allowed:false}};
    const origin=chat&&source?await rawCall({moduleId:chat,tool:'channel-origin'},{id:session}):null;
    return {result:{allowed:!!origin&&typeof origin==='object'&&'moduleId' in origin&&origin.moduleId===source&&'admission' in origin&&origin.admission===route.sourceAdmission&&service.followUpRoute(key,session,reply)?.sourceAdmission===route.sourceAdmission}};
   }
   case 'overview':{
    const overview=service.overview({limit:typeof a.limit==='number'?a.limit:50,...(typeof a.after==='string'&&a.after!==''?{after:a.after}:{})},who);
    const state=store.read();
    const items=event.caller?.kind==='module'&&event.caller.moduleId===chrona.dependencies['web'] ? overview.items.map(item=>{
     if(!('goal'in item))return item;
     const read=item.status==='active'&&!item.paused ? applicationAdapter().readApprovals(item.id,who).at(-1) : undefined;
     const awaitingRead=read?.status==='unknown'&&read.reason==='awaiting-read-approval'&&item.revision<=read.revision+1;
     return {...item,summary:latestTaskProgress(state,item)?.summary,
      ...(awaitingRead?{needsDecision:true,waitReason:'等待批准此次应用读取。'}:{})};
    }) : overview.items;
    const health=runtime.view();
    result={...overview,items,health:{...health,applicationObservations:applicationObservations.view()},notifications:notifications.view(),budget:health.budget,sources:state.checkpoints,deliveries:who.role==='owner'?delivery.list({limit:50},who).items:[],applications:runtime.capabilities?.modules.map(m=>({id:m.id,name:m.name,activeHash:m.activeHash??null}))??[],autonomousPublishing:health.autonomousPublishing,recovery:recovery.status()};break;
   }
   case 'detail':{
    const id=String(a.id??''),state=store.read();
    const kind=state.pursuits.some(p=>p.id===id)?'pursuit':state.understandings.some(u=>u.id===id)?'understanding':'evidence';
    const {item:detail,evidence}=service.detailWithEvidence({kind,id},who);
    const artifacts=kind==='pursuit'?actions.list(id,who):[];
    const pursuit=state.pursuits.find(p=>p.id===id);
    const workbench=pursuit&&event.caller?.kind==='module'&&event.caller.moduleId===chrona.dependencies['web']
     ? {summary:latestTaskProgress(state,pursuit)?.summary,conversationId:taskConversationId(state,pursuit,chrona.dependencies['chat'])} : {};
    // Agent tool results have a bounded journal; read document bodies through artifact.
    result={...detail,...workbench,evidence,
     artifacts:who.role==='owner'?artifacts.map(d=>actions.read(d.ref,who)):artifacts,
     ...(kind==='pursuit'?{readApprovals:applicationAdapter().readApprovals(id,who)}:{})};
    break;
   }
   case 'recovery':{result=Object.keys(a).length?recovery.review(a as never,who):recovery.status();break;}
   case 'settings':{
    if(a.patch===undefined)result=service.settings(undefined,who);
    else {
     const {patch,revision}=a;
     if(!object(patch)||typeof revision!=='number')throw new ModelError('invalid','A settings patch object and current revision are required');
     const state=store.read();result=service.settings({expectedRevision:revision,expectedVisibilityRevision:state.visibilityRevision,actionKey:`settings:${coreDigest([who.subject,revision,patch])}`,patch},who);await runtime.executor.reconcile();
    }break;
   }
   case 'remember':case 'pursue':case 'control':case 'feedback':{
    const mutation=a;
    if(object(mutation.scope))omitEmptyStrings(mutation.scope,'projectId','sessionId');
    if(event.id==='remember'||event.id==='pursue'){
     if(mutation.expectedRevision===0)omitEmptyStrings(mutation,'id');
     omitEmptyStrings(mutation,event.id==='remember'?'expiresAt':'nextStep');
    }
    if(event.id==='pursue'&&mutation.recordOnly===true){
     const run=runtime.journal.outstanding();
     if(run?.purpose!=='understand'||!who.execution||run.runId!==who.execution.runRef)
      throw new ModelError('forbidden','A current Mind understanding execution is required');
     const finding=findingInput.safeParse(mutation);
     if(!finding.success)throw new ModelError('invalid','Expected a bounded finding with source evidence and observable completion criteria');
     const {recordOnly: _recordOnly,...fields}=finding.data;
     result=service.recordFinding(fields,who,run.evidenceRefs??[]);
     break;
    }
    result=who.role==='owner'?service[event.id](mutation as never,who):runtime.admission.enqueue(event.id,mutation,who);
    if(event.id==='control')await runtime.executor.reconcile();break;
   }
   case 'forget':{
    const forgotten=service.forget(a as never,who);runtime.cleanupWithdrawn();await runtime.executor.reconcile();const cleanup=runtime.cleanupWithdrawn(),applicationCleanup=cleanup.application;
    const deferred=cleanup.deferred;
    result={...forgotten,value:{...forgotten.value,cleanup:{...forgotten.value?.cleanup,mind:deferred?'deferred-original-command':applicationCleanup?.checkpoint==='busy'?'deferred-checkpoint':'complete',deferredCommands:deferred,...(applicationCleanup?{application:applicationCleanup}:{}),...(cleanup.delivery?{delivery:cleanup.delivery}:{})}}};break;
   }
   case 'admission-verdict':{if(event.caller?.kind!=='module'||event.caller.moduleId!==self().moduleId||event.caller.hash!==self().hash||!event.call?.executionRunId)throw new ModelError('forbidden','Kernel-bound independent semantic verifier required');result=runtime.admission.verdict(a as never,{...event.caller,runId:event.call.executionRunId});break;}
   case 'verdict':{if(event.caller?.kind!=='module'||event.caller.moduleId!==self().moduleId||event.caller.hash!==self().hash)throw new ModelError('forbidden','Independent verifier identity required');if(!event.call?.executionRunId)throw new ModelError('forbidden','Kernel-bound verifier run required');result=runtime.verdict(a as never,{...event.caller,runId:event.call.executionRunId});break;}
   case 'observe':{
    if(event.caller?.kind!=='module'||event.caller.moduleId===self().moduleId)throw new ModelError('forbidden','A source application caller is required');
    await verifyObservationSource(event.caller);
    result=applicationObservations.receive(event.caller,a.report);break;
   }
   case 'organized':{if(!who.execution||event.caller?.kind!=='module'||!event.call?.executionRunId)throw new ModelError('forbidden','Bound organizer required');result=runtime.organizer.result(a,event.call.executionRunId);break;}
   case 'progress':{
    await runtime.bindResponsibility();
    const progress=a,runId=event.call?.executionRunId;
    omitEmptyStrings(progress,'wakeOnResultOf','nextCheckAt','wakeOnCapability','originalReceiptRef','uncertainty','nextStep','waitReason');
    if (progress.nextCheckAt !== undefined && typeof progress.originalReceiptRef === 'string' &&
      progress.originalReceiptRef.startsWith('mind-application:') && applicationAdapter().readReceipt(progress.originalReceiptRef, who).adapterId.startsWith('once:'))
     throw new CoreError('INVALID_INPUT','定时复查需要已有的读取授权。单次批准的结果可以作为证据。');
    const caller=access(event.caller,event.id,runId);
    runtime.assertProgressStatus(runId,progress.desiredStatus,progress.waitFor);
    result=service.progress(runtime.workerMutation(progress,runId) as never,caller);break;
   }
   case 'applications':{
    const mutation=a;
    const operation=mutation.operation??'list';
    if(who.role!=='owner'&&!who.execution)throw new ModelError('forbidden','Only the owner or current bound Mind worker may inspect applications');
    if(operation==='list')result=await applicationAdapter().list(who);
    else if(operation==='tools'){
     if(typeof mutation.moduleId!=='string'||!mutation.moduleId.trim()||mutation.moduleId.length>512)throw new ModelError('invalid','Expected an exact application moduleId');
     result=await applicationAdapter().readOnlyTools(mutation.moduleId);
    }else {
     if(who.role!=='owner')throw new ModelError('forbidden','Only the owner may configure reviewed application actions');
     if(operation==='grant')result=await applicationAdapter().grant(mutation as never,who);
     else if(operation==='revoke')result=applicationAdapter().revoke(String(mutation.adapterId??''),who);
     else throw new ModelError('invalid','Expected applications operation list, tools, grant or revoke');
    }break;
   }
   case 'delivery-prepare':{
    const runId=event.call?.executionRunId,worker=runtime.journal.outstanding();
    if(who.role!=='runtime'||!who.execution||!runId||worker?.runId!==runId||!worker.subject)throw new ModelError('forbidden','Only the current kernel-bound Mind worker may prepare delivery');
    const request=workerDeliverySchema.safeParse(a);
    if(!request.success)throw new ModelError('invalid',`Invalid delivery material: ${request.error.issues.map(issue=>issue.path.join('.')||'arguments').join(', ')}`);
    const {admissionId}=request.data,pursuitId=worker.subject;
    const author=(await directoryRows(rawCall)).find(row=>row.name==='author'&&row.activeHash);
    if(!author)throw new ModelError('unavailable','Active Author version is unavailable');
    if(runtime.pendingControl(pursuitId))throw new ModelError('conflict','A pending user control holds delivery preparation');
    await runtime.bindResponsibility();
    const pursuit=store.inspect(tx=>tx.get('pursuit',pursuitId));
    if(!pursuit)throw new ModelError('conflict','Current pursuit is unavailable');
    const material=workerDeliveryMaterial(request.data,await runtime.executor.observeResults(runId),{moduleId:author.id,hash:author.activeHash});
    const key=`delivery:${coreDigest(admissionId)}`;
    result=await delivery.prepare(runtime.workerMutation({pursuitId,actionKey:key,requestKey:key,admissionId,author:{moduleId:author.id,hash:author.activeHash},items:[material],criteria:pursuit.completionCriteria},runId),access(event.caller,event.id,runId));
    break;
   }
   case 'delivery':{
    const {operation,...parameters}=command??{};
    if(typeof operation!=='string'||!['list','detail','submit','reconcile','withdraw'].includes(operation))throw new ModelError('invalid','Expected delivery operation list, detail, submit, reconcile or withdraw');
    if(who.role!=='owner')throw new ModelError('forbidden','Only the actual owner coordinator may inspect or submit delivery');
     const allowed=operation==='list'?['limit','after','pursuitId']:['id'];
    if(Object.keys(parameters).some(key=>!allowed.includes(key)))throw new ModelError('invalid','Unexpected delivery fields');
    if(operation==='list'){
     omitEmptyStrings(parameters,'after');
     result=delivery.list(parameters as never,who);
    }
    else if(typeof parameters.id!=='string'||!parameters.id)throw new ModelError('invalid','Delivery id required');
    else if(operation==='detail')result=delivery.detail(parameters.id,who);
    else if(operation==='submit'){
     const current=delivery.detail(parameters.id,who);
     if(current.status!=='submit-unknown'&&!current.receipt&&runtime.pendingControl(current.pursuitId))throw new ModelError('conflict','A pending user control holds delivery submission');
     result=await delivery.submit(parameters.id,who);
    }
    else if(operation==='reconcile')result=await delivery.reconcile(parameters.id,who);
    else result=delivery.withdraw(parameters.id,who);
    break;
   }
   case 'action':{
    await runtime.bindResponsibility();
    omitEmptyStrings(a,'adapterId','fromReceipt');
    const mutation=runtime.workerMutation(a,event.call?.executionRunId);
    if (mutation.target === 'application-read' && mutation.applicationTarget !== undefined) {
     if (!event.call?.executionRunId) throw new CoreError('FORBIDDEN', 'One-time reads require an active Mind Run');
     mutation.actionKey = `read:${event.call.id}`;
    }
    if(typeof mutation.pursuitId==='string'&&runtime.pendingControl(mutation.pursuitId))throw new ModelError('conflict','A pending user control is being checked; guarded effects are held');
    const bound=access(event.caller,event.id,event.call?.executionRunId);
    const applicationEffect=mutation.target==='application-write'?'write':mutation.target==='application-read'?'read':undefined;
    const checkExecution = () => {
     if (!access(event.caller,event.id,event.call?.executionRunId).execution)
      throw new CoreError('FORBIDDEN','当前调查已停止或证据已撤回，本次读取已取消。');
    };
    const outcome=applicationEffect?await actions.applicationRead({...mutation,effect:applicationEffect} as never,bound,event.call?.deadlineAt,checkExecution):actions.create(mutation as never,bound);
    result='body' in outcome?artifactToolResult(outcome):outcome;
    break;
   }
   case 'artifact':{
    const document=actions.read(String(a.ref),who,{full:a.full===true});
    result=who.role==='owner'&&a.offset===undefined?document:artifactToolResult(document,a.offset as number|undefined);
    break;
   }
   case 'check':if(who.role!=='owner')throw new ModelError('forbidden','Only the owner can manually check');result=await background(true);break;
  }
  if(changesWorkbench)publishWorkbenchChanges();
  return {result:{json:JSON.stringify(result)}};
 }catch(error){
  log(event.id,error);
  if(error instanceof ModelError)throw error;
  if(error instanceof CoreError){
   if(event.id==='admission-verdict'||event.id==='verdict')
    throw new ModelError(error.code==='INVALID_INPUT'?'invalid':error.code.toLowerCase(),error.message);
   return {result:{json:JSON.stringify({error:{code:error.code,message:error.message}})}};
  }
  throw new ModelError('failed',error instanceof Error?error.message:'Mind operation failed');
 }
});
on('activated',async()=>{pagesReady=false;await register();return {};});
const reconciliationTimer=setInterval(()=>{void background();},10000),registrationTimer=setInterval(()=>{void register();},60000);
onDisconnect(()=>{closed=true;clearTimeout(workbenchPublishTimer);clearInterval(reconciliationTimer);clearInterval(registrationTimer);void observationCoordinator.settled().catch(error=>log('observation_shutdown_failed',error)).finally(()=>{delivery.close();proof.close();runtime.close();notifications.close();actions.close();application?.close();store.close();});});
void register().then(()=>{if(!closed)void background();});
