import { Database } from 'bun:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export function mainModelSelection(settings:{mainProviderId?:string;
 mainModel?:string}) { return {providerId:settings.mainProviderId,model:settings.mainModel}; }

export type Target = string | { moduleId: string; tool: string; direct?: boolean };
export type CoreCall = (target: Target, args: Record<string, unknown>, options?: { key?: string; timeoutMs?: number;
  expectedTarget?: { moduleId: string; hash?: string } }) => Promise<unknown>;
export type ToolFact = { runId: string; callId: string; target: Target; moduleId: string; hash: string;
 status: string; outputState: string; at?: string; output?: unknown; receipt?: unknown };
export type Execution = {
 id: string; purpose: 'understand'|'organize'|'pursuit'|'opportunity'; subject: string; basis?: string; evidenceRefs?: string[]; contextRefs?: { evidence: string[]; understandings: string[]; pursuits: string[]; feedback: string[] }; revision: number; visibilityRevision: number;
 resultMode?: 'context'|'external'; capabilityBaselines?: Record<string,string>; principal?: {moduleId:string;hash:string}; versionRecovery?: 'stopped'|'unadmitted'; key: string; args: Record<string, unknown>; tools: Target[]; createdAt: string; activityStartedAt: string|null;
 contextId: string|null; runId: string|null; cursor: string|null; automaticProvider?: true; status: 'prepared'|'running'|'waiting'|'unknown'|'settling'|'finished'|'failed';
 ended: boolean; active: boolean; terminalStatus?: string; stopRequested: boolean; stopConfirmed: boolean; stopKey: string;
 error: string|null; interactions: unknown[]; facts: ToolFact[]; summary: string; settled: boolean;
};
export type ExecutionHooks = {
 /** Rechecks current target/visibility versions immediately before each new dispatch. */
 current: (execution: Execution) => boolean;
 /** Actual persisted tool results; never model text. Must be idempotent by execution/callId. */
 settle: (execution: Execution) => Promise<void>;
 admitted?: (execution: Execution) => Promise<void>;
 identity?: () => Execution['principal'];
 selectProvider?: (now: string) => Promise<string | undefined>;
};
/** Persisted agent.read terminal evidence; kernel exposes uncertain stops as active/unknown. */
export function hasTerminalObservation(e:Execution){return !!e.runId&&e.ended&&!e.active&&!e.cursor&&['finished','failed','cancelled'].includes(e.terminalStatus??'');}
const targetKey = (t: Target) => typeof t === 'string' ? t : `${t.moduleId}:${t.tool}`;
const errorText = (e: unknown) => e instanceof Error ? e.message.slice(0, 500) : String(e).slice(0, 500);
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export function automaticProviderSelection(call: CoreCall) {
 let nextCheck = -Infinity, result: Promise<string | undefined> | undefined;
 return (now: string) => {
  const at = Date.parse(now);
  if (result && at < nextCheck) return result;
  nextCheck = at + 60_000;
  result = (async () => {
   const ready: { id: string; remote: boolean }[] = [];
   let cursor: string | undefined;
   const seen = new Set<string>();
   do {
    const page = await call('agent.providers', { limit: 100, ...(cursor ? { cursor } : {}) });
    if (!record(page) || !Array.isArray(page.items)) throw Error('Invalid Agent provider directory');
    for (const provider of page.items) {
     if (record(provider) && typeof provider.id === 'string' && provider.available === true &&
      record(provider.capabilities) && provider.capabilities.conversation === true)
      ready.push({ id: provider.id, remote: provider.capabilities.remote === true });
    }
    if (page.nextCursor == null) break;
    if (typeof page.nextCursor !== 'string' || !page.nextCursor || seen.has(page.nextCursor)) throw Error('Invalid Agent provider cursor');
    cursor = page.nextCursor;
    seen.add(cursor);
   } while (true);
   return (ready.find(p => p.id === 'pi' && !p.remote) ?? ready.find(p => !p.remote) ??
    ready.find(p => p.id === 'default') ?? ready[0])?.id;
  })().catch(error => {
   console.error(JSON.stringify({ component: 'mind', event: 'provider_directory_unavailable', error: errorText(error) }));
   return undefined;
  });
  return result;
 };
}
function runView(raw: unknown) {
 if (!record(raw) || typeof raw.runId !== 'string' || typeof raw.contextId !== 'string' || typeof raw.status !== 'string' || typeof raw.active !== 'boolean') throw Error('Invalid Agent run receipt');
 return { runId: raw.runId, contextId: raw.contextId, status: raw.status, active: raw.active };
}
/** This journal stores command identities and observations; all execution remains in kernel's unique queue. */
export function deliveryFactOutput(fact: ToolFact) {
 return fact.outputState==='complete'?fact.output:fact.receipt;
}
export class CoreExecutionJournal {
 readonly db: Database;
 private readonly table: string;
 constructor(directory: string, private readonly modelSelection?: () => {providerId?: string; model?: string}, scope: 'main'|'admission'|'verification' = 'main') {
  this.table = scope === 'main' ? 'executions' : `${scope}_executions`;
  mkdirSync(directory, {recursive:true,mode:0o700}); const path=join(directory,'mind.sqlite');
  this.db=new Database(path,{create:true}); chmodSync(path,0o600);
  this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS ${this.table}(id TEXT PRIMARY KEY, created_at TEXT NOT NULL, json TEXT NOT NULL);`);
 }
 all():Execution[] { return (this.db.query(`SELECT json FROM ${this.table} ORDER BY created_at,id`).all() as {json:string}[]).map(r=>JSON.parse(r.json) as Execution); }
 save(e:Execution) { this.db.query(`INSERT INTO ${this.table}(id,created_at,json) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json`).run(e.id,e.createdAt,JSON.stringify(e)); return structuredClone(e); }
 find(id:string):Execution|undefined {
  const row=this.db.query(`SELECT json FROM ${this.table} WHERE id=?`).get(id) as {json:string}|null;
  return row?JSON.parse(row.json) as Execution:undefined;
 }
 get(id:string):Execution { const execution=this.find(id);if(!execution)throw Error('Execution not found');return execution; }
 outstanding() {
  const pending=this.all().filter(e=>!e.settled);
  // Reconcile the dispatched command before a prepared verifier can be launched.
  return pending.find(e=>e.status!=='prepared')??pending[0];
 }
 prepare(input:{purpose:Execution['purpose'];subject:string;basis?:string;evidenceRefs?:string[];contextRefs?:Execution['contextRefs'];resultMode?:Execution['resultMode'];capabilityBaselines?:Execution['capabilityBaselines'];revision:number;visibilityRevision:number;prompt:string;tools:Target[];selection?:{providerId?:string;model?:string};principal?:{moduleId:string;hash:string}}, now:string) {
  return this.db.transaction(()=>{
   if(this.table!=='verification_executions'&&this.outstanding())throw Error('Previous execution or effect still requires reconciliation');
   if(input.tools.length>100 || new Set(input.tools.map(targetKey)).size!==input.tools.length)throw Error('Invalid selected tools');
   if(input.tools.some(t=>typeof t==='string' && (/^(approvals\.(resolve|request)|secrets\.|settings\.|agent\.(run|native)|modules\.(install|remove|rollback|promote))/.test(t)))) throw Error('Autonomous tool selection includes unrestricted administration');
   const id=randomUUID(),selection=input.selection??this.modelSelection?.();
   return this.save({id,purpose:input.purpose,subject:input.subject,basis:input.basis,contextRefs:input.contextRefs,...(input.evidenceRefs?{evidenceRefs:[...input.evidenceRefs]}:{}),...(input.resultMode?{resultMode:input.resultMode}:{}),...(input.capabilityBaselines?{capabilityBaselines:input.capabilityBaselines}:{}),revision:input.revision,visibilityRevision:input.visibilityRevision,principal:input.principal,key:`mind:${id}:run`,
    args:{prompt:input.prompt,lane:'background',tools:input.tools,kind:'conversation',...(selection?.providerId?{providerId:selection.providerId}:{}),...(selection?.model?{providerOptions:{model:selection.model}}:{})},tools:structuredClone(input.tools),createdAt:now,activityStartedAt:null,contextId:null,runId:null,cursor:null,status:'prepared',ended:false,active:false,stopRequested:false,stopConfirmed:false,stopKey:`mind:${id}:stop`,error:null,interactions:[],facts:[],summary:'',settled:false});
  }).immediate();
 }
 scrubInvalid(keep:(e:Execution)=>boolean){let deferred=0;for(const e of this.all()){
  if(keep(e))continue;
  if(!e.settled&&!e.runId&&e.status!=='prepared'){deferred++;continue;}
  if(!e.settled)e.stopRequested=true;
  e.args={};delete e.evidenceRefs;delete e.contextRefs;delete e.capabilityBaselines;e.interactions=[];e.facts=e.facts.map(({output:_output,receipt:_receipt,...f})=>f);e.summary='';e.error=null;this.save(e);
 }
  // A pinned reader may retain pre-scrub bytes. Always retry, including when rows are already clean.
  try{const checkpoint=this.db.query('PRAGMA wal_checkpoint(TRUNCATE)').get() as {busy:number};if(checkpoint.busy)deferred++;}
  catch(error){deferred++;console.error(JSON.stringify({component:'mind',event:'execution_checkpoint_failed',error:errorText(error)}));}
  return {deferred};}
 prune(now:string, retained: ReadonlySet<string>) { // Keep unresolved identities; finite recovery receipts rather than a lifetime cap.
  const floor=new Date(Date.parse(now)-30*86400000).toISOString();
  for(const e of this.all())if(e.settled&&e.createdAt<floor&&!retained.has(e.id))this.db.query(`DELETE FROM ${this.table} WHERE id=?`).run(e.id);
 }
 close(){this.db.close();}
}
/** Preserves original run command on lost reply, and unknown effects occupy concurrency until reconciled. */
export class CoreExecutor {
 private busy=false;
 private providerRetryAt = -Infinity;
 constructor(readonly journal:CoreExecutionJournal, readonly call:CoreCall, readonly hooks:ExecutionHooks){}
 async observeResults(runId:string):Promise<Execution> {
  const execution=this.journal.outstanding();
  if(!execution||execution.runId!==runId||!this.contentCurrent(execution))throw Error('Current Run required to observe original results');
  let cursor:string|undefined;
  for(let pageNumber=0;pageNumber<5;pageNumber++){
   const page=await this.call('agent.read',{runId,...(cursor?{cursor}:{}),limit:100,waitMs:0});
   if(!record(page)||!Array.isArray(page.items))throw Error('Invalid Agent observation page');
   const run=runView(page.run);
   if(run.runId!==runId||run.contextId!==execution.contextId||!this.contentCurrent(execution))throw Error('Run changed while observing results');
   for(const item of page.items)this.capture(execution,item);
   if(!page.nextCursor||page.nextCursor===cursor&&!page.items.length)return execution;
   if(typeof page.nextCursor!=='string'||page.nextCursor===cursor)throw Error('Invalid Agent observation cursor');
   cursor=page.nextCursor;
  }
  throw Error('Original results exceed the bounded observation window');
 }
 async reconcile(now=new Date().toISOString()) {
  if(this.busy)return; this.busy=true;
  try {
   let e=this.journal.outstanding(); if(!e)return;
   const identity=this.hooks.identity?.();
   if(this.hooks.identity&&!identity)return;
   e=this.refresh(e.id);
   if(identity&&e.principal&&e.principal.moduleId!==identity.moduleId)throw Error('Execution belongs to another application');
   if(e.versionRecovery){await this.settle(e);return;}
   if(identity&&(e.principal?.hash!==identity.hash)&&(e.principal||e.status!=='prepared')){
    const recovered=await this.recoverVersion(e,identity);
    if(!recovered)return;
    e=recovered;
   }
   if(hasTerminalObservation(e)&&e.facts.every(f=>f.status!=='unknown')){e.stopConfirmed=true;this.journal.save(e);await this.settle(e);return;}
   if(e.status==='settling'){await this.settle(e);return;}
   const current=this.hooks.current(e);
   if(!current)e.stopRequested=true;
   if(!e.runId){
    // Even when withdrawn, prepared/unknown requests must query the *original* command identity.
    // Pure prepared commands have no dispatch intent yet and may be cancelled without dispatch.
    if(e.stopRequested && e.status==='prepared'){e.status='failed';e.ended=true;e.active=false;e.stopConfirmed=true;this.journal.save(e);await this.settle(e);return;}
    if(this.hooks.selectProvider&&e.status==='unknown'&&!e.args.providerId){
     // A pre-upgrade automatic command may already have been admitted without a providerId in its arguments.
     const recovered=await this.recoverDispatch(e);
     if(recovered.runId){await this.readRun(recovered,now);return;}
     e=recovered;
    }
    if(this.hooks.selectProvider&&e.status==='prepared'&&!e.args.providerId){
     if(Date.parse(now)<this.providerRetryAt)return;
     const providerId=await this.hooks.selectProvider(now);
     e=this.refresh(e.id);
     if(e.stopRequested)return;
     if(!providerId){
      if(e.error!=='No available conversation provider'){
       e.error='No available conversation provider';this.journal.save(e);
       console.error(JSON.stringify({component:'mind',event:'provider_selection_waiting',error:e.error}));
      }
      return;
     }
     e.args={...e.args,providerId};e.automaticProvider=true;
    }
    e.principal ??= identity;
    e.status='unknown';this.journal.save(e); // durable before external call
    let receipt:unknown;
    const {content,...request}=e.args;
    const legacyEmptyContent=Array.isArray(content)&&content.length===0;
    try {receipt=await this.call('agent.run',legacyEmptyContent?request:e.args,{key:e.key});}
    catch(error){
     if(e.automaticProvider&&record(error)&&error.code==='conflict'&&error.message==='Agent request identity changed'){
      const recovered=await this.recoverDispatch(e);
      if(!recovered.runId)throw error;
      await this.readRun(recovered,now);return;
     }
     if(e.automaticProvider&&record(error)&&error.code==='unavailable'&&error.message==='No available registered provider'){
      e=await this.recoverDispatch(e);
      if(e.runId){await this.readRun(e,now);return;}
      delete e.args.providerId;
      this.providerRetryAt=Date.parse(now)+60_000;
      e.error=errorText(error);this.journal.save(e);
      console.error(JSON.stringify({component:'mind',event:'selected_provider_unavailable',error:e.error}));
      return;
     }
     if(!record(error)||error.reason!=='unsupported'||error.message!=='Provider does not support direct Run tools')throw error;
     const tools=e.tools.map(tool=>typeof tool==='string'?tool:{moduleId:tool.moduleId,tool:tool.tool});
     if(!e.tools.some(tool=>typeof tool!=='string'&&tool.direct))throw error;
     const proof=await this.call('agent.recover',{requestKey:e.key,...(e.principal?{sourceHash:e.principal.hash}:{})});
     if(!record(proof)||proof.state!=='unadmitted')throw error;
     e=this.refresh(e.id);
     e.key=`mind:${e.id}:deferred`;e.tools=tools;e.args={...e.args,tools};e.status='prepared';
     this.journal.save(e);
     return;
    }
    e=this.refresh(e.id);const run=runView(receipt);
    if(e.runId&&(e.runId!==run.runId||e.contextId!==run.contextId))throw Error('Run receipt identity mismatch');
    e.runId=run.runId;e.contextId=run.contextId;e.status='running';e.active=run.active;
    this.scrubStale(e);this.journal.save(e);
   }
   await this.readRun(e,now);
  } catch(error){
   const outstanding=this.journal.outstanding();
   if(outstanding){
    const e=this.refresh(outstanding.id);
    e.error=this.contentCurrent(e)?errorText(error):null;
    if(e.status!=='settling')e.status='unknown';
    this.journal.save(e);
   }
   console.error(JSON.stringify({component:'mind',event:'execution_reconciliation_failed',error:errorText(error)}));
  }
  finally{this.busy=false;}
 }
 private async recoverDispatch(e:Execution){
  const proof=await this.call('agent.recover',{requestKey:e.key,...(e.principal?{sourceHash:e.principal.hash}:{})});
  e=this.refresh(e.id);
  if(record(proof)&&proof.state==='unadmitted'){
   e.status='prepared';this.scrubStale(e);return this.journal.save(e);
  }
  if(!record(proof)||proof.state!=='current'||typeof proof.runId!=='string'||typeof proof.contextId!=='string')
   throw Error('Invalid Agent dispatch recovery proof');
  e.runId=proof.runId;e.contextId=proof.contextId;e.status='running';
  this.scrubStale(e);this.journal.save(e);return e;
 }
 private async readRun(e:Execution,now:string){
   this.journal.save(e);if(this.hooks.current(e))await this.hooks.admitted?.(e);e=this.refresh(e.id);
   if(e.stopRequested&&!e.stopConfirmed){
    const stopped=await this.call('agent.stop',{runId:e.runId},{key:e.stopKey});
    e=this.refresh(e.id);
    const run=runView(stopped);if(run.runId!==e.runId||run.contextId!==e.contextId)throw Error('Stop receipt identity mismatch');
    e.stopConfirmed=e.stopConfirmed||record(stopped)&&stopped.stopConfirmed===true;e.active=run.active;this.journal.save(e);
   }
   for(let i=0;i<5;i++){
    const page=await this.call('agent.read',{runId:e.runId,...(e.cursor?{cursor:e.cursor}:{}),limit:100,waitMs:0});
    e=this.refresh(e.id);
    if(!record(page)||!Array.isArray(page.items)||typeof page.ended!=='boolean'||!(page.nextCursor===null||typeof page.nextCursor==='string'))throw Error('Invalid Agent observation page');
    const run=runView(page.run);if(run.runId!==e.runId||run.contextId!==e.contextId)throw Error('Agent observation identity mismatch');
    if(run.active&&!e.activityStartedAt&&run.status!=='queued')e.activityStartedAt=now;
    for(const item of page.items)this.capture(e,item);
    const next=page.nextCursor as string|null;if(next&&next===e.cursor&&page.items.length)throw Error('Agent observation cursor did not advance');
    e.cursor=next;
 e.ended=page.ended;e.active=run.active;if(!run.active)e.terminalStatus=run.status;e.interactions=this.contentCurrent(e)&&Array.isArray(page.interactions)?page.interactions:[];
    e.status=run.status==='unknown'?'unknown':run.active?(e.interactions.length?'waiting':'running'):run.status==='finished'?'finished':'failed';e.error=null;
    if(hasTerminalObservation(e))e.stopConfirmed=true;
    this.journal.save(e);
    if(page.ended&&!next&&!run.active&&(!e.stopRequested||e.stopConfirmed)){await this.settle(e);return;}
    if(!next)break;
   }
 }
 private async recoverVersion(e:Execution,identity:NonNullable<Execution['principal']>){
  const args=e.runId&&e.contextId?{runId:e.runId,contextId:e.contextId}
   :{...(e.principal?{sourceHash:e.principal.hash}:{}),requestKey:e.key};
  const proof=e.status==='prepared'?{state:'unadmitted'}:await this.call('agent.recover',args);
  e=this.refresh(e.id);
  if(!record(proof))throw Error('Invalid Agent recovery proof');
  if(proof.state==='unadmitted'){
   if(e.runId)throw Error('Admitted Run cannot be recovered as unadmitted');
   e.versionRecovery='unadmitted';e.ended=true;e.active=false;e.stopConfirmed=true;
  }else if((proof.state==='current'||proof.state==='pending'||proof.state==='stopped'&&typeof proof.effectsPending==='boolean')
   &&typeof proof.runId==='string'&&typeof proof.contextId==='string'){
   if(e.runId&&(e.runId!==proof.runId||e.contextId&&e.contextId!==proof.contextId))throw Error('Agent recovery identity mismatch');
   e.runId=proof.runId;e.contextId=proof.contextId;
   if(proof.state==='current'){
    if(e.principal)throw Error('Previous version Run belongs to the current version');
    e.principal=identity;
    return this.journal.save(e);
   }
   e.stopConfirmed=proof.state==='stopped';e.active=!e.stopConfirmed;e.ended=e.stopConfirmed;
   if(proof.state==='stopped'&&!proof.effectsPending)e.versionRecovery='stopped';
  }else throw Error('Invalid Agent recovery proof');
  e.stopRequested=true;e.status='unknown';e.interactions=[];delete e.terminalStatus;
  e.error=e.versionRecovery?null:e.stopConfirmed?'Previous version stopped with unresolved tool effects':'Waiting for confirmed stop of previous version';
  if(e.versionRecovery)e.facts=[];
  this.journal.save(e);
  if(e.versionRecovery)await this.settle(e);
 }
 /** Async replies may only update observations on the latest journal row, never restore a pre-withdrawal snapshot. */
 private refresh(id:string){const e=this.journal.get(id);this.scrubStale(e);return e;}
 private contentCurrent(e:Execution){return Object.keys(e.args).length>0&&this.hooks.current(e);}
 private scrubStale(e:Execution){
  if(this.hooks.current(e)&&Object.keys(e.args).length)return;
  if(!e.settled)e.stopRequested=true;
  // Unknown dispatches retain the exact original arguments until their run identity is recovered.
  if(!e.settled&&!e.runId&&e.status!=='prepared')return;
  e.args={};delete e.evidenceRefs;delete e.contextRefs;delete e.capabilityBaselines;e.interactions=[];e.facts=e.facts.map(({output:_output,receipt:_receipt,...f})=>f);e.summary='';e.error=null;
 }
 private capture(e:Execution,raw:unknown){
  if(!record(raw)||raw.kind!=='tool-result'||!record(raw.payload)||raw.payload.type!=='tool-result'||!record(raw.payload.value))return;
  const v=raw.payload.value;
  if(v.runId!==e.runId||typeof v.callId!=='string'||typeof v.moduleId!=='string'||typeof v.hash!=='string'||typeof v.status!=='string'||typeof v.outputState!=='string')return;
  const t=v.target;if(!(typeof t==='string'||record(t)&&typeof t.moduleId==='string'&&typeof t.tool==='string'))return;
  // Kernel result identity is the called target. Run ownership is authenticated by agent.read.
  if(typeof t!=='string'&&t.moduleId!==v.moduleId)return;
  if(typeof t==='string'&&v.moduleId.startsWith('system:')&&v.moduleId!==`system:${t.split('.')[0]}`)return;
  if(e.principal&&v.moduleId===e.principal.moduleId&&v.hash!==e.principal.hash)return;
  if(!e.tools.some(selected=>targetKey(selected)===targetKey(t as Target)))return;
  const fact={runId:e.runId!,callId:v.callId,target:t as Target,moduleId:v.moduleId,hash:v.hash,status:v.status,outputState:v.outputState,...(typeof raw.at==='string'?{at:raw.at}:{}),...(this.contentCurrent(e)?v.outputState==='complete'?{output:v.output}:{receipt:v.receipt}:{})};
  const at=e.facts.findIndex(f=>f.callId===fact.callId);if(at<0)e.facts.push(fact);else e.facts[at]=fact;
 }
 private async settle(e:Execution){
  e=this.refresh(e.id);
  if(hasTerminalObservation(e))e.stopConfirmed=true;
  // A changed visibility alone is not evidence of a stopped execution.
  if(e.runId&&e.stopRequested&&!e.stopConfirmed){e.status='unknown';this.journal.save(e);return;}
  if(e.facts.some(f=>f.status==='unknown')){e.status='unknown';e.error=this.contentCurrent(e)?'Original tool effect remains unknown; no new execution will start':null;this.journal.save(e);return;}
  e.status='settling';this.journal.save(e);
  await this.hooks.settle(e);e=this.journal.get(e.id);e.settled=true;e.status=e.terminalStatus==='finished'&&!e.stopRequested?'finished':'failed';e.args={};delete e.evidenceRefs;delete e.contextRefs;delete e.capabilityBaselines;e.interactions=[];e.facts=e.facts.map(({output:_output,receipt:_receipt,...f})=>f);this.journal.save(e);
 }
 async stop(){const e=this.journal.outstanding();if(e){e.stopRequested=true;this.journal.save(e);await this.reconcile();}}
}
