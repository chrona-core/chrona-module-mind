import {test,expect} from 'bun:test';
import fc from 'fast-check';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {automaticProviderSelection,CoreExecutionJournal,CoreExecutor,type CoreCall,type Execution,type ToolFact} from './core-execution';
function fixture(){const dir=mkdtempSync(join(tmpdir(),'mind-execution-'));const journal=new CoreExecutionJournal(dir);return {dir,journal,cleanup(){journal.close();rmSync(dir,{recursive:true,force:true});}};}
const input={purpose:'understand' as const,subject:'batch:1',revision:1,visibilityRevision:1,prompt:'Understand source evidence',tools:[{moduleId:'mind-id',tool:'progress'}]};
const now='2026-11-13T14:00:00.000Z';
test('main, admission and verification journals share one file and release their own actor after settlement',()=>{
 const f=fixture(),admission=new CoreExecutionJournal(f.dir,undefined,'admission'),verification=new CoreExecutionJournal(f.dir,undefined,'verification');
 try{
  const entries=[f.journal,admission,verification].map(journal=>journal.prepare(input,now));
  for(const [i,journal] of [f.journal,admission,verification].entries()){
   expect(journal.all().map(e=>e.id)).toEqual([entries[i]!.id]);
   if(journal!==verification)expect(()=>journal.prepare(input,now)).toThrow('Previous execution');
   const e=entries[i]!;e.settled=true;journal.save(e);
   expect(journal.prepare(input,now).id).not.toBe(e.id);
  }
 }finally{verification.close();admission.close();f.cleanup();}
});
test('[SDK-071] lost reply and restart reconcile the original Run with a legacy request',async()=>{
 const f=fixture();let runCalls=0;const keys:string[]=[];let settled:Execution|undefined;
 const call:CoreCall=async(target,args,options)=>{if(target==='agent.run'){expect(args).not.toHaveProperty('content');runCalls++;keys.push(options!.key!);if(runCalls===1)throw Error('reply lost');return {runId:'r',contextId:'c',active:true,status:'running'};}
 if(target==='agent.read')return {run:{runId:'r',contextId:'c',active:false,status:'finished'},ended:true,nextCursor:null,interactions:[],items:[
 {kind:'tool-result',payload:{type:'tool-result',value:{runId:'other',callId:'forged',target:input.tools[0],moduleId:'mind-id',hash:'h',status:'succeeded',outputState:'complete',output:{receipt:'wrong'}}}},
 {at:now,kind:'tool-result',payload:{type:'tool-result',value:{runId:'r',callId:'yes',target:input.tools[0],moduleId:'mind-id',hash:'h',status:'succeeded',outputState:'complete',output:{receipt:'actual'}}}},
 ]};throw Error('Unexpected '+target);};
 try{const entry=f.journal.prepare(input,now);f.journal.save({...entry,args:{...entry.args,content:[]}});await new CoreExecutor(f.journal,call,{current:()=>true,settle:async e=>{settled=e;}}).reconcile(now);expect(f.journal.outstanding()?.status).toBe('unknown');
 await new CoreExecutor(f.journal,call,{current:()=>true,settle:async e=>{settled=structuredClone(e);}}).reconcile(now);expect(keys[0]).toBe(keys[1]);expect(settled?.facts.map(f=>f.callId)).toEqual(['yes']);expect(settled?.facts[0]?.at).toBe(now);expect(f.journal.outstanding()).toBeUndefined();}finally{f.cleanup();}
});
test('unsupported direct exposure falls back only after the original command is confirmed unadmitted',async()=>{
 const f=fixture();try{
  const target={moduleId:'mind-id',tool:'verdict',direct:true};
  const e=f.journal.prepare({...input,tools:[target]},now);
  const keys:string[]=[];
  let recovered=false;
  const call:CoreCall=async(name,args,options)=>{
   if(name==='agent.recover'){expect(args).toEqual({requestKey:e.key});return {state:recovered?'unadmitted':'pending'};}
   if(name==='agent.run'){
    keys.push(options!.key!);
    if(options?.key===e.key)throw Object.assign(new Error('Provider does not support direct Run tools'),{reason:'unsupported'});
    expect(args.tools).toEqual([{moduleId:target.moduleId,tool:target.tool}]);
    return {runId:'r',contextId:'c',active:true,status:'queued'};
   }
   return {run:{runId:'r',contextId:'c',active:true,status:'queued'},items:[],ended:false,nextCursor:null};
  };
  const executor=new CoreExecutor(f.journal,call,{current:()=>true,settle:async()=>{}});
  await executor.reconcile(now);expect(f.journal.outstanding()?.key).toBe(e.key);
  recovered=true;await executor.reconcile(now);
  expect(f.journal.outstanding()?.status).toBe('prepared');
  await executor.reconcile(now);
  expect(keys).toEqual([e.key,e.key,`mind:${e.id}:deferred`]);
  expect(f.journal.outstanding()?.runId).toBe('r');
 }finally{f.cleanup();}
});
test('withdrawal before dispatch cancels without any Agent call; unknown stop keeps occupying concurrency',async()=>{
 const f=fixture();let calls=0;try{f.journal.prepare(input,now);const ex=new CoreExecutor(f.journal,async()=>{calls++;throw Error('not expected');},{current:()=>false,settle:async()=>{}});await ex.reconcile(now);expect(calls).toBe(0);expect(f.journal.outstanding()).toBeUndefined();
 f.journal.prepare(input,now);let current=true;const call:CoreCall=async t=>t==='agent.run'?{runId:'r',contextId:'c',status:'running',active:true}:t==='agent.stop'?{runId:'r',contextId:'c',status:'stopping',active:true,stopConfirmed:false}:{run:{runId:'r',contextId:'c',status:'running',active:true},ended:false,nextCursor:null,items:[],interactions:[]};
 const running=new CoreExecutor(f.journal,call,{current:()=>current,settle:async()=>{}});await running.reconcile(now);current=false;await running.reconcile(now);expect(f.journal.outstanding()?.stopRequested).toBe(true);expect(f.journal.outstanding()?.stopConfirmed).toBe(false);expect(()=>f.journal.prepare(input,now)).toThrow('Previous execution');}finally{f.cleanup();}
});
test('unrelated admin targets rejected, queued wait does not consume activity timeout',async()=>{
 const f=fixture();try{let e=f.journal.prepare(input,now);e.settled=true;f.journal.save(e);expect(()=>f.journal.prepare({...input,tools:['approvals.resolve']},now)).toThrow('administration');
 e=f.journal.prepare(input,now);const ex=new CoreExecutor(f.journal,async t=>t==='agent.run'?{runId:'r',contextId:'c',active:true,status:'queued'}:{run:{runId:'r',contextId:'c',active:true,status:'queued'},items:[],ended:false,nextCursor:null,interactions:[]},{current:()=>true,settle:async()=>{}});await ex.reconcile('2026-11-15T01:00:00Z');expect(f.journal.outstanding()?.activityStartedAt).toBeNull();expect(f.journal.outstanding()?.stopRequested).toBe(false);}finally{f.cleanup();}
});
test('real called target identities retain selected Author and kernel facts while rejecting wrong run, self hash and target identity',async()=>{
 const f=fixture();let settled:Execution|undefined;
 const principal={moduleId:'mind-id',hash:'mind-hash'},author={moduleId:'author-id',hash:'author-hash'};
 const targets=[{moduleId:author.moduleId,tool:'stage'},'modules.admit',...input.tools];
 const result=(callId:string,target:typeof targets[number],moduleId:string,hash:string,runId='r')=>({kind:'tool-result',payload:{type:'tool-result',value:{runId,callId,target,moduleId,hash,status:'succeeded',outputState:'complete',output:{receipt:callId}}}});
 const call:CoreCall=async target=>target==='agent.run'?{runId:'r',contextId:'c',status:'running',active:true}:{run:{runId:'r',contextId:'c',status:'finished',active:false},ended:true,nextCursor:null,interactions:[],items:[
  result('stage',targets[0]!,author.moduleId,author.hash),result('admission','modules.admit','system:modules','kernel-contract-hash'),
  result('self',input.tools[0]!,principal.moduleId,principal.hash),result('wrong-run',targets[0]!,author.moduleId,author.hash,'other'),
  result('wrong-object',targets[0]!,principal.moduleId,principal.hash),result('wrong-system','modules.admit','system:agent','contract'),
  result('wrong-self-hash',input.tools[0]!,principal.moduleId,'stale'),result('unselected',{moduleId:'other',tool:'read'},'other','hash'),
 ]};
 try{f.journal.prepare({...input,tools:targets,principal},now);await new CoreExecutor(f.journal,call,{current:()=>true,settle:async e=>{settled=structuredClone(e);}}).reconcile(now);expect(settled?.facts.map(x=>x.callId)).toEqual(['stage','admission','self']);expect(settled?.principal).toEqual(principal);expect(f.journal.outstanding()).toBeUndefined();}finally{f.cleanup();}
});

test('visibility withdrawn after a terminal read settles from actual stopped evidence without an extra stop',async()=>{
 const f=fixture();let current=true,stops=0,settlements=0;
 const call:CoreCall=async target=>{
  if(target==='agent.run')return {runId:'r',contextId:'c',status:'running',active:true};
  if(target==='agent.stop'){stops++;return {runId:'r',contextId:'c',status:'finished',active:false,stopConfirmed:true};}
  if(target==='agent.read'){current=false;return {run:{runId:'r',contextId:'c',status:'finished',active:false},ended:true,nextCursor:null,items:[]};}
  throw Error('Unexpected call');
 };
 try{
  f.journal.prepare(input,now);const ex=new CoreExecutor(f.journal,call,{current:()=>current,settle:async()=>{settlements++;}});
  await ex.reconcile(now);expect(stops).toBe(0);expect(settlements).toBe(1);expect(f.journal.outstanding()).toBeUndefined();
 }finally{f.cleanup();}
});

for(const purpose of ['organize','opportunity','pursuit'] as const)test(`${purpose} has no Mind wall-clock deadline and retains occupancy until a confirmed terminal observation`,async()=>{
 const f=fixture();let active=true,stops=0,settlements=0;try{
  const call:CoreCall=async target=>{
   if(target==='agent.run')return {runId:'r',contextId:'c',status:'running',active:true};
   if(target==='agent.stop'){stops++;return {runId:'r',contextId:'c',status:active?'stopping':'cancelled',active,stopConfirmed:!active};}
   return {run:{runId:'r',contextId:'c',status:active?'running':'cancelled',active},items:[],ended:!active,nextCursor:null};
  };
  f.journal.prepare({...input,purpose},now);const ex=new CoreExecutor(f.journal,call,{current:()=>true,settle:async()=>{settlements++;}});
  await ex.reconcile(now);await ex.reconcile('2026-11-13T14:03:01.000Z');
  expect(stops).toBe(0);expect(f.journal.outstanding()).toBeDefined();expect(settlements).toBe(0);
  await ex.reconcile('2026-11-13T14:10:01.000Z');expect(stops).toBe(0);
  expect(f.journal.outstanding()?.stopConfirmed).toBe(false);expect(()=>f.journal.prepare({...input,purpose},now)).toThrow('Previous execution');
  active=false;await ex.reconcile('2026-11-13T14:10:02.000Z');expect(settlements).toBe(1);expect(f.journal.outstanding()).toBeUndefined();
 }finally{f.cleanup();}
});

test('paged observations preserve result ownership and settle a late exact effect once across restart', async () => {
  await fc.assert(fc.asyncProperty(
    fc.uniqueArray(fc.integer({ min: 1, max: 9999 }), { minLength: 6, maxLength: 10 }),
    fc.integer({ min: 0, max: 20 }),
    async (ids, unresolvedIndex) => {
      const f = fixture();
      let journal = f.journal;
      try {
        const principal = { moduleId: 'mind-id', hash: 'current-version' };
        const execution = journal.prepare({ ...input, principal }, now);
        const run = { runId: 'original-run', contextId: 'context' };
        const facts: ToolFact[] = ids.map(id => ({ runId: run.runId, callId: `call-${id}`, target: input.tools[0]!,
          ...principal, status: 'succeeded', outputState: 'complete', output: { receipt: id } }));
        const index = unresolvedIndex % facts.length;
        const unknown = { ...facts[index]!, status: 'unknown', outputState: 'omitted', output: undefined };
        const observed = facts.map((fact, indexOfFact) => indexOfFact === index ? unknown : fact);
        const item = (value: ToolFact) => ({ kind: 'tool-result', payload: { type: 'tool-result', value } });
        const runCalls: unknown[] = [], readCalls: unknown[] = [], settled: Execution[] = [];
        const read = (cursor?: string) => ({ runId: run.runId, ...(cursor ? { cursor } : {}), limit: 100, waitMs: 0 });
        let effectKnown = false;
        const call: CoreCall = async (target, args, options) => {
          if (target === 'agent.run') {
            runCalls.push({ args, options });
            return { ...run, active: true, status: 'running' };
          }
          if (target !== 'agent.read') throw Error(`Unexpected Agent target ${JSON.stringify(target)}`);
          readCalls.push(args);
          if (effectKnown) return { run: { ...run, active: false, status: 'finished' }, ended: true, nextCursor: null,
            items: [item(facts[index]!), item({ ...facts[index]!, hash: 'old-version', output: 'forged version' })] };
          const page = Number(args.cursor ?? '0'), fact = observed[page]!;
          const nextCursor = page + 1 < observed.length ? String(page + 1) : null;
          return { run: { ...run, active: nextCursor !== null, status: nextCursor ? 'running' : 'finished' },
            ended: nextCursor === null, nextCursor, items: [item(fact), item(fact),
              item({ ...fact, runId: 'unrelated-run', output: 'forged Run' }),
              item({ ...fact, target: { moduleId: principal.moduleId, tool: 'unselected' }, output: 'unselected tool' })] };
        };
        const executor = () => new CoreExecutor(journal, call, { current: () => true,
          settle: async entry => { settled.push(structuredClone(entry)); } });
        const reopen = () => { journal.close(); journal = new CoreExecutionJournal(f.dir); };

        await executor().reconcile(now);
        expect(journal.outstanding()?.cursor).toBe('5');
        expect(settled).toEqual([]);
        reopen();
        await executor().reconcile(now);
        expect(journal.outstanding()).toMatchObject({ ...run, cursor: null, ended: true, status: 'unknown', stopConfirmed: true });
        expect(journal.get(execution.id).facts).toEqual(observed);
        expect(() => journal.prepare(input, now)).toThrow('Previous execution');
        expect(settled).toEqual([]);
        expect(readCalls).toEqual(ids.map((_, page) => read(page ? String(page) : undefined)));
        effectKnown = true;
        reopen();
        await executor().reconcile(now);
        expect(settled).toHaveLength(1);
        expect(settled[0]).toMatchObject({ ...run, key: execution.key, stopKey: execution.stopKey, facts });
        expect(readCalls).toEqual([...ids.map((_, page) => read(page ? String(page) : undefined)), read()]);
        expect(runCalls).toEqual([{ args: execution.args, options: { key: execution.key } }]);
        reopen();
        await executor().reconcile(now);
        expect(journal.outstanding()).toBeUndefined();
        expect(journal.get(execution.id)).toMatchObject({ ...run, key: execution.key, status: 'finished', settled: true,
          args: {}, facts: facts.map(({ output: _output, ...fact }) => fact) });
        expect(journal.get(execution.id).facts.every(fact => fact.output === undefined && fact.receipt === undefined)).toBe(true);
        expect(settled).toHaveLength(1);
        expect(runCalls).toHaveLength(1);
        expect(readCalls).toHaveLength(ids.length + 1);
      } finally {
        journal.close();
        rmSync(f.dir, { recursive: true, force: true });
      }
    },
  ), { seed: 1503, numRuns: 20 });
});

test('prepared verification persists behind a dispatched unknown run across restart',()=>{
 const f=fixture();let verification=new CoreExecutionJournal(f.dir,undefined,'verification');
 try{
  const first=verification.prepare(input,now);
  verification.save({...first,status:'unknown'});
  const queued=verification.prepare({...input,subject:'second'},now);
  verification.close();verification=new CoreExecutionJournal(f.dir,undefined,'verification');
  expect(verification.outstanding()?.id).toBe(first.id);
  verification.save({...first,status:'finished',settled:true});
  expect(verification.outstanding()?.id).toBe(queued.id);
 }finally{verification.close();f.cleanup();}
});

test('[MIND-048] auto-selection waits without dispatch, prefers Pi as it recovers and preserves a lost command', async () => {
 const f=fixture();
 try {
  const provider=(id:string, available:boolean, remote=false)=>({id,available,capabilities:{conversation:true,remote}});
  let providers: ReturnType<typeof provider>[]=[];
  let scans=0, lost=false;
  const runs: {key:string|undefined;provider:unknown}[]=[];
  const call:CoreCall=async(target,args,options)=>{
   if(target==='agent.providers'){
    scans++;
    return args.cursor?{items:providers.slice(1),nextCursor:null}:{items:providers.slice(0,1),nextCursor:providers.length>1?'next':null};
   }
   if(target==='agent.run'){
    runs.push({key:options?.key,provider:args.providerId});
    if(lost){lost=false;throw Error('Lost original reply');}
    return {runId:'r',contextId:'c',status:'running',active:true};
   }
   if(target==='agent.read')return {run:{runId:'r',contextId:'c',status:'finished',active:false},ended:true,items:[],nextCursor:null};
   throw Error('Unexpected '+target);
  };
  const selectProvider=automaticProviderSelection(call);
  const executor=new CoreExecutor(f.journal,call,{selectProvider,current:()=>true,settle:async()=>{}});
  const at=(minutes:number)=>new Date(Date.parse(now)+minutes*60_000).toISOString();
  const first=f.journal.prepare(input,now);
  await executor.reconcile(at(0));await executor.reconcile(at(0.5));
  expect(scans).toBe(1);expect(runs).toEqual([]);
  providers=[provider('default',true,true),provider('pi',false),provider('remote',true,true)];lost=true;
  await executor.reconcile(at(1));
  providers[1]=provider('pi',true);
  await executor.reconcile(at(2));
  expect(runs).toEqual([{key:first.key,provider:'default'},{key:first.key,provider:'default'}]);
  expect(scans).toBe(3);
  const second=f.journal.prepare(input,at(2));await executor.reconcile(at(2));
  expect(runs.at(-1)).toEqual({key:second.key,provider:'pi'});
  const explicit=f.journal.prepare({...input,selection:{providerId:'explicit'}},at(3));await executor.reconcile(at(3));
  expect(runs.at(-1)).toEqual({key:explicit.key,provider:'explicit'});
  expect(scans).toBe(5);
 }finally{f.cleanup();}
});

test.each(['unadmitted','current'] as const)('[MIND-048] an older bare Run command is checked before automatic selection (%s)', async state => {
 const f=fixture();
 try {
  const execution=f.journal.prepare(input,now);
  f.journal.save({...execution,status:'unknown'});
  const calls:string[]=[];
  const call:CoreCall=async(target,args,options)=>{
   calls.push(String(target));
   const run={runId:'r',contextId:'c',status:'finished',active:false};
   if(target==='agent.recover'){
    expect(args.requestKey).toBe(execution.key);
    return state==='current'?{state,runId:run.runId,contextId:run.contextId}:{state};
   }
   if(target==='agent.run'){
    expect(options?.key).toBe(execution.key);expect(args.providerId).toBe('pi');return run;
   }
   if(target==='agent.read')return {run,ended:true,items:[],nextCursor:null};
   throw Error('Unexpected '+target);
  };
  await new CoreExecutor(f.journal,call,{selectProvider:async()=>{calls.push('select');return 'pi';},current:()=>true,settle:async()=>{}}).reconcile(now);
  expect(calls).toEqual(state==='current'?['agent.recover','agent.read']:['agent.recover','select','agent.run','agent.read']);
  expect(f.journal.outstanding()).toBeUndefined();
 }finally{f.cleanup();}
});
