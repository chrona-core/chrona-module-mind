import { z } from 'zod';
import { coreDigest, type CoreMindStore } from './core-store';
import type { CoreExecutionJournal } from './core-execution';

const resultSchema = z.object({
 evidenceRefs:z.array(z.string().min(1).max(128)).min(1).max(50),
 summary:z.string().trim().min(1).max(3000),
 decision:z.enum(['investigate','defer','uncertain']),
}).strict();
type Organized = z.infer<typeof resultSchema> & {at:string;visibilityRevision:number};

export class CoreOrganizer {
 constructor(private store:CoreMindStore,private journal:CoreExecutionJournal){
  journal.db.exec('CREATE TABLE IF NOT EXISTS runtime_organized(id TEXT PRIMARY KEY,json TEXT NOT NULL)');
 }
 result(input:unknown,runId:string){
  const e=this.journal.outstanding();
  if(!e||e.purpose!=='organize'||e.runId!==runId||e.stopRequested)throw Error('Current organizer execution required');
  const result=resultSchema.parse(input);
  if(coreDigest([...result.evidenceRefs].sort())!==coreDigest([...(e.evidenceRefs??[])].sort()))throw Error('Organizer must account for the exact source batch');
  return result;
 }
 cleanup(at:string){
  const state=this.store.read(),live=new Set(state.evidence.filter(e=>!e.retractedAt&&!e.expiredAt).map(e=>e.id));
  for(const row of this.journal.db.query('SELECT id,json FROM runtime_organized').all() as {id:string;json:string}[]){
   const r=JSON.parse(row.json) as Organized;
   if(r.visibilityRevision!==state.visibilityRevision||r.evidenceRefs.some(id=>!live.has(id))||Date.parse(at)-Date.parse(r.at)>30*86400000)this.journal.db.query('DELETE FROM runtime_organized WHERE id=?').run(row.id);
  }
 }
}
