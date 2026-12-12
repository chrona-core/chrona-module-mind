import { understandPrompt } from './prompts/understand';
import { isObservationContradiction } from './application-observations';
import { workPrompt } from './prompts/work';
import {CoreOrganizer} from './core-organizer';
import {hasTerminalObservation,mainModelSelection} from './core-execution';
import {Database} from 'bun:sqlite';
import {join} from 'node:path';
import {CORE_DATABASE_FILE,coreDigest,type CoreMindStore} from './core-store';
import { scopeCovers, type CoreMindService } from './core-service';
import { canSchedulePursuit } from './core-pursuit-transition';
import { CoreError, type ContextResult, type CoreAccess, type CoreState, type Pursuit, type ReleaseInput } from './core-types';
import { CoreExecutionJournal, CoreExecutor, type CoreCall, type Execution, type ExecutionHooks } from './core-execution';
import { readCapabilities,selectMindTools } from './core-capabilities';
import {mindPromptCapabilities,mindPromptDelivery,type DeliveryOutcome} from './core-prompt';
import type { CoreActions } from './core-actions';
import {CoreVerification,type VerdictInput} from './core-verification';
import {CoreAdmission} from './core-admission';
import type {CoreDelivery,DeliveryRecord} from './core-delivery';
import type {CoreDeliveryAdmission} from './core-delivery-admission';
import {CoreObservationBudget,ObservationBudgetError,OBSERVATION_CAPACITY,OBSERVATION_WINDOW_MS,SOURCE_RESERVE,type ObservationPriority} from './core-observation';

const TOKEN_COLLECTION_FIELDS=['collection.runs.completedAt','collection.applications.completedAt','collection.timerFailed'];

export const RUNTIME_ACCESS:CoreAccess={subject:'mind:runtime',role:'runtime',scopes:[{}]};
const json=(v:unknown)=>JSON.stringify(v);
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const contextRefs = (context: Pick<ContextResult, 'evidence' | 'understandings' | 'pursuits' | 'feedback'>): NonNullable<Execution['contextRefs']> => ({
 evidence: context.evidence.map(e => e.id), understandings: context.understandings.map(u => u.id),
 pursuits: context.pursuits.map(p => p.id), feedback: context.feedback.map(f => f.id),
});
const unwrap=(v:unknown)=>object(v)&&typeof v.json==='string'?JSON.parse(v.json) as unknown:v;
const RUN_PROMPT_LIMIT = 200000;
const CHAT_IDLE_MS = 20 * 60_000;
const EVIDENCE_MAX_AGE_MS = 24 * 60 * 60_000;
const evidenceRoot = (e: CoreState['evidence'][number]) => json([e.sourceIdentity,e.epoch,e.scopeRevision,e.origin.rootId]);
const evidenceOrder = (a: CoreState['evidence'][number], b: CoreState['evidence'][number]) =>
 Date.parse(a.occurredAt)-Date.parse(b.occurredAt) || Date.parse(a.receivedAt)-Date.parse(b.receivedAt) ||
 a.cursor.length-b.cursor.length || a.cursor.localeCompare(b.cursor);
const pendingDeliveryOutcome = ({status,receipt,directory}:DeliveryOutcome) => (status==='submit-unknown'||!!receipt) && receipt?.state!=='rejected' &&
 !receipt?.members.every(i=>i.selected&&directory.some(m=>m.id===i.moduleId&&m.name===i.name&&m.status==='active'&&m.activeHash===i.hash));
const workEvidence = (e:CoreState['evidence'][number],maxLength?:number) => {
 const sourceText=e.content?.text,text=maxLength===undefined?sourceText:sourceText?.slice(0,maxLength);
 return {evidenceId:e.id,at:e.occurredAt,actor:e.actor,kind:e.kind,sourceIdentity:e.sourceIdentity,
  eventId:e.eventId,object:e.object,origin:e.origin,text,artifactRefs:e.content?.artifactRefs,truncated:!!e.content?.truncated||text!==sourceText};
};
type Schedule={subject:string;basis:string;attempts:number;last_id:string;settled_at:string|null;next_retry_at:string|null;error:string|null;retryable:number};
export type RuntimeHooks={
 /** Trusted integration only: saved terminal facts are still intact and responsibility is still held. */
 beforeSettle?:(execution:Execution)=>Promise<string|void>;
 blockedPursuit?:(pursuitId:string)=>boolean;
 selectProvider?:ExecutionHooks['selectProvider'];
 readApprovals?:(pursuitId:string)=>{ref:string;status:string;reason?:string;expiresAt:string;revision:number;hasResult:boolean}[];
 /** Existing delivery facts for bounded repair and workspace continuation; no second outcome store. */
 deliveryOutcomes?:()=>DeliveryOutcome[];
 cleanupWithdrawn?:()=>{deferred:number};
 reviewedReads?:(moduleId:string,activeHash:string)=>{id:string;tool:string;params:Record<string,unknown>}[];
 /** Trusted coordinator only; recheck mutable settings/controls at dispatch. */
 advanceDeliveries?:(maySubmit:(pursuitId:string)=>boolean)=>Promise<void>;
};
/** Private coordinator wiring. None of these hooks is reachable through tool JSON. */
export function deliveryRuntimeHooks(delivery:()=>CoreDelivery,proof:()=>CoreDeliveryAdmission):RuntimeHooks{
 const coordinator:CoreAccess={subject:'mind:delivery-maintenance',role:'owner',scopes:[{}]};
 const records=()=>{
  const result:DeliveryRecord[]=[];let after:string|undefined;
  do{const page=delivery().list({limit:50,...(after?{after}:{})},coordinator);for(const item of page.items)result.push(delivery().detail(item.id,coordinator));after=page.nextCursor??undefined;}while(after);
  return result;
 };
 return {
  beforeSettle:async e=>{
   // Withdraw stale authorizations before attempting proof capture; a forget must never wedge settlement.
   delivery().cleanupWithdrawn();
   let proofError:unknown;
   try{proof().capture(e);}catch(error){proofError=error;}
   const pending=records().filter(r=>!r.withdrawn&&r.status==='awaiting-worker-proof'&&r.worker.executionId===e.id&&r.worker.runId===e.runId);
   if(!pending.length)return;
   let captureError:unknown;
   try{await delivery().capture(e);}catch(error){captureError=error;}
   // A terminal, reconciled worker cannot produce more proof. Unknown effects never reach this hook.
   let failure:string|undefined;
   for(const r of pending){
    const captured=delivery().detail(r.id,coordinator);
    let reason=captureError instanceof Error?captureError.message:captureError?String(captureError):proofError instanceof Error?proofError.message:proofError?String(proofError):captured.status==='awaiting-worker-proof'?`Worker ended ${e.terminalStatus??e.status} without complete authenticated stage proof`:null;
    if(!reason)try{proof().verify(captured);}catch(error){reason=error instanceof Error?error.message:String(error);}
    if(reason){failure=reason;delivery().withdraw(r.id,coordinator);console.error(json({component:'mind',event:'delivery_preparation_unproven',executionId:e.id,deliveryId:r.id,error:reason}));}
   }
   return failure;
  },
  advanceDeliveries:async maySubmit=>{
   const pending=records();
   for(const r of pending){
    if(!pendingDeliveryOutcome(r))continue;
    try{await delivery().reconcile(r.id,coordinator);}
    catch(error){console.error(json({component:'mind',event:'delivery_reconcile_failed',deliveryId:r.id,error:error instanceof Error?error.message:String(error)}));}
   }
   try{await delivery().expireStaleAuthor(pending);}
   catch(error){console.error(json({component:'mind',event:'delivery_author_refresh_failed',error:error instanceof Error?error.message:String(error)}));}
   for(const r of pending){
    if(r.withdrawn||r.receipt||r.status!=='coordinator-ready'||!maySubmit(r.pursuitId))continue;
    try{await delivery().submit(r.id,coordinator,()=>maySubmit(r.pursuitId));}
    catch(error){console.error(json({component:'mind',event:'delivery_auto_submit_failed',deliveryId:r.id,error:error instanceof Error?error.message:String(error)}));}
   }
  },
  blockedPursuit:id=>delivery().pendingFor(id),
  deliveryOutcomes:()=>records().filter(r=>!r.withdrawn||r.status==='submit-unknown'||r.receipt).map(({
   id,pursuitId,worker,status,withdrawn,observation,actionKey,author,requestKey,admissionId,materials,receipt,payload,directory,updatedAt,
  })=>({id,pursuitId,worker,status,withdrawn,observation,actionKey,author,requestKey,admissionId,materials,receipt,payload,directory,updatedAt})),
  cleanupWithdrawn:()=>{
   delivery().cleanupWithdrawn();let deferred=0;
   // Refresh earlier deferred erasures after an in-flight command or WAL reader has finished.
   for(const r of records())if(r.withdrawn&&r.cleanup.startsWith('deferred'))if(delivery().withdraw(r.id,coordinator).cleanup.startsWith('deferred'))deferred++;
   return {deferred};
  },
 };
}
export class CoreRuntime {
 private readonly receipts:Database;private readonly legacyCapabilityDigest:string|null;
 readonly observationBudget:CoreObservationBudget;readonly organizer:CoreOrganizer;
 private capabilityRefresh?:Promise<void>;private nextCapabilityRefresh=0;private capabilityCredits=2;
 readonly journal:CoreExecutionJournal;readonly executor:CoreExecutor;readonly verification:CoreVerification;readonly admission:CoreAdmission;
 private deliveryBusy=false;private busy=false;private checkingWaiting=false;
 lastError:string|null=null;lastCheckAt:string|null=null;
 capabilities:Awaited<ReturnType<typeof readCapabilities>>|null=null;
 constructor(
  readonly store:CoreMindStore,readonly service:CoreMindService,private readonly call:CoreCall,
  private readonly self:()=>{moduleId:string;hash:string},private readonly actions:CoreActions,
  private readonly clock:()=>string=()=>new Date().toISOString(),private readonly hooks:RuntimeHooks={},
  executionIdentity:()=>Execution['principal']=self,
 ){
  this.journal=new CoreExecutionJournal(store.directory,()=>mainModelSelection(store.read().settings));
  this.journal.db.exec('CREATE TABLE IF NOT EXISTS verification_pending(id TEXT PRIMARY KEY,candidate_id TEXT NOT NULL,worker_id TEXT NOT NULL,handled INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS runtime_releases(action_key TEXT PRIMARY KEY,json TEXT NOT NULL);');
  this.receipts=new Database(join(store.directory,CORE_DATABASE_FILE),{readonly:true});
  this.journal.db.exec(`CREATE TABLE IF NOT EXISTS runtime_observations(day TEXT PRIMARY KEY,used INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS runtime_schedule(subject TEXT NOT NULL,basis TEXT NOT NULL,attempts INTEGER NOT NULL,last_id TEXT NOT NULL,settled_at TEXT,next_retry_at TEXT,error TEXT,retryable INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(subject,basis));
   CREATE TABLE IF NOT EXISTS runtime_resumes(subject TEXT PRIMARY KEY,revision INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS runtime_identity(id INTEGER PRIMARY KEY,digest TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS runtime_wait_checks(subject TEXT PRIMARY KEY,basis TEXT NOT NULL,checked_at TEXT NOT NULL,changed_digest TEXT);
   CREATE TABLE IF NOT EXISTS runtime_understood(evidence_id TEXT PRIMARY KEY);
   CREATE TABLE IF NOT EXISTS runtime_understanding_pending(run_id TEXT PRIMARY KEY, refs TEXT NOT NULL);`);
  this.organizer=new CoreOrganizer(store,this.journal);
  this.observationBudget=new CoreObservationBudget(this.journal.db,this.clock);
  this.legacyCapabilityDigest=(this.journal.db.query('SELECT digest FROM runtime_identity WHERE id=1').get() as {digest:string}|null)?.digest??null;
  const selectProvider=hooks.selectProvider;
  this.verification=new CoreVerification(store.directory,{store,actions,call,self,executionIdentity,selectProvider,lifecycleFacts:id=>this.lifecycleFacts(id),hasActiveRun:()=>false});
  this.admission=new CoreAdmission(store,call,self,(operation,input,access)=>this.service[operation](input as never,access),{executionIdentity,selectProvider,blocksRequest:request=>{
   const worker=this.journal.outstanding(), verifier=this.verification.outstanding();
   return !!(worker?.runId&&worker.runId===request.access.execution?.runRef)||request.operation==='control'&&
    (worker?.subject===request.input.id||verifier?.subject===request.input.id);
  }});
  this.executor=new CoreExecutor(this.journal,call,{identity:executionIdentity,selectProvider,current:e=>this.current(e),settle:e=>this.settle(e),admitted:async()=>{await this.bindResponsibility();}});
 }
 private contextAvailable(e: Execution, state: CoreState) {
  if (state.settings.restoreBlocked) return false;
  const refs = e.contextRefs;
  if (!refs) return state.visibilityRevision === e.visibilityRevision;
  const live = new Set(state.evidence.filter(item => !item.retractedAt && !item.expiredAt).map(item => item.id));
  return [...(e.evidenceRefs ?? []), ...refs.evidence].every(id => live.has(id)) &&
   refs.understandings.every(id => state.understandings.some(item => item.id === id && item.status !== 'retracted')) &&
   refs.pursuits.every(id => state.pursuits.some(item => item.id === id && item.goal)) &&
   refs.feedback.every(id => state.feedback.some(item => item.id === id));
 }
 private current(e:Execution){
  const s=this.store.read();
  if(!s.settings.enabled||s.settings.restoreBlocked||!this.contextAvailable(e,s))return false;
  if(e.purpose==='understand'||e.purpose==='organize'){
   const refs=e.evidenceRefs??[];
   if(!s.settings.learningEnabled||!this.sourceReady(refs,s))return false;
   if(e.purpose==='organize')return true;
   const chat=s.evidence.filter(item=>refs.includes(item.id)&&item.sourceKind==='chat').sort(evidenceOrder);
   const latest=chat.at(-1);
   if(!latest)return true;
   if(e.status==='prepared'&&Date.parse(this.clock())-Date.parse(latest.occurredAt)>EVIDENCE_MAX_AGE_MS)return false;
   return !s.evidence.some(item=>item.sourceKind==='chat'&&!item.retractedAt&&!item.expiredAt&&
    (item.actor==='user'||item.actor==='assistant')&&evidenceRoot(item)===evidenceRoot(latest)&&evidenceOrder(item,latest)>0);
  }
  const p=s.pursuits.find(item=>item.id===e.subject);
  return !!p&&!this.pendingControl(p.id)&&!p.paused&&!p.currentActor?.stopRequested&&p.status!=='ended'&&p.revision===e.revision&&
   this.sourceReady([...this.pursuitRefs(p,s),...(e.evidenceRefs??[])],s);
 }
 accessForCaller(subject:string,selfCaller:boolean,executionRunId?:string):CoreAccess{
  const e=this.journal.outstanding();const access:CoreAccess={subject,role:selfCaller?'runtime':'application',scopes:[{}]};
  // The only execution granted by this adapter is the persisted, current, unique Mind-owned run.
  if(selfCaller&&e?.runId&&!e.stopRequested&&executionRunId===e.runId&&this.current(e))access.execution={actor:'mind',runRef:e.runId,visibilityRevision:e.visibilityRevision};return access;
 }
 assertProgressStatus(runId:string|undefined,status:unknown,waitFor:unknown){
  const execution=this.journal.outstanding();
  if(execution?.runId===runId&&execution?.evidenceRefs?.length&&!execution.resultMode&&execution.purpose!=='understand'&&execution.purpose!=='organize'
   &&status!=='done'&&(status!=='waiting'||!['permission','verification','user'].includes(String(waitFor))))throw new CoreError('INVALID_INPUT','Foreground reconciliation requires verified completion or a specific remaining blocker');
 }
 /** Startup directory discovery must not delay original-command recovery. */
 async reconcileOriginals(){
  if(this.busy)return this.view();this.busy=true;
  try{
   this.lastCheckAt=this.clock();
   for(const executor of [this.executor,this.verification.executor,this.admission.executor]){
    const existing=executor.journal.outstanding();
    // A prepared command has no dispatch intent; it still needs a fresh identity.
    if(existing&&existing.status!=='prepared')await executor.reconcile(this.lastCheckAt);
   }
   this.recordSettled();this.reconcileReleases();
  }finally{this.busy=false;}
  await this.advanceDeliveries(false);
  return this.view();
 }
 /** Directory I/O never owns the execution reconciliation guard. */
 async tick(manual=false,discover=true,dispatch=true){
  if(discover){await this.reconcileTick(manual,false,!dispatch);await this.refreshCapabilities();}
  if(dispatch)await this.refreshWaitingChecks();
  await this.reconcileTick(manual,dispatch);
  await this.advanceDeliveries(dispatch);
  return this.view();
 }
 async refreshCapabilities(){
  if(this.capabilityRefresh)return this.capabilityRefresh;
  if(Date.parse(this.clock())<this.nextCapabilityRefresh)return;
  if(!this.store.read().settings.enabled||this.store.read().settings.restoreBlocked)return;
  this.nextCapabilityRefresh=Date.parse(this.clock())+OBSERVATION_WINDOW_MS;
  // A multi-page scan must accumulate enough credits to finish. Otherwise every
  // minute could spend its replenishment rereading the same incomplete prefix.
  if(this.observationBudget.view().remaining<this.capabilityCredits+SOURCE_RESERVE){this.observationBudget.defer(`capability discovery: waiting for ${this.capabilityCredits} credits plus source reserve`);return;}
  const refresh=(async()=>{
   let requested=0;
   try{
    // Publish only after both complete paginated scans succeed.
    const next=await readCapabilities((target,args,options)=>{requested++;return this.observe(target,args,options);});
    this.capabilities=next;this.capabilityCredits=requested;
    // Successful results are reusable for sixty seconds after publication.
    this.nextCapabilityRefresh=Date.parse(this.clock())+OBSERVATION_WINDOW_MS;
    this.lastError=null;
   }catch(error){
    if(error instanceof ObservationBudgetError)this.capabilityCredits=Math.min(OBSERVATION_CAPACITY-SOURCE_RESERVE,Math.max(this.capabilityCredits,requested*2));
    this.lastError=error instanceof Error?error.message.slice(0,500):String(error).slice(0,500);
    console.error(json({component:'mind',event:'capability_refresh_failed',error:this.lastError}));
   }
  })();
  this.capabilityRefresh=refresh;
  try{await refresh;}finally{if(this.capabilityRefresh===refresh)this.capabilityRefresh=undefined;}
 }
 private async reconcileTick(manual:boolean,dispatch:boolean,admit=true){
  if(this.busy)return this.view();this.busy=true;
  try{
   this.lastCheckAt=this.clock();this.recordSettled();this.reconcileReleases();
   const verifier=this.verification.outstanding();
   if(verifier&&this.pendingControl(verifier.subject)){
    verifier.stopRequested=true;this.verification.journal.save(verifier);
   }
   await this.executor.reconcile(this.lastCheckAt);this.recordSettled();
   await this.verification.reconcile(this.lastCheckAt);await this.applyVerification();
   if(admit||this.admission.outstanding())await this.admission.tick(this.lastCheckAt);
   this.recordUnderstood();if(this.journal.outstanding())return this.view();
   const state=this.store.read();if(!dispatch||!state.settings.enabled||state.settings.restoreBlocked)return this.view();
   this.captureResumes();this.service.maintain(RUNTIME_ACCESS);this.journal.prune(this.lastCheckAt,new Set(this.pendingVerifications().map(row=>row.worker_id)));
   if(!this.capabilities)return this.view();
   const sourceReady=(refs:string[])=>this.sourceReady(refs,state);
   const previous=this.journal.all(), pendingAdmission=this.admission.pendingTargetsAndEvidence();
   for(const outcome of this.hooks.deliveryOutcomes?.()??[]){
    if(outcome.status!=='failed')continue;
    const worker=previous.find(e=>e.id===outcome.worker.executionId&&e.subject===outcome.pursuitId);
    if(worker)this.continueAfter(worker,`Delivery failed before acceptance: ${outcome.observation}`);
   }
   let pursuitStarted=false;
   for(const p of state.pursuits){
    if(!canSchedulePursuit(p)||pendingAdmission.targets.has(p.id)||this.pendingControl(p.id)||this.hooks.blockedPursuit?.(p.id)||
     !sourceReady(this.pursuitRefs(p,state))||!this.retryReady(p,state))continue;
    if(await this.startPursuit(p)){pursuitStarted=true;break;}
   }
   const last=previous.filter(e=>e.purpose==='understand'&&e.settled).at(-1);
   // Consume only evidence actually included in a successful understanding run; a concurrent foreground may finish later.
   const understood=new Set((this.journal.db.query('SELECT evidence_id FROM runtime_understood').all() as {evidence_id:string}[]).map(row=>row.evidence_id));
   const pendingUnderstanding=this.journal.db.query('SELECT refs FROM runtime_understanding_pending').all() as {refs:string}[];
   for(const row of pendingUnderstanding)for(const id of JSON.parse(row.refs) as string[])understood.add(id);
   const admission=this.admission.outstanding();
   const reviewingControl=admission&&this.admission.view(admission.subject).operation==='control';
   const now=Date.parse(this.lastCheckAt);
   if(state.settings.learningEnabled&&!pursuitStarted&&!reviewingControl&&(manual||!last||now-Date.parse(last.createdAt)>=60000)){
    const live=state.evidence.filter(e=>!e.retractedAt&&!e.expiredAt&&e.sourceIdentity!=='mind-owner'&&e.object.kind!=='execution'&&
     now-Date.parse(e.occurredAt)<=EVIDENCE_MAX_AGE_MS);
    const sessions=new Map<string,CoreState['evidence']>();
    for(const e of live){
     if(e.sourceKind!=='chat')continue;
     const key=evidenceRoot(e), messages=sessions.get(key)??[];
     messages.push(e);sessions.set(key,messages);
    }
    const isPending=(e:CoreState['evidence'][number])=>{
     const contradiction=e.sourceKind==='application'&&e.kind==='result'&&isObservationContradiction(e.eventId);
     return (e.actor==='user'||e.kind==='operation'||contradiction)&&!understood.has(e.id)&&!pendingAdmission.evidence.has(e.id);
    };
    for(const [key,messages] of sessions){
     messages.sort(evidenceOrder);
     const lastMessage=messages.findLast(e=>e.actor==='user'||e.actor==='assistant');
     // The newest messages take precedence when a transcript exceeds the prompt budget.
     if(!lastMessage||now-Date.parse(lastMessage.occurredAt)<CHAT_IDLE_MS||!sourceReady([lastMessage.id])){
      sessions.delete(key);continue;
     }
     let remaining=RUN_PROMPT_LIMIT-48_000;
     const recent=[];
     for(const message of messages.slice(-50).reverse()){
      remaining-=json(message).length+1;
      if(remaining<0)break;
      recent.push(message);
     }
     recent.reverse();
     const firstPending=recent.findIndex(isPending);
     if(firstPending<0){sessions.delete(key);continue;}
     // Retain the preceding turn for short corrections, plus every later reply.
     const previousUser=recent.slice(0,firstPending).findLastIndex(e=>e.actor==='user');
     sessions.set(key,recent.slice(Math.max(0,previousUser)));
    }
    const other=live.filter(e=>e.sourceKind!=='chat');
    const ready=[...other.filter(e=>isPending(e)&&sourceReady([e.id])),
     ...[...sessions.values()].flatMap(messages=>messages.filter(isPending))].sort(evidenceOrder);
    const first=ready[0];
    if(first){
     const chat=first.sourceKind==='chat';
     const pending=chat ? ready.filter(e=>evidenceRoot(e)===evidenceRoot(first)) : ready.filter(e=>e.sourceKind!=='chat').slice(0,25);
     const ids=new Set(pending.map(e=>e.id)),roots=new Set(pending.map(evidenceRoot));
     const related=chat?sessions.get(evidenceRoot(first))!.filter(e=>!ids.has(e.id)):
      other.filter(e=>roots.has(evidenceRoot(e))&&!ids.has(e.id)&&!understood.has(e.id)&&sourceReady([e.id])).slice(-(50-pending.length));
     const evidence=chat?[...pending,...related].sort(evidenceOrder):[...pending,...related];
     const readable=(scope:CoreAccess['scopes'][number])=>RUNTIME_ACCESS.scopes.some(grant=>scopeCovers(grant,scope));
     const text=pending.map(e=>e.content?.text??'').join(' ');
     const query=text.length<=8192?text:text.slice(0,4096)+' '+text.slice(-4095);
     const context=this.store.inspect(tx=>tx.collectContext({query,
      relatedEvidence:e=>roots.has(evidenceRoot(e)),applies:item=>readable(item.scope),readable,includeCompleted:true,limit:30,maxBytes:32768}));
     const tools=selectMindTools(this.capabilities,this.self().moduleId,'understand');
     const data={visibilityRevision:state.visibilityRevision,evidence,capabilities:mindPromptCapabilities(this.capabilities,tools),observationGaps:this.observationGaps(state)};
     const renderPrompt=()=>{
      const evidenceIds=new Set(evidence.map(e=>e.id));
      return understandPrompt({...data,firstPendingId:chat?evidence.find(e=>ids.has(e.id))?.id:undefined,context:{...context,evidence:context.evidence.filter(e=>!evidenceIds.has(e.id))}});
     };
     let prompt=renderPrompt();
     while(evidence.length&&prompt.length>RUN_PROMPT_LIMIT){
      if(chat)evidence.shift();else evidence.pop();
      prompt=renderPrompt();
     }
     if(evidence.some(e=>ids.has(e.id)))this.journal.prepare({principal:this.self(),purpose:'understand',subject:`evidence:${evidence.at(-1)!.id}`,
      contextRefs:contextRefs(context),evidenceRefs:evidence.map(e=>e.id),revision:state.revision,visibilityRevision:state.visibilityRevision,tools,prompt},
      this.lastCheckAt);
     else console.error(json({component:'mind',event:'understanding_prompt_too_large',error:'No pending evidence fits the Run prompt limit'}));
    }
   }
   await this.executor.reconcile(this.lastCheckAt);this.recordSettled();this.lastError=null;
  }catch(error){this.lastError=error instanceof Error?error.message.slice(0,500):String(error).slice(0,500);console.error(json({component:'mind',event:'core_tick_failed',error:this.lastError}));}
  finally{this.busy=false;}
  return this.view();
 }
 private async advanceDeliveries(dispatch:boolean){
  // Delivery I/O must not hold worker reconciliation's guard. A concurrent tick
  // can recover/stop existing runs while one original receipt query is in flight.
  if(this.deliveryBusy)return;
  this.deliveryBusy=true;
  try{await this.hooks.advanceDeliveries?.(pursuitId=>{
   const s=this.store.read();
   return dispatch&&s.settings.autoSubmit&&s.settings.enabled&&!s.settings.restoreBlocked&&!this.pendingControl(pursuitId);
  });}finally{this.deliveryBusy=false;}
 }
 private pursuitRefs(p:Pursuit,state:CoreState){return [...p.evidenceRefs,...p.understandingRefs.flatMap(id=>{const u=state.understandings.find(u=>u.id===id);return u?[...u.supportingRefs,...u.opposingRefs]:['missing-understanding'];})];}
 private sourceReady(refs:string[],state:CoreState){
  const foreground=new Map<string,boolean>();
  return refs.every(id=>{
   const e=state.evidence.find(e=>e.id===id);
   if(!e||e.retractedAt||e.expiredAt)return false;
   if(e.sourceIdentity==='owner'||e.sourceIdentity==='mind-owner')return true;
   if(!state.checkpoints.some(c=>c.sourceIdentity===e.sourceIdentity&&c.epoch===e.epoch&&c.scopeRevision===e.scopeRevision&&c.coverage.complete&&!c.coverage.gap))return false;
   if(e.sourceKind==='application')return true;
   const key=evidenceRoot(e);
   if(!foreground.has(key)){
    const execution=state.evidence.filter(x=>x.sourceIdentity===e.sourceIdentity&&x.epoch===e.epoch&&x.object.kind==='execution'&&x.origin.rootId===e.origin.rootId&&!x.retractedAt&&!x.expiredAt).sort((a,b)=>b.receivedAt.localeCompare(a.receivedAt))[0];
    foreground.set(key,this.foregroundStatus(execution)==='ended');
   }
   return foreground.get(key);
  });
 }
 private foregroundStatus(execution?:CoreState['evidence'][number]){
  if(!execution)return 'missing';
  try{
   const v=JSON.parse(execution.content?.text??'null');
   if(v?.foregroundActive===true||v?.pendingCommand===true)return 'active';
   if(v?.terminalConfirmed===true&&v.foregroundActive===false&&v.pendingCommand===false)return 'ended';
  }catch(error){
   console.error(JSON.stringify({component:'mind',event:'invalid-source-execution',evidenceId:execution.id,error:String(error)}));
  }
  return 'unknown';
 }
 private observationGaps(state:CoreState){
  const conversations=new Map<string,string>();
  const executions=new Map<string,CoreState['evidence'][number]>();
  for(const e of state.evidence){
   if(!('sourceKind' in e)||e.sourceKind!=='chat'||e.retractedAt||e.expiredAt)continue;
   const key=json([e.sourceIdentity,e.epoch,e.origin.rootId]);
   if(e.actor==='user')conversations.set(key,e.sourceIdentity);
   if(e.object.kind==='execution'&&(!executions.has(key)||executions.get(key)!.receivedAt<e.receivedAt))executions.set(key,e);
  }
  const gaps=new Map<string,number>();
  for(const [key,sourceIdentity] of conversations){
   const status=this.foregroundStatus(executions.get(key));
   if(status==='missing'||status==='unknown')gaps.set(sourceIdentity,(gaps.get(sourceIdentity)??0)+1);
  }
  return {foreground:[...gaps].map(([sourceIdentity,conversations])=>({sourceIdentity,conversations})),sources:state.checkpoints.filter(c=>!c.coverage.complete).map(c=>({sourceIdentity:c.sourceIdentity,gap:c.coverage.gap??'unknown'}))};
 }
 /** Shared lightweight poll entry for the app coordinator and source adapters. Reconciliation uses the original raw gateway. */
 async observe(target:Parameters<CoreCall>[0],args:Parameters<CoreCall>[1],options?:Parameters<CoreCall>[2],priority:ObservationPriority='ordinary'){this.observationBudget.consume(priority);return this.call(target,args,options);}
 private captureResumes(){
  // Only applied authenticated service receipts carry readiness; pending proposals do not.
  // Release snapshots use the runtime subject and must never manufacture a new resume.
  for(const p of this.store.read().pursuits){
   const row=this.receipts.query("SELECT CAST(json_extract(result,'$.value.revision') AS INTEGER) AS revision FROM mind_receipts WHERE subject<>? AND json_extract(result,'$.outcome')='applied' AND json_extract(result,'$.value.id')=? AND json_extract(result,'$.value.waitReason')='ready to continue' AND json_extract(result,'$.value.currentActor') IS NULL AND json_extract(result,'$.value.paused')=0 ORDER BY revision DESC LIMIT 1").get(RUNTIME_ACCESS.subject,p.id) as {revision:number}|null;
   if(row)this.journal.db.query('INSERT INTO runtime_resumes(subject,revision) VALUES(?,?) ON CONFLICT(subject) DO UPDATE SET revision=MAX(revision,excluded.revision)').run(p.id,row.revision);
  }
 }
 private resumeIdentity(p:Pursuit){return (this.journal.db.query('SELECT revision FROM runtime_resumes WHERE subject=?').get(p.id) as {revision:number}|null)?.revision??null;}
 private capabilityIdentities(){
  const entries=new Map<string,string>();
  for(const tool of this.capabilities?.tools??[]){
   if(!tool.available)continue;
   const route=tool.target;
   if(typeof route==='string'){entries.set(`${tool.module}.${tool.name}`,coreDigest(route));continue;}
   const module=this.capabilities?.modules.find(m=>m.id===route.moduleId&&m.enabled!==false&&(m.status===undefined||m.status==='active'));
   if(module)entries.set(`${tool.module}.${tool.name}`,coreDigest({route,version:module.activeHash??module.hash??null}));
  }
  for(const module of this.capabilities?.modules??[]){
   const version=module.activeHash??module.hash;
   if(typeof module.id!=='string'||typeof version!=='string'||module.enabled===false||module.status&&module.status!=='active')continue;
   const grants=this.hooks.reviewedReads?.(module.id,version)??[];
   for(const tool of new Set(grants.map(a=>a.tool))){
    const route={moduleId:module.id,tool};
    entries.set(`${module.name}.${tool}`,coreDigest({route,version,grants:grants.filter(a=>a.tool===tool).map(a=>a.id).sort()}));
   }
  }
  return entries;
 }
 private capabilityChange(p:Pursuit){
  if(p.status!=='waiting'||p.waitFor!=='external'||!p.capabilityWait)return null;
  const current=this.capabilityIdentities().get(p.capabilityWait.target)??null;
  return current!==p.capabilityWait.baseline?current??'unavailable':null;
 }
 private resultFollowUp(p:Pursuit,state:CoreState){
  if(p.status!=='waiting')return [];
  const permission=p.waitFor==='permission';
  const since=p.waitFor==='external'?(p.resultWaitSince??p.verification?.at):undefined;
  const considered=since?state.candidates.find(c=>c.pursuitId===p.id&&c.state==='applied'&&c.runRef===p.verification?.runRef)?.evidenceRefs:undefined;
  if(!permission&&!since)return [];
  if(since&&!p.wakeOnResultOf)return this.deliveryResults(p,state,since,considered??[]);
  const linked=state.evidence.filter(e=>p.evidenceRefs.includes(e.id)&&(permission?e.sourceKind==='chat':e.id===p.wakeOnResultOf));
  return this.correlatedResults(p,state,linked).filter(e=>permission
   ?e.actor==='assistant'&&e.origin.runId&&e.occurredAt>p.updatedAt
   :since&&e.createdAt>=since&&!considered?.includes(e.id)).slice(-4);
 }
 private deliveryResults(p:Pursuit,state:CoreState,since:string,considered:string[]){
  const active=this.lifecycleFacts(p.id);
  if(!active.length)return [];
  return state.evidence.filter(e=>{
   if(e.kind!=='result'||e.sourceKind!=='application'||e.createdAt<since||considered.includes(e.id)||
    !scopeCovers(e.scope,p.scope)||!this.sourceReady([e.id],state)||!e.content?.text)return false;
   const match=active.find(m=>e.sourceIdentity===`application:${m.moduleId}`);
   if(!match)return false;
   try {
    const report:unknown=JSON.parse(e.content.text);
    return object(report)&&report.applicationId===match.moduleId&&report.applicationVersion===match.activeHash;
   }catch(error){
    console.error(json({component:'mind',event:'delivery_result_unavailable',evidenceId:e.id,error:String(error)}));
    return false;
   }
  }).sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.id.localeCompare(b.id)).slice(-4);
 }
 private correlatedResults(p:Pursuit,state:CoreState,linked:CoreState['evidence']){
  return state.evidence.filter(e=>e.kind==='result'&&e.actor!=='user'&&scopeCovers(e.scope,p.scope)
   &&linked.some(root=>root.object.id===e.origin.parentId&&root.sourceIdentity===e.sourceIdentity&&root.origin.rootId===e.origin.rootId&&root.epoch===e.epoch&&root.scopeRevision===e.scopeRevision)
   &&this.sourceReady([e.id],state)).sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.id.localeCompare(b.id));
 }
 private waitCheckBasis(p:Pursuit){
  return coreDigest({at:p.nextCheckAt,ref:p.verification?.originalReceiptRef,run:p.verification?.runRef,fields:p.watchFields,decision:p.decisionRevision});
 }
 private waitCheck(p:Pursuit){
  return this.journal.db.query('SELECT checked_at,changed_digest FROM runtime_wait_checks WHERE subject=? AND basis=?')
   .get(p.id,this.waitCheckBasis(p)) as {checked_at:string;changed_digest:string|null}|null;
 }
 private observedApplicationChange(p:Pursuit){
  return p.status==='waiting'&&(p.waitFor===undefined||p.waitFor==='external'&&p.nextCheckAt)?this.waitCheck(p)?.changed_digest:undefined;
 }
 private async refreshWaitingChecks(){
  if(this.checkingWaiting||!this.capabilities||this.journal.outstanding()||this.observationBudget.view().remaining<=SOURCE_RESERVE)return;
  const state=this.store.read(),now=this.clock();
  if(!state.settings.enabled||state.settings.restoreBlocked)return;
  const eligible=state.pursuits.filter(p=>p.status==='waiting'&&
   (p.waitFor===undefined||p.waitFor==='external'&&p.nextCheckAt&&p.nextCheckAt<=now)&&
   p.verification?.originalReceiptRef.startsWith('mind-application:')&&!p.paused&&!p.currentActor&&!this.pendingControl(p.id)&&
   !this.hooks.blockedPursuit?.(p.id)&&this.sourceReady(this.pursuitRefs(p,state),state)&&!this.resultFollowUp(p,state).length);
  const due=eligible.map(p=>({p,check:this.waitCheck(p)}))
   .filter(({check})=>!check||Date.parse(now)-Date.parse(check.checked_at)>=OBSERVATION_WINDOW_MS)
   .sort((a,b)=>(a.check?.checked_at??'').localeCompare(b.check?.checked_at??''));
  let next:typeof due[number]&{fields:string[];newHash?:string}|undefined;
  for(const entry of due){
   const {p}=entry,ref=p.verification!.originalReceiptRef;
   try{
    const receipt=p.artifactRefs.includes(ref)?this.actions.tokenVerificationReceipt(ref,p.id,RUNTIME_ACCESS):undefined;
    if(receipt){
     const active=this.capabilities.modules.find(m=>m.id===receipt.moduleId&&m.status==='active'&&m.enabled!==false);
     if(typeof active?.activeHash!=='string'||!active.activeHash)continue;
     next={...entry,fields:p.watchFields??TOKEN_COLLECTION_FIELDS,
      ...(active.activeHash!==receipt.activeHash?{newHash:active.activeHash}:{})};
    }else if(p.nextCheckAt)next={...entry,fields:p.watchFields??[]};
   }catch(error){console.error(json({component:'mind',event:'waiting_receipt_unavailable',pursuitId:p.id,error:error instanceof Error?error.message:String(error)}));}
   if(next)break;
  }
  if(!next)return;
  const pursuit=next.p;
  this.checkingWaiting=true;
  const basis=this.waitCheckBasis(pursuit);
  const current=()=>{
   const latest=this.store.read(),p=latest.pursuits.find(p=>p.id===pursuit.id);
   return !!p&&p.revision===pursuit.revision&&latest.settings.enabled&&
    !latest.settings.restoreBlocked&&!this.pendingControl(p.id)&&this.sourceReady(this.pursuitRefs(p,latest),latest);
  };
  const write=this.journal.db.query('INSERT INTO runtime_wait_checks VALUES(?,?,?,?) ON CONFLICT(subject) DO UPDATE SET basis=excluded.basis,checked_at=excluded.checked_at,changed_digest=excluded.changed_digest');
  try{
   write.run(pursuit.id,basis,now,next.check?.changed_digest??null);
   const changed=next.newHash?`version:${next.newHash}`:await this.actions.compareApplicationRead(pursuit.verification!.originalReceiptRef,
    pursuit.id,next.fields,RUNTIME_ACCESS,(target,args,options)=>this.observe(target,args,options),current);
   if(changed!==undefined&&current())write.run(pursuit.id,basis,now,changed);
  }catch(error){
   console.error(json({component:'mind',event:'waiting_application_observation_unavailable',pursuitId:pursuit.id,error:error instanceof Error?error.message:String(error)}));
  }finally{this.checkingWaiting=false;}
 }
 private basis(p:Pursuit,followUp:CoreState['evidence']=[],observedChange?:string|null,legacy=false){
  const base=[p.goal,p.completionCriteria,p.evidenceRefs,p.understandingRefs,p.nextCheckAt??null,this.resumeIdentity(p),
   ...(p.resultAssertions?.length?[p.resultAssertions]:[])];
  const decisions=p.decisionRevision===undefined?[]:[{decisionRevision:p.decisionRevision}];
  const reads=this.hooks.readApprovals?.(p.id).filter(read=>read.status==='succeeded'&&read.hasResult).map(read=>read.ref);
  if(reads?.length)base.push(reads);
  if(p.nextStage==='development')base.push('development');
  if(observedChange||p.waitFor==='external'&&(followUp.length||p.nextCheckAt))return coreDigest([...base,...decisions,{results:followUp.map(e=>e.id),...(observedChange?{observedChange}:{})}]);
  const lifecycle=this.lifecycleFacts(p.id).map(({receiptId,activeHash})=>[receiptId,activeHash]);
  const capability=this.capabilityChange(p);
  return coreDigest([...base,...(legacy?[this.legacyCapabilityDigest]:[]),...decisions,...(followUp.length?[followUp.map(e=>e.id)]:[]),...(lifecycle.length?[lifecycle]:[]),...(capability?[{target:p.capabilityWait!.target,capability}]:[])]);
 }
 private lifecycleFacts(pursuitId:string){
  return (this.hooks.deliveryOutcomes?.()??[]).filter(r=>r.pursuitId===pursuitId&&!r.withdrawn&&r.receipt?.state!=='rejected')
   .flatMap(r=>r.receipt?.members.flatMap(member=>{
    const active=r.directory.find(m=>m.status==='active'&&m.id===member.moduleId&&m.name===member.name&&m.activeHash===member.hash);
    return member.selected&&active?[{receiptId:r.receipt!.receiptId,moduleId:active.id,name:active.name,activeHash:active.activeHash}]:[];
   })??[]).sort((a,b)=>a.receiptId.localeCompare(b.receiptId)||a.moduleId.localeCompare(b.moduleId)).slice(-10);
 }
 private retryReady(p:Pursuit,state:CoreState){
  const followUp=this.resultFollowUp(p,state);
  const observedChange=this.observedApplicationChange(p);
  const resume=this.resumeIdentity(p)??0;
  const reads=this.hooks.readApprovals?.(p.id).filter(read=>read.revision>=resume)??[];
  if(reads.some(read=>read.status==='unknown' || read.status==='failed' || read.status==='withheld'))return false;
  if(!followUp.length&&p.status==='waiting'&&p.waitFor&&['user','permission','external','provider'].includes(p.waitFor)&&!observedChange&&!this.capabilityChange(p)&&!reads.some(read=>read.status==='succeeded'&&read.hasResult))return false;
  const basis=this.basis(p,followUp,observedChange);
  const schedule=this.journal.db.query('SELECT * FROM runtime_schedule WHERE subject=? AND basis=?');
  let row=schedule.get(p.id,basis) as Schedule|null;
  if(!row&&!p.capabilityWait&&this.legacyCapabilityDigest){
   const legacy=this.basis(p,followUp,observedChange,true);
   this.journal.db.query('INSERT OR IGNORE INTO runtime_schedule SELECT subject,?,attempts,last_id,settled_at,next_retry_at,error,retryable FROM runtime_schedule WHERE subject=? AND basis=?').run(basis,p.id,legacy);
   row=schedule.get(p.id,basis) as Schedule|null;
  }
  if(!row)return !this.journal.all().some(e=>e.subject===p.id&&e.basis===basis);
  return !!row.retryable&&row.attempts<3&&!!row.next_retry_at&&row.next_retry_at<=this.lastCheckAt!;
 }
 private recordSettled(){
  const executions=this.journal.all();
  let claimedRuns: Set<string> | undefined;
  for(const e of executions){
   if(e.settled&&e.runId){
    claimedRuns ??= new Set(this.store.inspect(tx=>tx.list('pursuit').flatMap(p=>p.currentActor?[p.currentActor.runRef]:[])));
    if(claimedRuns.has(e.runId)&&!this.hasPendingVerification(e.id)){
     // Recover ownership from authenticated terminal evidence without calling an obsolete version's context.
     if(hasTerminalObservation(e)){e.stopConfirmed=true;this.journal.save(e);}
     if(e.stopRequested&&!e.stopConfirmed){if(!this.journal.outstanding()){e.settled=false;e.status='unknown';this.journal.save(e);}}
     else {
      this.releaseActor(e,`${e.id}:release`);
      // Release reconciliation can also apply pending releases for other runs.
      claimedRuns=undefined;
     }
    }
   }
   if(!e.basis)continue;
   // Recover an interrupted prepare-to-policy write from the original journal identity.
   this.journal.db.query('INSERT OR IGNORE INTO runtime_schedule(subject,basis,attempts,last_id) VALUES(?,?,?,?)').run(e.subject,e.basis,executions.filter(x=>x.subject===e.subject&&x.basis===e.basis).length,e.id);
   if(!e.settled)continue;
   const row=this.journal.db.query('SELECT * FROM runtime_schedule WHERE subject=? AND basis=?').get(e.subject,e.basis) as Schedule|null;
   if(!row||row.last_id!==e.id||row.settled_at)continue;
   const retryable=!!row.retryable&&e.ended&&!e.active&&e.facts.every(f=>f.status!=='unknown');
   const next=retryable&&row.attempts<3?new Date(Date.parse(this.lastCheckAt!)+(row.attempts===1?60000:300000)).toISOString():null;
   this.journal.db.query('UPDATE runtime_schedule SET settled_at=?,next_retry_at=?,error=?,retryable=? WHERE subject=? AND basis=?').run(this.lastCheckAt!,next,retryable?(row.error??e.error??'Worker ended with failed status'):null,retryable?1:0,e.subject,e.basis);
  }
 }
 /** Reuse the persisted attempt policy for repair/checkpoint continuation; never replay an unresolved effect. */
 private continueAfter(e:Execution,reason:string){
  if(!e.basis||!hasTerminalObservation(e)||e.stopRequested&&!e.stopConfirmed||e.facts.some(f=>f.status==='unknown')||this.pendingControl(e.subject))return;
  const row=this.journal.db.query('SELECT * FROM runtime_schedule WHERE subject=? AND basis=? AND last_id=?').get(e.subject,e.basis,e.id) as Schedule|null;
  if(!row||row.retryable)return;
  const settledAt=row.settled_at??this.lastCheckAt!;
  const next=row.attempts<3?new Date(Date.parse(settledAt)+(row.attempts===1?60000:300000)).toISOString():null;
  this.journal.db.query('UPDATE runtime_schedule SET retryable=1,settled_at=?,next_retry_at=?,error=? WHERE subject=? AND basis=? AND last_id=?').run(this.lastCheckAt!,next,reason,e.subject,e.basis,e.id);
 }
 private continuation(p:Pursuit){
  const previous=this.journal.all().filter(e=>e.subject===p.id).at(-1);
  const policy=previous?.basis
   ?this.journal.db.query('SELECT * FROM runtime_schedule WHERE subject=? AND basis=?').get(p.id,previous.basis) as Schedule|null
   :this.journal.db.query('SELECT * FROM runtime_schedule WHERE subject=? ORDER BY settled_at DESC LIMIT 1').get(p.id) as Schedule|null;
  // Settled executions scrub prompts and outputs. Real artifacts/candidates are the durable workspace handoff.
  const candidates=this.store.read().candidates.filter(c=>c.pursuitId===p.id)
   .sort((a,b)=>Number(b.runRef===previous?.runId)-Number(a.runRef===previous?.runId)
    ||b.createdAt.localeCompare(a.createdAt)||b.id.localeCompare(a.id)).slice(0,5);
  const cited=new Set([...p.artifactRefs,...candidates.flatMap(c=>c.artifactRefs)]);
  let remaining=12288;
  const artifacts=this.actions.list(p.id)
   .filter(artifact=>!artifact.ref.endsWith(':full')||cited.has(artifact.ref))
   .sort((a,b)=>Number(cited.has(b.ref))-Number(cited.has(a.ref))||b.createdAt.localeCompare(a.createdAt)).slice(0,8).map(metadata=>{
    try{
     const artifact=this.actions.read(metadata.ref);
     let low=0,high=Math.min(artifact.body.length,remaining);
     while(low<high){const middle=Math.ceil((low+high)/2);if(json(artifact.body.slice(0,middle)).length<=remaining)low=middle;else high=middle-1;}
     const body=artifact.body.slice(0,low);
     remaining=Math.max(0,remaining-json(body).length);return {...metadata,body,truncated:body.length<artifact.body.length};
    }catch(error){
     const reason=error instanceof Error?error.message:String(error);
     console.error(json({component:'mind',event:'continuation_artifact_unavailable',ref:metadata.ref,error:reason}));
     return {...metadata,error:reason};
    }
   });
  const deliveries=(this.hooks.deliveryOutcomes?.()??[]).filter(r=>r.pursuitId===p.id).sort((a,b)=>
   Number(b.status==='submit-unknown')-Number(a.status==='submit-unknown')||
   Number(b.worker.executionId===previous?.id)-Number(a.worker.executionId===previous?.id)||b.updatedAt.localeCompare(a.updatedAt));
  return {previousRun:previous?.runId??candidates[0]?.runRef,status:previous?.terminalStatus,failure:policy?.error??previous?.error??undefined,
   deliveries,candidates:candidates.map(c=>({state:c.state,summary:c.summary,uncertainty:c.uncertainty,nextStep:c.nextStep,waitReason:c.waitReason,nextCheckAt:c.nextCheckAt,
    evidenceRefs:c.evidenceRefs,artifactRefs:c.artifactRefs,originalReceiptRef:c.originalReceiptRef})),artifacts,
   effects:(previous?.facts??[]).map(({callId,target,status,outputState})=>({callId,target,status,outputState}))};
 }
 private async startPursuit(p:Pursuit){
  const state=this.store.read(),id=this.self(),continuation=this.continuation(p),followUp=this.resultFollowUp(p,state);
  const foreground=p.waitFor==='permission'&&followUp.length>0;
  const observedChange=this.observedApplicationChange(p);
  const activeHash=observedChange?.startsWith('version:')?observedChange.slice('version:'.length):undefined;
  const observation=observedChange?{receiptRef:p.verification?.originalReceiptRef,fields:p.watchFields??TOKEN_COLLECTION_FIELDS,
   ...(activeHash?{activeHash}:{})}:undefined;
  const capabilityObservation=this.capabilityChange(p)?p.capabilityWait?.target:undefined;
  const lifecycleFacts=this.lifecycleFacts(p.id);
  const development = !foreground && p.nextStage === 'development' && !followUp.length && !observedChange && !lifecycleFacts.length;
  const stage = foreground || lifecycleFacts.length ? 'follow-up' : development ? 'development' : 'investigation';
  const tools=selectMindTools(this.capabilities!,id.moduleId,
   stage==='follow-up'?'pursuit':stage==='development'?'development':'investigation')
   .filter(target=>!foreground||(typeof target==='string'||target.moduleId===id.moduleId&&target.tool!=='delivery-prepare'));
  const readable=(scope:Pursuit['scope'])=>RUNTIME_ACCESS.scopes.some(grant=>scopeCovers(grant,scope));
  const history=this.store.inspect(tx=>tx.collectContext({query:p.goal,applies:item=>readable(item.scope)&&scopeCovers(item.scope,p.scope),readable,
   excludePursuitId:p.id,limit:12,maxBytes:12288}));
  const linked=state.evidence.filter(e=>p.evidenceRefs.includes(e.id));
  const sources=new Set(linked.filter(e=>e.sourceKind==='application'&&this.sourceReady([e.id],state)).map(e=>e.sourceIdentity));
  const reviewedApplications=this.capabilities!.modules.flatMap(m=>{
   const version=m.activeHash??m.hash;
   if(typeof m.id!=='string'||typeof version!=='string'||!sources.has(`application:${m.id}`)||m.enabled===false||m.status!=='active')return [];
   return [{moduleId:m.id,name:m.name,activeHash:version,reviewedReads:this.hooks.reviewedReads?.(m.id,version)??[]}];
  });
  const wakeReason=foreground?'The original foreground request produced a result':followUp.length?'The linked original operation produced a result':
   activeHash?'The application version changed; obtain a fresh read from the active version':
   observation?'The watched fields of the original application receipt changed':capabilityObservation?'The awaited capability changed':
   lifecycleFacts.length?'The exact submitted version is active':this.resumeIdentity(p)===p.revision?'The user resumed this pursuit':
   p.waitReason??continuation.failure??p.nextStep??'Investigate the current goal';
  const freshDeliveryResults=lifecycleFacts.length?this.deliveryResults(p,state,p.verification?.at??p.createdAt,[]):[];
  const results=followUp.length?followUp:freshDeliveryResults.length?freshDeliveryResults:this.correlatedResults(p,state,linked).slice(-4);
  const resultEvidence=results.map(e=>workEvidence(e,0));
  const requestEvidence:typeof resultEvidence=[],originalEvidence:typeof resultEvidence=[];
  const applicationAccess:typeof reviewedApplications=[];
  const context:ContextResult={...history,understandings:[],pursuits:[],evidence:[],feedback:[],checkpoints:[],unknowns:[]};
  const deliverySummary=({id,status,withdrawn,actionKey,author,admissionId,requestKey,receipt}:DeliveryOutcome)=>
   ({id,status,withdrawn,actionKey,author,admissionId,requestKey,receiptId:receipt?.receiptId,receiptState:receipt?.state,approvalId:receipt?.approvalId});
  const required=continuation.deliveries.filter(r=>pendingDeliveryOutcome(r)||!r.withdrawn&&['awaiting-worker-proof','coordinator-ready'].includes(r.status));
  const deliveries:Array<ReturnType<typeof deliverySummary>|ReturnType<typeof mindPromptDelivery>>=required.map(deliverySummary);
  const effects=continuation.effects.filter(f=>f.status==='unknown');
  const actionReceipts=state.actions.filter(a=>a.pursuitId===p.id&&a.originalReceiptRef&&(a.outcome==='unknown'||a.runRef===continuation.previousRun))
   .map(({id,target,outcome,originalReceiptRef})=>({actionKey:id,target,outcome,originalReceiptRef}));
  const packed={previousRun:continuation.previousRun,status:continuation.status,failure:continuation.failure,deliveries,
   deliveriesOmitted:continuation.deliveries.length,candidates:[] as typeof continuation.candidates,
   artifacts:[] as typeof continuation.artifacts,effects,actionReceipts:actionReceipts.filter(a=>a.outcome==='unknown')};
  const data={stage,now:this.lastCheckAt,pursuit:p,wakeReason,requestEvidence,originalEvidence,
   ...(resultEvidence.length?{[foreground?'foregroundFollowUp':'resultEvidence']:resultEvidence}:{}),
   applicationObservation:observation,capabilityObservation,lifecycleFacts,applicationAccess,caller:id,
   readApprovals:this.hooks.readApprovals?.(p.id),
   capabilities:mindPromptCapabilities(this.capabilities!,tools),mutation:{pursuitId:p.id,actionKey:'use a stable effect-specific key'},context,continuation:packed};
  let remaining=RUN_PROMPT_LIMIT-workPrompt(data).length;
  const basis=this.basis(p,followUp,observedChange);
  if(remaining<0){
   const error='Complete pursuit criteria and required evidence or effect identities exceed the Run prompt limit';
   this.journal.db.query('INSERT INTO runtime_schedule(subject,basis,attempts,last_id,settled_at,error) VALUES(?,?,0,?,?,?)')
    .run(p.id,basis,'',this.lastCheckAt!,error);
   console.error(json({component:'mind',event:'pursuit_prompt_too_large',pursuitId:p.id,error}));
   return false;
  }
  const spend=(length:number)=>{if(length>remaining)return false;remaining-=length;return true;};
  const append=<T>(items:T[],item:T)=>{
   if(!spend(json(item).length+Number(items.length>0)))return false;
   items.push(item);return true;
  };
  // Keep every linked result identity before filling in longer excerpts.
  for(const maxLength of [4096,undefined])for(const [i,e] of results.entries()){
   const excerpt=workEvidence(e,maxLength);
   if(spend(json(excerpt).length-json(resultEvidence[i]).length))resultEvidence[i]=excerpt;
  }
  const includedEvidence=new Set(results.map(e=>e.id));
  const linkedRefs=new Set(this.pursuitRefs(p,state)),requestRefs=new Set(p.evidenceRefs);
  const originals=state.evidence.filter(e=>linkedRefs.has(e.id)&&this.sourceReady([e.id],state)).sort((a,b)=>
   Number(b.id===p.wakeOnResultOf)-Number(a.id===p.wakeOnResultOf)||Number(requestRefs.has(b.id))-Number(requestRefs.has(a.id))||
   b.occurredAt.localeCompare(a.occurredAt)||b.revision-a.revision);
  for(const e of originals){
   if(includedEvidence.has(e.id))continue;
   const items=e.actor==='user'?requestEvidence:originalEvidence;
   if(append(items,workEvidence(e))||append(items,workEvidence(e,4096))||append(items,workEvidence(e,0)))includedEvidence.add(e.id);
  }
  for(const application of reviewedApplications)append(applicationAccess,application);
  const historyEvidence=new Set<string>();
  for(const u of history.understandings){
   if(!append(context.understandings,u)){context.truncated=true;continue;}
   for(const ref of [...u.supportingRefs,...u.opposingRefs])historyEvidence.add(ref);
  }
  for(const item of history.pursuits){
   if(!append(context.pursuits,item)){context.truncated=true;continue;}
   for(const ref of this.pursuitRefs(item,state))historyEvidence.add(ref);
  }
  for(const e of history.evidence){
   if(includedEvidence.has(e.id)||!historyEvidence.has(e.id))continue;
   if(append(context.evidence,e))includedEvidence.add(e.id);else context.truncated=true;
  }
  for(const f of history.feedback)if(!append(context.feedback,f))context.truncated=true;
  for(const c of history.checkpoints)if(!append(context.checkpoints,c))context.truncated=true;
  for(const unknown of history.unknowns)if(!append(context.unknowns,unknown))context.truncated=true;
  remaining=Math.min(remaining,32768);
  for(const a of continuation.artifacts){
   if(append(packed.artifacts,a))continue;
   if('body' in a){const {body,...metadata}=a;append(packed.artifacts,{...metadata,body:'',truncated:!!body||a.truncated});}
  }
  for(const c of continuation.candidates)append(packed.candidates,c);
  for(const a of actionReceipts)if(a.outcome!=='unknown')append(packed.actionReceipts,a);
  for(const f of continuation.effects.filter(f=>f.status!=='unknown').slice(-50))append(effects,f);
  for(const r of continuation.deliveries.slice(0,3)){
   const full=mindPromptDelivery(r),length=json(full).length,index=required.indexOf(r),summary=deliverySummary(r);
   if(index>=0){
    if(length<=16000&&spend(length-json(summary).length))deliveries[index]=full;
   }else if(length>16000||!append(deliveries,full))append(deliveries,summary);
  }
  packed.deliveriesOmitted-=deliveries.length;
  const refs=contextRefs(context);
  refs.pursuits.unshift(p.id);
  // Copied context prose still depends on its source even when the source body did not fit.
  refs.evidence=[...new Set([...includedEvidence,...historyEvidence,...packed.candidates.flatMap(candidate=>candidate.evidenceRefs)])];
  const prompt=workPrompt(data);
  const e=this.journal.db.transaction(()=>{const prepared=this.journal.prepare({principal:this.self(),purpose:p.reason==='improvement'?'opportunity':'pursuit',subject:p.id,basis,capabilityBaselines:Object.fromEntries(this.capabilityIdentities()),contextRefs:refs,evidenceRefs:results.map(e=>e.id),...(!foreground&&results.length?{resultMode:followUp.length?'external':'context'}:{}),revision:p.revision,visibilityRevision:state.visibilityRevision,tools,prompt},this.lastCheckAt!);
  this.journal.db.query('INSERT INTO runtime_schedule(subject,basis,attempts,last_id) VALUES(?,?,1,?) ON CONFLICT(subject,basis) DO UPDATE SET attempts=attempts+1,last_id=excluded.last_id,settled_at=NULL,next_retry_at=NULL,error=NULL,retryable=0').run(p.id,prepared.basis!,prepared.id);
  return prepared;}).immediate();
  // Execution ID is a stable pending actor until agent.run returns a real bound run identity.
  // Claim is finalized in settle/admitted callback; the prepared command reserves unique concurrency now.

  e.summary='Preparing current-run responsibility';this.journal.save(e);
  return true;
 }
 pendingControl(pursuitId:string){return this.admission.pending().some(request=>request.operation==='control'&&(this.admission.view(request.requestId).snapshot?.target as {id?:string}|undefined)?.id===pursuitId);}
 workerMutation(input:Record<string,unknown>,runId?:string){
  const worker=this.journal.outstanding();
  if(!runId || worker?.runId!==runId || worker.subject!==input.pursuitId)return input;
  return {...input,expectedRevision:worker.revision,expectedVisibilityRevision:worker.visibilityRevision};
 }
 async bindResponsibility(){
  const e=this.journal.outstanding();if(!e?.runId||['understand','organize'].includes(e.purpose)||e.stopRequested||!this.current(e))return;
  const p=this.store.read().pursuits.find(p=>p.id===e.subject);if(!p||p.currentActor)return;
  const result=this.service.claim({pursuitId:p.id,expectedRevision:p.revision,expectedVisibilityRevision:this.store.read().visibilityRevision,actionKey:`${e.id}:claim`,...(p.waitFor==='external'&&(p.nextCheckAt||p.capabilityWait)||e.evidenceRefs?.length&&e.resultMode!=='context'?{preserveResultWait:true}:{})},{...RUNTIME_ACCESS,execution:{actor:'mind',runRef:e.runId}});
  const current=this.store.read().pursuits.find(row=>row.id===p.id)!;e.revision=current.revision;this.journal.save(e);return result;
 }
 private recordUnderstood() {
  const rows=this.journal.db.query('SELECT run_id,refs FROM runtime_understanding_pending').all() as {run_id:string;refs:string}[];
  const insert=this.journal.db.query('INSERT OR IGNORE INTO runtime_understood(evidence_id) VALUES(?)');
  const remove=this.journal.db.query('DELETE FROM runtime_understanding_pending WHERE run_id=?');
  const live=new Set(this.store.read().evidence.filter(e=>!e.retractedAt&&!e.expiredAt).map(e=>e.id));
  for(const row of rows){
   const facts=this.journal.all().find(run=>run.runId===row.run_id)?.facts??[];
   const received=new Set(facts.flatMap(fact=>{
    if(fact.status!=='succeeded'||typeof fact.target==='string'||fact.target.moduleId!==this.self().moduleId||!['pursue','remember','control','feedback'].includes(fact.target.tool))return [];
    const output=unwrap(fact.output);return object(output)&&typeof output.requestId==='string'?[output.requestId]:[];
   }));
   const outcomes=this.admission.outcomesForRun(row.run_id,received);
   if(outcomes.includes('pending'))continue;
   this.journal.db.transaction(()=>{
    if(!outcomes.includes('invalidated')&&!outcomes.includes('failed'))
     for(const id of JSON.parse(row.refs) as string[])if(live.has(id))insert.run(id);
    remove.run(row.run_id);
   }).immediate();
  }
 }
 private async settle(e:Execution){
  if(e.purpose==='organize')return;
  const writes=e.runId?await this.actions.reconcileApplicationWrites(e.runId):null;
  if(writes&&!writes.settled)throw Error('Original application write outcome is still unknown');
  const deliveryFailure=await this.hooks.beforeSettle?.(this.journal.get(e.id));
  if(deliveryFailure&&this.current(e)&&!e.stopRequested)this.continueAfter(e,deliveryFailure);
  if(e.versionRecovery){
   if(e.runId)this.discardProgress(e.subject,e.runId);
   this.releaseActor(e,`${e.id}:release`);return;
  }
  if(e.purpose==='understand'&&e.runId&&e.terminalStatus==='finished'&&!e.stopRequested&&this.current(e))
   this.journal.db.query('INSERT OR IGNORE INTO runtime_understanding_pending(run_id,refs) VALUES(?,?)').run(e.runId,json(e.evidenceRefs??[]));
  // Capture terminal eligibility before release changes the pursuit revision and invalidates current().
  const state=this.store.read(),p=state.pursuits.find(p=>p.id===e.subject);
  // An unrelated source revision may cancel a still-valid goal. Restart only with fresh context after confirmed stop;
  // the existing three-attempt backoff applies, while withdrawn sources, controls and unknown effects still block.
  const staleCancelled=e.terminalStatus==='cancelled'&&e.stopRequested&&e.stopConfirmed&&e.visibilityRevision!==state.visibilityRevision&&p&&!p.paused&&!['done','ended'].includes(p.status)&&this.sourceReady(this.pursuitRefs(p,state),state);
  if(e.terminalStatus==='failed'&&!e.stopRequested||staleCancelled)this.continueAfter(e,e.error??'Worker ended with failed status');
  if(writes?.observed&&p&&this.current(e)&&!e.stopRequested&&!state.candidates.some(c=>c.runRef===e.runId&&c.state==='pending'))
   this.continueAfter(e,'The original application write has settled. Verify the business outcome before deciding what to do next.');
  // Source-controlled revisions and forget always win. Observed effects remain facts but stale candidates cannot apply.
  // A pending control is only a safety hold. Discard progress without applying its semantics or the control.
  if(this.pendingControl(e.subject)){this.discardProgress(e.subject,e.runId);this.releaseActor(e,`${e.id}:release`);return;}
  if(p&&this.hooks.readApprovals?.(p.id).some(read=>read.status==='unknown'&&read.reason==='awaiting-read-approval')){
   this.discardProgress(e.subject,e.runId);this.releaseActor(e,`${e.id}:release`);return;
  }
  // The last authenticated progress supersedes earlier checkpoints from the same run.
  // Applying an old checkpoint first would stale the final user/permission wait or completed result.
  let settledProgress=false;
  for(const fact of [...e.facts].reverse()){
   if(fact.status!=='succeeded'||fact.outputState!=='complete'||typeof fact.target==='string'||fact.target.moduleId!==this.self().moduleId||fact.target.tool!=='progress')continue;
   const output=unwrap(fact.output);if(!object(output))continue;
   const candidate=this.store.read().candidates.find(c=>c.receipt===output.receipt||c.id===output.id||object(output.value)&&c.receipt===output.value.receipt);
   if(!candidate||candidate.runRef!==e.runId||candidate.state!=='pending')continue;
   if(settledProgress)continue;
   settledProgress=true;
   const candidateCurrent=this.current(e)&&candidate.pursuitRevision===p?.revision;
   if(candidate.desiredStatus==='done'){
    try{
     const verified=await this.verification.checkAssertions(candidate.id,e);
     if(this.pendingControl(e.subject)){this.discardProgress(e.subject,e.runId);this.releaseActor(e,`${e.id}:release`);return;}
     const mutation={candidateId:candidate.id,expectedRevision:candidate.pursuitRevision,expectedVisibilityRevision:state.visibilityRevision,
      actionKey:`${e.id}:${fact.callId}:assertions`};
     if(verified){this.service.applyProgress({...mutation,verified},RUNTIME_ACCESS);continue;}
     if(verified===false){
      this.service.rejectProgress({...mutation,reason:'The original persisted result does not satisfy the exact completion assertions'},RUNTIME_ACCESS);
      continue;
     }
     const {db}=this.verification.journal;
     db.transaction(()=>{
      const request=this.verification.prepare(candidate.id,e,this.lastCheckAt??this.clock());
      db.query('INSERT OR IGNORE INTO verification_pending(id,candidate_id,worker_id) VALUES(?,?,?)').run(request.id,candidate.id,e.id);
     }).immediate();
     continue;
    }
    catch(error){const reason=error instanceof Error?error.message:String(error);console.error(json({component:'mind',event:'verification_not_prepared',candidateId:candidate.id,error:reason}));this.service.rejectProgress({candidateId:candidate.id,expectedRevision:candidate.pursuitRevision,expectedVisibilityRevision:state.visibilityRevision,actionKey:`${e.id}:${fact.callId}:reject`,reason:`Verification could not start: ${reason}`},RUNTIME_ACCESS);continue;}
   }
   const documents=candidate.artifactRefs.map(ref=>{try{return this.actions.read(ref);}catch(error){console.error(json({component:'mind',event:'artifact_unverified',error:error instanceof Error?error.message:String(error)}));return null;}});
   // Local exact material verification proves artifact existence/integrity; semantic completion remains explicit until independent acceptance.
   const measured=documents.length>0&&documents.every(d=>!!d&&d.pursuitId===candidate.pursuitId);
   if(candidate.artifactRefs.length&&!measured){
    if(candidateCurrent)this.continueAfter(e,'Progress artifact is unreadable, withdrawn or belongs to another pursuit');
    this.service.rejectProgress({candidateId:candidate.id,expectedRevision:candidate.pursuitRevision,expectedVisibilityRevision:state.visibilityRevision,actionKey:`${e.id}:${fact.callId}:reject`,reason:'结果引用的文件或应用回执已撤回、不可读或不属于当前事项，需要重新核实。'},RUNTIME_ACCESS);continue;
   }
   const previousRefs=new Set([...(p?.artifactRefs??[]),...this.store.read().candidates
    .filter(c=>c.pursuitId===candidate.pursuitId&&c.runRef!==e.runId).flatMap(c=>c.artifactRefs)]);
   const previousDigests=new Set(this.actions.list(candidate.pursuitId).filter(d=>previousRefs.has(d.ref)).map(d=>d.digest));
   // A fresh identity for the same bytes is not progress. User/permission/external waits never auto-resume.
   const resumable=candidate.desiredStatus==='active'||candidate.waitFor==='budget';
   if(measured&&candidate.nextStep?.trim()&&resumable&&documents.some(d=>d&&!previousDigests.has(d.digest))&&candidateCurrent)
    this.continueAfter(e,`Saved concrete progress; next step: ${candidate.nextStep}`);
   if(candidate.wakeOnCapability&&!this.capabilities)throw Error('Awaiting a complete tool directory for the capability wait baseline');
   this.service.applyProgress({candidateId:candidate.id,expectedRevision:candidate.pursuitRevision,expectedVisibilityRevision:state.visibilityRevision,actionKey:`${e.id}:${fact.callId}:apply`,verified:{candidateReceipt:candidate.receipt,runRef:e.runId!,originalReceiptRef:candidate.originalReceiptRef,artifactRefs:measured?candidate.artifactRefs:[],method:measured?'Exact persisted local artifact digest; semantic acceptance still required':'Actual tool result; outcome requires independent verification',criteriaSatisfied:false,executionTerminal:e.ended&&!e.active,resultWaitSince:e.createdAt,...(candidate.wakeOnCapability?{capabilityBaseline:(e.capabilityBaselines ? Object.hasOwn(e.capabilityBaselines,candidate.wakeOnCapability)?e.capabilityBaselines[candidate.wakeOnCapability]:null : this.capabilityIdentities().get(candidate.wakeOnCapability)??null)}:{})}},RUNTIME_ACCESS);
  }
  if(!this.hasPendingVerification(e.id))this.releaseActor(e,`${e.id}:release`);
 }
 private discardProgress(pursuitId:string,runRef:string|null){
  this.store.update(tx=>{for(const candidate of tx.list('candidate'))if(candidate.pursuitId===pursuitId&&candidate.runRef===runRef&&candidate.state==='pending'){
   candidate.state='rejected';candidate.revision++;candidate.updatedAt=new Date().toISOString();tx.put('candidate',candidate);
  }});
 }
 private releaseActor(worker:Execution,actionKey:string){
  if(!worker.runId||!worker.ended||worker.active||worker.stopRequested&&!worker.stopConfirmed||worker.facts.some(f=>f.status==='unknown'))return;
  const state=this.store.read(),before=state.pursuits.find(p=>p.id===worker.subject);
  const interruptedByUpgrade=worker.versionRecovery==='stopped';
  const unboundInterrupted=interruptedByUpgrade&&before&&!before.currentActor&&before.revision===worker.revision;
  if(before&&(before.currentActor?.runRef===worker.runId||unboundInterrupted)){
   const input:ReleaseInput={pursuitId:before.id,expectedRevision:before.revision,expectedVisibilityRevision:state.visibilityRevision,actionKey,runRef:worker.runId,executionStopped:true,effectsReconciled:true,...(interruptedByUpgrade?{interruptedByUpgrade}:{}),...(before.waitFor==='external'&&(before.nextCheckAt||before.capabilityWait)||worker.evidenceRefs?.length&&worker.resultMode!=='context'?{preserveResultWait:true}:{})};
   // Persist the exact before-image and release command before crossing the store/journal boundary.
   this.journal.db.query('INSERT OR IGNORE INTO runtime_releases(action_key,json) VALUES(?,?)').run(actionKey,json({before,input}));
  }
  this.reconcileReleases();
 }
 private reconcileReleases(){
  const rows=this.journal.db.query('SELECT action_key,json FROM runtime_releases').all() as {action_key:string;json:string}[];
  for(const row of rows){
   const {before,input}=JSON.parse(row.json) as {before:Pursuit;input:ReleaseInput};
   let receipt:ReturnType<CoreMindService['release']>;
   try{receipt=this.service.release(input,RUNTIME_ACCESS);}
   catch(error){
    // A failed exact revision check committed no release. Retry from the latest target on the next reconciliation.
    if(error instanceof CoreError&&error.code==='CONFLICT')this.journal.db.query('DELETE FROM runtime_releases WHERE action_key=?').run(row.action_key);
    throw error;
   }
   if(receipt.value)this.admission.rebaseRuntimeRelease(before,receipt.value,input.runRef,input.interruptedByUpgrade);
   this.journal.db.query('DELETE FROM runtime_releases WHERE action_key=?').run(row.action_key);
  }
 }
 private hasPendingVerification(workerId:string){return !!this.journal.db.query('SELECT id FROM verification_pending WHERE worker_id=? AND handled=0').get(workerId);}
 verdict(input:VerdictInput,caller:{moduleId:string;hash:string;runId:string}){return this.verification.verdict(input,caller);}
 private pendingVerifications(){
  return this.journal.db.query('SELECT id,candidate_id,worker_id FROM verification_pending WHERE handled=0').all() as {id:string;candidate_id:string;worker_id:string}[];
 }
 private async applyVerification(){
  for(const row of this.pendingVerifications()){
   if(!this.verification.journal.get(row.id).settled)continue;
   const result=this.verification.assess(row.id);if(result.status==='pending')continue;
   const state=this.store.read(),candidate=state.candidates.find(c=>c.id===row.candidate_id),p=state.pursuits.find(p=>p.id===candidate?.pursuitId);
   const worker=this.journal.find(row.worker_id);
   const held=!!p&&this.pendingControl(p.id);
   if(held&&candidate)this.discardProgress(candidate.pursuitId,candidate.runRef);
   if(!held&&candidate&&p&&candidate.state==='pending'&&p.revision===candidate.pursuitRevision){
    const mutation={candidateId:candidate.id,expectedRevision:candidate.pursuitRevision,expectedVisibilityRevision:state.visibilityRevision,actionKey:`verification:${row.id}:apply`};
    if(result.verified)this.service.applyProgress({...mutation,verified:result.verified},RUNTIME_ACCESS);
    else {
     const reason=`Independent verification ${result.status}: ${result.reason}`;
     if(result.status==='needs-work'||result.status==='rejected'){
      const earlierRefs=new Set(state.candidates.filter(c=>c.pursuitId===p.id&&c.id!==candidate.id&&c.state==='rejected').flatMap(c=>c.artifactRefs));
      const artifacts=this.actions.list(p.id);
      const earlierDigests=new Set(artifacts.filter(a=>earlierRefs.has(a.ref)).map(a=>a.digest));
      if(worker&&artifacts.some(a=>candidate.artifactRefs.includes(a.ref)&&!earlierDigests.has(a.digest)))this.continueAfter(worker,reason);
     }
     this.service.rejectProgress({...mutation,reason},RUNTIME_ACCESS);
    }
   }
   if(worker)this.releaseActor(worker,`verification:${row.id}:release`);
   else console.error(json({component:'mind',event:'verification_worker_missing',requestId:row.id,workerId:row.worker_id}));
   this.journal.db.query('UPDATE verification_pending SET handled=1 WHERE id=?').run(row.id);
  }
 }
 view(){
  const e=this.journal.outstanding()??this.verification.outstanding()??this.admission.outstanding();
  const today=this.clock().slice(0,10), currentDay=(run:Execution)=>run.createdAt.startsWith(today);
  const main=this.journal.all().filter(currentDay);
  const all=[...main,...this.verification.journal.all().filter(currentDay),...this.admission.journal.all().filter(currentDay)];
  const state=this.store.read();
  return {phase:e?.status??'idle',lastCheckAt:this.lastCheckAt,error:this.lastError,
   current:e?{id:e.id,subject:e.subject,status:e.status,interactions:e.interactions,stopRequested:e.stopRequested,stopConfirmed:e.stopConfirmed,error:e.error}:null,
   retry:this.retryView(state),observationGaps:this.observationGaps(state),
   budget:{...this.observationBudget.view(),starts:main.length,organizerStarts:all.filter(e=>e.purpose==='organize').length,
    opportunities:all.filter(e=>e.purpose==='opportunity').length,cost:null,costStatus:'unknown',hardCostLimit:false},
   autonomousPublishing:{enabled:state.settings.autoSubmit,reason:state.settings.autoSubmit?
    'Runtime automatically submits proven deliveries through the independent lifecycle coordinator; user controls and lifecycle checks still apply':
    'autoSubmit is disabled; prepared deliveries wait for owner submission'}};
 }
 private retryView(state:CoreState){return (this.journal.db.query('SELECT subject,basis,attempts,next_retry_at AS nextRetryAt,error FROM runtime_schedule WHERE error IS NOT NULL ORDER BY next_retry_at IS NULL,next_retry_at').all() as {subject:string;basis:string;attempts:number;nextRetryAt:string|null;error:string}[]).filter(row=>{const p=state.pursuits.find(p=>p.id===row.subject);return p&&!p.paused&&!['done','ended'].includes(p.status)&&row.basis===this.basis(p,this.resultFollowUp(p,state),this.observedApplicationChange(p));}).map(({basis:_basis,...row})=>row);}
 cleanupWithdrawn(){this.reconcileReleases();this.organizer.cleanup(this.clock());const state=this.store.read();const live=new Set(state.evidence.filter(e=>!e.retractedAt&&!e.expiredAt).map(e=>e.id));for(const row of this.journal.db.query('SELECT evidence_id FROM runtime_understood').all() as {evidence_id:string}[])if(!live.has(row.evidence_id))this.journal.db.query('DELETE FROM runtime_understood WHERE evidence_id=?').run(row.evidence_id);const cleanup=this.journal.scrubInvalid(e=>this.contextAvailable(e,state));const verifier=this.verification.cleanupWithdrawn();const artifacts=this.actions.forgetPursuits(state.pursuits.filter(p=>p.paused&&!p.goal).map(p=>p.id)),application=artifacts.application;const admission=this.admission.cleanupWithdrawn();const delivery=this.hooks.cleanupWithdrawn?.();return {deferred:cleanup.deferred+verifier.deferred+admission.deferred+artifacts.deferred+(application?.deferred??0)+(delivery?.deferred??0),...(application?{application}:{}),...(delivery?{delivery}:{})};}
 close(){this.receipts.close();this.admission.close();this.verification.close();this.journal.close();}
}
