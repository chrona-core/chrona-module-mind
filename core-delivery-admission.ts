import {Database} from 'bun:sqlite';
import {chmodSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {canonical} from './core-store';
import {deliveryFactOutput,type CoreExecutionJournal,type Execution} from './core-execution';
import type {DeliveryRecord} from './core-delivery';
const text=z.string().min(1).max(200),hash=z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const admission=z.object({admissionId:text,requestKey:text,submitter:z.object({moduleId:text,hash}).strict(),target:z.object({name:text,moduleId:text.nullable(),expectedActiveHash:hash.nullable()}).strict()}).strict();
const legacyAdmission=admission.omit({target:true}).extend({targets:z.tuple([admission.shape.target])});
type Proof={executionId:string;runId:string;principal:{moduleId:string;hash:string};callId:string;value:z.infer<typeof admission>};
/** Retains authenticated selected admission facts before the worker journal erases result bodies.
 * The owner coordinator consumes this proof; no caller-supplied admission object is authority. */
export class CoreDeliveryAdmission {
 private db:Database;
 constructor(directory:string,private journal:CoreExecutionJournal){const path=join(directory,'mind.sqlite');this.db=new Database(path,{create:true});chmodSync(path,0o600);this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS proofs(id TEXT PRIMARY KEY,json TEXT NOT NULL)');}
 capture(e:Execution){
  const actual=this.journal.get(e.id);
  if(canonical(actual)!==canonical(e)||!e.runId||!e.principal||!e.ended||e.active||e.settled||e.status!=='settling'||e.terminalStatus!=='finished'||e.stopRequested||e.facts.some(f=>f.status==='unknown'))return 0;
  let count=0;
  for(const f of e.facts){
   if(f.runId!==e.runId||!f.hash||f.status!=='succeeded')continue;
   const system=f.target==='modules.admit'&&f.moduleId==='system:modules'&&e.tools.includes('modules.admit');
   const target=f.target;
   const author=typeof target==='object'&&target.moduleId===f.moduleId&&['source','stage'].includes(target.tool)&&
    e.tools.some(tool=>typeof tool==='object'&&tool.moduleId===target.moduleId&&tool.tool===target.tool);
   const result=deliveryFactOutput(f);
   const output=system?result:author&&result&&typeof result==='object'&&'admission'in result?result.admission:undefined;
   const parsed=admission.safeParse(output);
   if(!parsed.success||(author&&(parsed.data.submitter.moduleId!==f.moduleId||parsed.data.submitter.hash!==f.hash)))continue;
   const value=parsed.data;if((value.target.moduleId===null)!==(value.target.expectedActiveHash===null))continue;
   const proof:Proof={executionId:e.id,runId:e.runId,principal:e.principal,callId:f.callId,value};
   const prior=this.db.query('SELECT json FROM proofs WHERE id=?').get(value.admissionId) as {json:string}|null;
   if(prior){
    const saved=JSON.parse(prior.json) as Proof;
    if(canonical({...saved,callId:proof.callId})!==canonical(proof))throw Error('Original admission proof identity changed');
   }
   this.db.query('INSERT OR IGNORE INTO proofs(id,json) VALUES(?,?)').run(value.admissionId,JSON.stringify(proof));count++;
  }return count;
 }
 verify(record:Readonly<DeliveryRecord>){
  const row=this.db.query('SELECT json FROM proofs WHERE id=?').get(record.admissionId) as {json:string}|null;
  if(!row)throw Error('Authenticated original selected admission proof unavailable');
  const p=JSON.parse(row.json) as Proof;
  const current=admission.safeParse(p.value), legacy=legacyAdmission.safeParse(p.value);
  const target=current.success?current.data.target:legacy.success?legacy.data.targets[0]:null;
  if(p.executionId!==record.worker.executionId||p.runId!==record.worker.runId||canonical(p.principal)!==canonical(record.worker.principal)||canonical(p.value.submitter)!==canonical(record.author)||p.value.admissionId!==record.admissionId||canonical([target])!==canonical(record.materials.map(m=>({name:m.name,moduleId:m.baseline?.moduleId??null,expectedActiveHash:m.baseline?.expectedActiveHash??null})).sort((a,b)=>a.name.localeCompare(b.name))))throw Error('Original admission does not authorize this exact capability handoff and update baselines');
 }
 close(){this.db.close();}
}
