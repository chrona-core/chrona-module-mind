import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import type { CoreMindService } from './core-service';
import type { CoreCall } from './core-execution';
import { CoreError, type CoreAccess, type GuardActionInput } from './core-types';
import type { CoreApplication, ApplicationInvokeInput, ApplicationReceipt } from './core-application';
import { canonical, coreDigest } from './core-store';
import { projectApplicationOverview } from './core-application-projection';
import { recordObservationContradiction } from './application-observations';
/** Lazy because the authoritative self module ID is available only after identity verification. */
export type ApplicationActionAdapter = Pick<CoreApplication, 'invoke' | 'readReceipt' | 'cleanupWithdrawn'> & Partial<Pick<CoreApplication, 'compareRead' | 'reconcileWrites' | 'writeRefs' | 'approvedReadRefs'>>;
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
/** Full artifact views share the original receipt and its authorization, never a second stored body. */
export const applicationReceiptRef=(ref:string)=>ref.startsWith('mind-application:')&&ref.endsWith(':full')?ref.slice(0,-5):ref;
const applicationTitle=(receipt:ApplicationReceipt,title?:string)=>
 `Application ${receipt.effect} ${title??receipt.applicationName??coreDigest([receipt.moduleId,receipt.tool]).slice(0,16)}`;
export type DocumentArtifact={ref:string;digest:string;title:string;body:string;format:'markdown'|'text';pursuitId:string;visibilityRevision:number;createdAt:string};
/** Concrete documents and reviewed persisted application receipts, guarded by the live core. */
export class CoreActions {
 readonly db:Database;
 private lastApplicationCleanup:ReturnType<ApplicationActionAdapter['cleanupWithdrawn']>|undefined;
 get applicationCleanup(){return this.lastApplicationCleanup?{...this.lastApplicationCleanup}:undefined;}
 constructor(directory:string,private readonly service:CoreMindService,private readonly application?:()=>ApplicationActionAdapter){
  mkdirSync(directory,{recursive:true,mode:0o700});const path=join(directory,'mind.sqlite');this.db=new Database(path,{create:true});chmodSync(path,0o600);
  this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS documents(ref TEXT PRIMARY KEY, action_key TEXT UNIQUE NOT NULL, input_digest TEXT NOT NULL, json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS application_reads(ref TEXT PRIMARY KEY, pursuit_id TEXT NOT NULL, goal_digest TEXT);');
  if(!(this.db.query('PRAGMA table_info(application_reads)').all() as {name:string}[]).some(c=>c.name==='goal_digest'))this.db.exec('ALTER TABLE application_reads ADD COLUMN goal_digest TEXT;');
 }
 create(input:GuardActionInput&{document:{title:string;body:string;format?:'markdown'|'text'}},access:CoreAccess){
  if(input.target!=='document')throw new CoreError('INVALID_INPUT','Only local document creation is available through this effect adapter');
  const d=input.document;if(!d||typeof d.title!=='string'||typeof d.body!=='string'||!d.body.trim()||d.body.length>150000||d.title.length>200)throw new CoreError('INVALID_INPUT','A bounded, nonempty local document is required');
  // Core guard atomically checks current responsibility, pursuit revision and visibility, including replays.
  const guard={...input,arguments:{title:d.title,body:d.body,format:d.format??'markdown'}};
  this.service.guardAction(guard,access);
  const document = this.db.transaction(()=>{
   const signature=digest(JSON.stringify(guard.arguments));const prior=this.db.query('SELECT input_digest,json FROM documents WHERE action_key=?').get(input.actionKey) as {input_digest:string;json:string}|null;
   if(prior){if(prior.input_digest!==signature)throw new CoreError('CONFLICT','Same action key cannot change document');return JSON.parse(prior.json) as DocumentArtifact;}
   const document:DocumentArtifact={ref:`mind-document:${digest(input.actionKey)}`,digest:digest(d.body),title:d.title,body:d.body,format:d.format??'markdown',pursuitId:input.pursuitId,visibilityRevision:input.expectedVisibilityRevision,createdAt:new Date().toISOString()};
   this.db.query('INSERT INTO documents(ref,action_key,input_digest,json) VALUES(?,?,?,?)').run(document.ref,input.actionKey,signature,JSON.stringify(document));return document;
  }).immediate();
  this.service.recordAction({actionKey:`${input.actionKey}:outcome`,expectedVisibilityRevision:this.service.store.read().visibilityRevision,effectActionKey:input.actionKey,outcome:'succeeded',originalReceiptRef:document.ref},{subject:'mind:document-adapter',role:'runtime',scopes:[{}]});
  return document;
 }
 private applicationAdapter(){if(!this.application)throw new CoreError('INVALID_INPUT','Application actions are unavailable');return this.application();}
 private applicationArtifact(receipt:ApplicationReceipt,full=false):DocumentArtifact{
  if(!(receipt.status==='succeeded'||receipt.effect==='write'&&receipt.status==='failed')||receipt.responseBody===undefined||!receipt.responseDigest)throw new CoreError('CONFLICT','Application effect has no confirmed successful receipt');
  if(coreDigest(receipt.responseBody)!==receipt.responseDigest)throw Error('Application response digest mismatch');
  // Projection is recomputed from the original receipt; no second response body or cache is stored.
  const projection=receipt.focus?projectApplicationOverview(receipt.responseBody,receipt.focus):undefined;
  const projected=full?undefined:projection;
  const content=projected?{response:projected.response,projection:projected.projection}:{response:receipt.responseBody};
  const body=canonical({kind:receipt.effect==='write'?'application-write':'application-read',receiptRef:receipt.ref,adapterId:receipt.adapterId,moduleId:receipt.moduleId,activeHash:receipt.activeHash,
   tool:receipt.tool,argsDigest:receipt.argsDigest,responseDigest:receipt.responseDigest,...content,
   pursuitId:receipt.pursuitId,pursuitRevision:receipt.pursuitRevision,visibilityRevision:receipt.visibilityRevision,
   actor:receipt.actor,runRef:receipt.runRef});
  return {ref:full&&projection?`${receipt.ref}:full`:receipt.ref,digest:digest(body),title:applicationTitle(receipt,projected?.title),body,format:'text',
   pursuitId:receipt.pursuitId,visibilityRevision:receipt.visibilityRevision,createdAt:receipt.completedAt??receipt.createdAt};
 }
 async applicationRead(input:ApplicationInvokeInput,access:CoreAccess,deadlineAt?:string,checkExecution?:()=>void):Promise<DocumentArtifact|ApplicationReceipt>{
  // Ignore all model-provided bodies, outcomes and identities, including extra fields in tool JSON.
  const pursuit=this.service.detail({kind:'pursuit',id:input.pursuitId},access);
  const receipt=await this.applicationAdapter().invoke({actionKey:input.actionKey,pursuitId:input.pursuitId,expectedRevision:input.expectedRevision,
   expectedVisibilityRevision:input.expectedVisibilityRevision,adapterId:input.adapterId,applicationTarget:input.applicationTarget,params:input.params,effect:input.effect,...(input.focus?{focus:input.focus}:{}),...(input.fromReceipt!==undefined?{fromReceipt:input.fromReceipt}:{})},access,deadlineAt,checkExecution);
  if (receipt.status === 'succeeded' && receipt.effect === 'read' && receipt.applicationName === 'qq' && receipt.tool === 'request-status') {
   try {
    recordObservationContradiction(this.service.store, this.service, { module: 'qq', moduleId: receipt.moduleId, hash: receipt.activeHash }, receipt.responseBody);
   } catch (error) {
    console.error(JSON.stringify({ component: 'mind', event: 'observation_contradiction_failed', reason: error instanceof CoreError ? error.code : 'failed' }));
   }
  }
  if(receipt.status==='succeeded'||receipt.effect==='write')
   this.db.query('INSERT OR IGNORE INTO application_reads(ref,pursuit_id,goal_digest) VALUES(?,?,?)').run(receipt.ref,receipt.pursuitId,coreDigest({goal:pursuit.goal,criteria:pursuit.completionCriteria,scope:pursuit.scope}));
  return receipt.status==='succeeded'?this.read(receipt.ref,access):receipt;
 }
 async reconcileApplicationWrites(runRef:string){
  return (this.application ? await this.applicationAdapter().reconcileWrites?.(runRef) : undefined) ?? {settled:true,observed:false};
 }
 tokenVerificationReceipt(ref:string,pursuitId:string,access:CoreAccess){
  if(!this.application || !this.db.query('SELECT 1 FROM application_reads WHERE ref=? AND pursuit_id=?').get(ref,pursuitId))return;
  const receipt=this.applicationAdapter().readReceipt(ref,access);
  if(receipt.effect!=='read'||receipt.status!=='succeeded'||receipt.focus||receipt.applicationName!=='token-usage'||
   receipt.tool!=='verification-status'||receipt.adapterId!==`builtin:token-usage.verification-status:${coreDigest([receipt.moduleId,receipt.activeHash])}`||
   receipt.argsDigest!==coreDigest({}))return;
  this.readApplication(ref,access,false);
  return receipt;
 }
 async compareApplicationRead(ref:string,pursuitId:string,fields:string[],access:CoreAccess,call:CoreCall,current:()=>boolean){
  const receiptRef=applicationReceiptRef(ref);
  if(this.readApplication(receiptRef,access,false).pursuitId!==pursuitId)throw Error('Observation belongs to another pursuit');
  return this.applicationAdapter().compareRead?.(receiptRef,pursuitId,fields,access,call,current);
 }
 private readApplication(ref:string,access:CoreAccess,full:boolean){
  const receiptRef=applicationReceiptRef(ref),receipt=this.applicationAdapter().readReceipt(receiptRef,access);
  const pursuit=this.service.detail({kind:'pursuit',id:receipt.pursuitId},access);
  const original=this.db.query('SELECT goal_digest FROM application_reads WHERE ref=?').get(receiptRef) as {goal_digest:string|null}|null;
  const goalDigest=original?.goal_digest??receipt.goalDigest;
  const sameGoal=goalDigest?
   goalDigest===coreDigest({goal:pursuit.goal,criteria:pursuit.completionCriteria,scope:pursuit.scope}):pursuit.revision===receipt.pursuitRevision;
  if(!sameGoal||!pursuit.goal)throw new CoreError('CONFLICT','Application read belongs to a different pursuit goal revision');
  return this.applicationArtifact(receipt,full||ref!==receiptRef);
 }
 read(ref:string,access:CoreAccess={subject:'mind:artifact-reader',role:'runtime',scopes:[{}]},options:{full?:boolean}={}){
  if(ref.startsWith('mind-application:'))return this.readApplication(ref,access,options.full===true);
  const r=this.db.query('SELECT json FROM documents WHERE ref=?').get(ref) as {json:string}|null;
  if(!r)throw new CoreError('NOT_FOUND','Document not found');
  const d=JSON.parse(r.json) as DocumentArtifact;
  if(digest(d.body)!==d.digest)throw Error('Document digest mismatch');
  const pursuit=this.service.detail({kind:'pursuit',id:d.pursuitId},access);
  if(!pursuit.goal)throw new CoreError('CONFLICT','Document pursuit has been withdrawn');
  return d;
 }
 list(pursuitId:string,access?:CoreAccess){
  const reader=access??{subject:'mind:artifact-reader',role:'runtime' as const,scopes:[{}]};
  const pursuit=this.service.detail({kind:'pursuit',id:pursuitId},reader);
  if(!pursuit.goal)return [];
  const documents=(this.db.query('SELECT json FROM documents').all() as {json:string}[]).map(r=>JSON.parse(r.json) as DocumentArtifact).filter(d=>d.pursuitId===pursuitId);
  const reads=this.db.query('SELECT ref FROM application_reads WHERE pursuit_id=?').all(pursuitId) as {ref:string}[];
  const adapter=this.application?this.applicationAdapter():undefined;
  const refs=new Set([...reads.map(r=>r.ref),...(adapter?.writeRefs?.(pursuitId)??[]),...(adapter?.approvedReadRefs?.(pursuitId)??[])]);
  const applications=[...refs].flatMap(ref=>{
   try{
    const compact=this.read(ref,reader),full=this.read(ref,reader,{full:true});
    return compact.digest===full.digest?[compact]:[compact,full];
   }catch(error){console.error(JSON.stringify({component:'mind',event:'application_artifact_unavailable',ref,error:error instanceof Error?error.message:String(error)}));return [];}// Withdrawn/changed-goal receipts are not current visible artifacts.
  });
  return [...documents,...applications].map(({body:_body,...d})=>d);
 }
 /** Forget removes local derived content; occurred effects remain content-free in the core ledger. */
 forgetPursuits(ids:string[]){const set=new Set(ids);for(const row of this.db.query('SELECT ref,json FROM documents').all() as {ref:string;json:string}[])if(set.has((JSON.parse(row.json) as DocumentArtifact).pursuitId))this.db.query('DELETE FROM documents WHERE ref=?').run(row.ref);
  for(const id of ids)this.db.query('DELETE FROM application_reads WHERE pursuit_id=?').run(id);
  // Visibility/source withdrawal can affect receipts even when no pursuit was fully erased.
  let applicationCleanup:ReturnType<ApplicationActionAdapter['cleanupWithdrawn']>|undefined;
  if(this.application)applicationCleanup=this.applicationAdapter().cleanupWithdrawn();
  // These rows contain only receipt identities and goal digests. Keep them through
  // temporary source gaps or read failures so repaired coverage restores discovery.
  // Explicitly forgotten pursuits were removed above; the adapter scrubs withdrawn bodies.
  this.lastApplicationCleanup=applicationCleanup;
  // Retry on every maintenance pass, even after all documents have been deleted or after restart.
  let deferred=0;
  try{const checkpoint=this.db.query('PRAGMA wal_checkpoint(TRUNCATE)').get() as {busy:number};if(checkpoint.busy)deferred++;}
  catch(error){deferred++;console.error(JSON.stringify({component:'mind',event:'artifact_checkpoint_failed',error:error instanceof Error?error.message:String(error)}));}
  return {deferred,...(applicationCleanup?{application:applicationCleanup}:{})};}
 close(){this.db.close();}
}
