import {expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CoreMindStore} from './core-store';
import {CoreMindService} from './core-service';
import {syncFollowUps} from './core-follow-up';
import {CoreActions, type DocumentArtifact} from './core-actions';
import {artifactToolResult} from './core-artifact';
import {CoreApplication} from './core-application';
import {CoreRuntime,RUNTIME_ACCESS,type RuntimeHooks} from './core-runtime';
import {readCapabilities,selectMindTools} from './core-capabilities';
import {mindPromptDelivery,type DeliveryOutcome} from './core-prompt';
import {publicSystemTools} from '../Chrona/packages/kernel/src/system/tool-contract-declarations';
import {CoreObservationCoordinator} from './core-observation';
import {ingestApplicationOperation} from './core-sources';
import type {CoreAccess} from './core-types';
import type {CoreCall,CoreExecutionJournal,Execution,ToolFact} from './core-execution';
import {assertExplicitRetryIssuesFreshAttempt,assertTerminalRecordsReleaseQuota} from '../Chrona/packages/kernel/src/__testing__/state-machine-invariants';

const identity={moduleId:'mind-retry',hash:'v1'};
const owner:CoreAccess={subject:'authenticated-owner',role:'owner',scopes:[{}]};
type Run={runId:string;contextId:string;status:string;active:boolean;ended:boolean;items:unknown[];args:Record<string,unknown>};
class Fixture {
 readonly directory=mkdtempSync(join(tmpdir(),'mind-bounded-retry-'));
 readonly gateway=new Database(join(this.directory,'gateway.sqlite'));
 now='2026-11-13T10:00:00.000Z';hash='tools-v1';reverse=false;loseReply=false;directoryCalls=0;readCalls=0;keys:string[]=[];
 failDescription=false;obsoleteContext=false;holdDirectory?:Promise<void>;directoryPages=1;
 selected='';store!:CoreMindStore;service!:CoreMindService;actions!:CoreActions;runtime!:CoreRuntime;
 directorySnapshot?:Awaited<ReturnType<typeof readCapabilities>>;
 private application?:CoreApplication;
 lookup={execution:{active:true},unrelatedRevision:1};lookupUnavailable=false;
 tokenHash?:string;tokenReads=0;tokenCompletedAt='2026-11-13T09:59:00.000Z';
 lookupPublished=false; writes:string[]=[]; writeOutcome:'pending'|'succeeded'='pending'; wrongWriteReceipt=false;
 applicationAdapter(){return this.application??=new CoreApplication(this.directory,this.service,this.call,identity.moduleId);}
 constructor(private readonly hooks:RuntimeHooks={}){this.gateway.exec('CREATE TABLE runs(key TEXT PRIMARY KEY,json TEXT NOT NULL)');this.open();}
 open(){this.store=new CoreMindStore(this.directory);this.service=new CoreMindService(this.store,{now:()=>this.now});this.actions=new CoreActions(this.directory,this.service,()=>this.applicationAdapter());this.runtime=new CoreRuntime(this.store,this.service,this.call,()=>identity,this.actions,()=>this.now,this.hooks);}
 restart(){this.runtime.close();this.actions.close();this.application?.close();this.application=undefined;this.store.close();this.open();}
 close(){this.runtime.close();this.actions.close();this.application?.close();this.store.close();this.gateway.close();rmSync(this.directory,{recursive:true,force:true});}
 advance(ms:number){this.now=new Date(Date.parse(this.now)+ms).toISOString();}
 runs(){return (this.gateway.query('SELECT json FROM runs ORDER BY rowid').all() as {json:string}[]).map(r=>JSON.parse(r.json) as Run);}
 save(r:Run){this.gateway.query("UPDATE runs SET json=? WHERE json_extract(json,'$.runId')=?").run(JSON.stringify(r),r.runId);}
 finish(status='finished'){const r=this.runs().at(-1)!;r.status=status;r.active=false;r.ended=true;this.save(r);}
 get pursuit(){return this.store.read().pursuits.find(p=>p.id===this.selected)!;}
 goal(key='goal'){const p=this.service.pursue({actionKey:key,expectedRevision:0,expectedVisibilityRevision:this.store.read().visibilityRevision,semanticKey:key,goal:'Prepare a useful result',completionCriteria:['A usable result'],scope:{},reason:'explicit-goal',evidenceRefs:[]},owner).value!;this.selected=p.id;return p;}
 control(operation:'pause'|'resume',key:string=operation){return this.service.control({actionKey:key,expectedRevision:this.pursuit.revision,expectedVisibilityRevision:this.store.read().visibilityRevision,kind:'pursuit',id:this.pursuit.id,operation},owner);}
 readonly call:CoreCall=async(target,args,options)=>{
  if(this.obsoleteContext&&(target==='agent.stop'||target==='agent.read'))throw Error('Obsolete context unavailable');
  if(target==='modules.list'&&this.directorySnapshot)return {items:this.directorySnapshot.modules,nextCursor:null};
  if(target==='modules.tools'&&this.directorySnapshot)return {items:this.directorySnapshot.tools,nextCursor:null};
  if(target==='modules.list'){this.directoryCalls++;await this.holdDirectory;const items=[{id:identity.moduleId,name:'mind',hash:identity.hash},{id:'installed-app',name:'author',hash:this.hash},{id:'request-history',name:'request-history',activeHash:'v1'}];
   if(this.tokenHash)items.push({id:'token-app',name:'token-usage',activeHash:this.tokenHash,...{status:'active'}});
   return {items:this.reverse?items.reverse():items,nextCursor:this.directoryPages>1&&!args.cursor?'page-2':null};}
  if(target==='modules.tools'&&args.target&&this.tokenHash)return {source:{hash:this.tokenHash},admission:{readOnly:true}};
  if(typeof target==='object'&&target.moduleId==='token-app'&&target.tool==='verification-status'){
   expect(args).toEqual({});expect(options?.expectedTarget).toEqual({moduleId:'token-app',hash:this.tokenHash});this.tokenReads++;
   return {collection:{runs:{completedAt:this.tokenCompletedAt},applications:{completedAt:this.tokenCompletedAt},timerFailed:false}};
  }
  if(target==='modules.tools'){this.directoryCalls++;if(this.failDescription)throw Error('Directory unavailable');return {items:[{target:{moduleId:'installed-app',tool:'read'},description:'Read current prepared material'},...(this.lookupPublished?[{target:{moduleId:'request-history',tool:'lookup'},description:'Read original request'}]:[])],nextCursor:null};}
  if(typeof target==='object'&&target.moduleId==='request-history'&&target.tool==='lookup'){
   expect(args).toEqual({requestId:'original'});return this.lookupUnavailable?{...this.lookup,status:'unknown'}:this.lookup;
  }
  if(typeof target==='object'&&target.moduleId==='request-history'&&target.tool==='archive'){
   expect(args).toEqual({requestId:'original'});expect(options?.expectedTarget?.hash).toBe('v1');
   this.writes.push(options!.key!);throw Error('Original write response lost');
  }
  if(typeof target==='object'&&target.moduleId==='request-history'&&target.tool==='archive-status'){
   expect(args.operationKey).toBe(this.writes[0]);expect(options?.expectedTarget?.hash).toBe('v1');
   return {operationKey:this.wrongWriteReceipt?'unrelated':args.operationKey,outcome:this.writeOutcome};
  }
  if(target==='agent.run'){
   this.keys.push(options!.key!);const prior=this.gateway.query('SELECT json FROM runs WHERE key=?').get(options!.key!) as {json:string}|null;
   if(prior){const r=JSON.parse(prior.json) as Run;expect(r.args).toEqual(args);return r;}
   expect(this.runs().filter(r=>r.active).length).toBeLessThan(3);
   const n=this.runs().length+1,r:Run={runId:`run-${n}`,contextId:`context-${n}`,status:'running',active:true,ended:false,items:[],args:structuredClone(args)};
   this.gateway.query('INSERT INTO runs(key,json) VALUES(?,?)').run(options!.key!,JSON.stringify(r));
   if(this.loseReply){this.loseReply=false;throw Error('Lost original command reply');}return r;
  }
  if(target==='agent.read'){this.readCalls++;const r=this.runs().find(r=>r.runId===args.runId)!;return {run:r,items:r.items,ended:r.ended,nextCursor:null,interactions:[]};}
  if(target==='agent.stop'){const r=this.runs().find(r=>r.runId===args.runId)!;return {...r,stopConfirmed:!r.active};}
  throw Error(`Unexpected gateway call ${JSON.stringify(target)}`);
 };
 checkpoint(body:string,key:string,waitFor?:'permission'|'budget'|'external',wakeOnResultOf?:string){
  const run=this.runs().at(-1)!,p=this.pursuit;
  const mutation={pursuitId:p.id,expectedRevision:p.revision,expectedVisibilityRevision:this.store.read().visibilityRevision};
  const access=this.runtime.accessForCaller('adapter:mind',true,run.runId);
  const document=this.actions.create({...mutation,actionKey:`${key}:document`,target:'document',arguments:{},document:{title:'Development checkpoint',body}},access);
  const candidate=this.service.progress({...mutation,actionKey:`${key}:progress`,summary:`Saved actual implementation progress: ${key}`,artifactRefs:[document.ref],originalReceiptRef:`${key}:document`,evidenceRefs:p.evidenceRefs,
   desiredStatus:waitFor?'waiting':'active',...(waitFor?{waitFor}:{}),...(wakeOnResultOf?{wakeOnResultOf,waitReason:'Waiting for the original request result'}:{}),nextStep:'Resume /workspace/train-app/src/index.ts and fix the failing arrival-time check'},access);
  const fact:ToolFact={...identity,runId:run.runId,callId:`${key}:progress`,target:{moduleId:identity.moduleId,tool:'progress'},status:'succeeded',outputState:'complete',output:candidate};
  run.items.push({kind:'tool-result',payload:{type:'tool-result',value:fact}});this.save(run);return document;
 }
 seed(journal:CoreExecutionJournal,count:number,purpose:Execution['purpose']='understand'){
  for(let i=0;i<count;i++){const e=journal.prepare({purpose,subject:`settled-${i}`,revision:0,visibilityRevision:0,prompt:'Already settled fixture run',tools:[]},this.now);e.ended=true;e.settled=true;e.status='finished';e.terminalStatus='finished';journal.save(e);}
 }
}

test('an observed file delivery problem stays visible until the owner starts it', async()=>{
 const f=new Fixture();try{
  f.service.ingest({sourceIdentity:'chat',epoch:'one',expectedCheckpointRevision:0,nextCursor:'2',scopeRevision:1,
   capturedAt:f.now,coverage:{complete:true},events:[{id:'qq-message',eventId:'qq-message',cursor:'1',
    object:{kind:'message',id:'qq-message',revision:1},kind:'message',actor:'user',scope:{sessionId:'qq-chat'},
    origin:{rootId:'qq-chat'},occurredAt:f.now,receivedAt:f.now,scopeRevision:1,
    content:{text:'你能给我发送过来吗',truncated:false}},
   {id:'qq-execution',eventId:'qq-execution',cursor:'2',object:{kind:'execution',id:'qq-chat',revision:1},kind:'operation',actor:'application',
    scope:{sessionId:'qq-chat'},origin:{rootId:'qq-chat'},occurredAt:f.now,receivedAt:f.now,scopeRevision:1,
    content:{text:JSON.stringify({foregroundActive:false,pendingCommand:false,terminalConfirmed:true}),truncated:false}}]},RUNTIME_ACCESS);
  await f.runtime.tick(true);
  const reading=f.runtime.journal.outstanding()!;
  expect(reading.purpose).toBe('understand');
  const access=f.runtime.accessForCaller('mind-finding',true,reading.runId!);
  const fields={actionKey:'record-delivery-gap',expectedVisibilityRevision:f.store.read().visibilityRevision,
   semanticKey:'qq-file-delivery',goal:'配置文件还未发送到原 QQ 会话',completionCriteria:['用户在原会话收到文件'],
   scope:{sessionId:'qq-chat'},evidenceRefs:reading.evidenceRefs!};
  expect(()=>f.service.recordFinding(fields,access,[])).toThrow('current understanding execution');
  const existing = f.service.pursue({ ...fields, actionKey: 'owner-started-file-check', semanticKey: 'owner-file-check',
   goal: '核对文件已发送', expectedRevision: 0, reason: 'explicit-goal', evidenceRefs: [] }, owner).value!;
  expect(f.service.recordFinding({ ...fields, actionKey: 'discover-started-file-check', goal: existing.goal, askInOrigin: true },
   access, reading.evidenceRefs!).value?.id).toBe(existing.id);
  f.selected = existing.id;
  f.control('pause');
  const found=f.service.recordFinding(fields,access,reading.evidenceRefs!).value!;
  expect(found).toMatchObject({status:'candidate',paused:true,waitReason:'发现问题，等待你决定是否跟进'});
  expect(f.service.recordFinding({...fields,actionKey:'duplicate-delivery-gap',semanticKey:'alternate-delivery-gap'},access,reading.evidenceRefs!).value?.id).toBe(found.id);
  f.finish();await f.runtime.tick();f.restart();await f.runtime.tick();
  expect(f.runs()).toHaveLength(1);
  f.selected=found.id;f.control('resume');await f.runtime.tick();
  expect(f.runs()).toHaveLength(2);
 }finally{f.close();}
});

test.each(['start', 'pause', 'cancel', 'deadline-reply', 'late-reply', 'sharing-revoked', 'sharing-reopened', 'new-questions-disabled', 'coverage-gap', 'rejected', 'unrelated-withdrawal', 'manual-pause'] as const)('follow-up waits for an original receipt and handles %s at the deadline', async scenario => {
 const decision = scenario === 'cancel' || scenario === 'pause' ? scenario : 'start';
 const f = new Fixture();
 try {
  const scope = { sessionId: 'source-chat' };
  f.service.ingest({ sourceIdentity: 'chat', epoch: 'one', expectedCheckpointRevision: 0, nextCursor: '1', scopeRevision: 1,
   capturedAt: f.now, coverage: { complete: true }, events: [{ id: 'source', eventId: 'source', cursor: '1', sourceKind: 'chat',
    object: { kind: 'message', id: 'source', revision: 1 }, kind: 'message', actor: 'user', scope: {}, origin: { rootId: scope.sessionId },
    occurredAt: f.now, receivedAt: f.now, scopeRevision: 1, content: { text: '还没收到文件', truncated: false } }] }, RUNTIME_ACCESS);
  const state = f.store.read();
  expect(state.settings).toMatchObject({ followUpEnabled: false, followUpHours: 24, followUpTimeout: 'pause' });
  f.service.settings({ actionKey: 'enable-follow-up', expectedRevision: state.settings.revision, expectedVisibilityRevision: state.visibilityRevision,
   patch: { followUpEnabled: true, followUpHours: 1, followUpTimeout: decision } }, owner);
  const evidenceRefs = f.store.read().evidence.map(item => item.id);
  const current = f.store.read();
  const pursuit = f.service.recordFinding({ askInOrigin: true, actionKey: 'follow-up-finding', expectedVisibilityRevision: current.visibilityRevision,
   semanticKey: 'file-delivery', goal: '核对文件交付', completionCriteria: ['收到文件'], scope, evidenceRefs },
   { ...RUNTIME_ACCESS, execution: { actor: 'understand', runRef: 'reading' } }, evidenceRefs).value!;
  f.selected = pursuit.id;
  let attempts = 0, phase = 'missing', sharing = true, admission = 'original-admission', pauseDuringRead = false;
  let proof = { receipt: null as string | null, acceptedAt: null as string | null, reply: null as { value: string; receivedAt: string } | null, coveredThrough: null as string | null, coverageGap: false };
  const call: CoreCall = async (target, args) => {
   if (typeof target === 'object' && target.tool === 'channel-origin') {
    if (pauseDuringRead) { pauseDuringRead = false; f.control('pause'); }
    return sharing ? { moduleId: 'another-channel', name: 'other', admission } : null;
   }
   if (typeof target === 'object' && target.tool === 'follow-up-status') return { status: phase, ...proof };
   if (typeof target === 'object' && target.tool === 'send') {
    expect(args).toMatchObject({ session: scope.sessionId, followUpSource: 'another-channel' });
    attempts++; phase = 'uncertain'; throw Error('send response lost');
   }
   throw Error('Unexpected target');
  };
  const tick = () => syncFollowUps(f.store, f.service, call, { chat: 'chat', notify: 'notify' }, new Date(f.now));
  await tick(); await tick();
  f.advance(120 * 60_000); await tick();
  expect(f.pursuit).toMatchObject({ status: 'candidate', paused: true, followUp: { phase: 'sending' } });
  expect(attempts).toBe(1);
  proof = { ...proof, receipt: 'original-receipt', acceptedAt: f.now };
  await tick();
  expect(f.pursuit).toMatchObject({ status: 'waiting', waitFor: 'user', followUp: { phase: 'waiting' } });
  f.restart();
  if (scenario === 'start') {
   const other = f.goal('independent-work');
   await f.runtime.tick();
   const run = f.runtime.journal.outstanding()!;
   expect(run.subject).toBe(other.id);
   f.finish(); await f.runtime.tick();
   expect(f.runtime.journal.get(run.id).settled).toBe(true);
   f.selected = pursuit.id;
  }
  f.advance(60 * 60_000);
  await tick();
  expect(f.pursuit.followUp?.phase).toBe('waiting');
  proof.coveredThrough = scenario === 'coverage-gap' ? null : f.now;
  proof.coverageGap = scenario === 'coverage-gap';
  if (scenario === 'deadline-reply') proof.reply = { value: 'pause', receivedAt: f.now };
  if (scenario === 'late-reply') proof.reply = { value: 'cancel', receivedAt: new Date(Date.parse(f.now) + 1).toISOString() };
  if (scenario === 'sharing-revoked') sharing = false;
  if (scenario === 'sharing-reopened') admission = 'renewed-admission';
  if (scenario === 'new-questions-disabled') {
   const state = f.store.read();
   f.service.settings({ actionKey: 'disable-new-follow-ups', expectedRevision: state.settings.revision,
    expectedVisibilityRevision: state.visibilityRevision, patch: { followUpEnabled: false } }, owner);
   expect(f.service.followUpRoute(f.pursuit.followUp!.key!, scope.sessionId, true)).toBeDefined();
   proof.reply = { value: 'start', receivedAt: f.now };
  }
  if (scenario === 'manual-pause') pauseDuringRead = true;
  if (scenario === 'rejected') {
   f.service.feedback({ actionKey: 'reject', expectedVisibilityRevision: current.visibilityRevision, expectedRevision: f.pursuit.revision,
    targetKind: 'pursuit', targetId: pursuit.id, value: 'reject', scope }, owner);
  }
  if (scenario === 'unrelated-withdrawal') {
   f.service.forget({ actionKey: 'forget-other', expectedVisibilityRevision: current.visibilityRevision,
    target: { kind: 'session', sessionId: 'unrelated-session' } }, owner);
   expect(f.store.read().visibilityRevision).toBeGreaterThan(current.visibilityRevision);
  }
  await Promise.all([tick(), tick()]);
  expect(f.pursuit.followUp?.phase).toBe('closed');
  const started = scenario === 'start' || scenario === 'late-reply' || scenario === 'unrelated-withdrawal' || scenario === 'new-questions-disabled';
  expect(f.pursuit.paused).toBe(!started);
  if (scenario === 'cancel') {
   const source = { epoch: 'one', scopeRevision: 1 };
   expect(f.service.conversationUpdates('chat', scope.sessionId, owner, source).items).toContainEqual(expect.objectContaining({
    id: pursuit.id, status: 'ended', waitReason: '跟进已取消（原会话未回复）',
   }));
   expect(f.service.conversationUpdates('chat', 'other-chat', owner, source).items).toEqual([]);
   expect(f.service.conversationUpdates('chat', scope.sessionId, owner, { ...source, scopeRevision: 2 }).items).toEqual([]);
   expect(f.service.context({ scope }, owner).pursuits.some(item => item.id === pursuit.id)).toBe(false);
  }
  expect(f.pursuit.status).toBe(started ? 'active' : scenario === 'cancel' ? 'ended' : (scenario === 'sharing-revoked' || scenario === 'sharing-reopened' || scenario === 'coverage-gap') ? 'candidate' : 'waiting');
  expect(f.pursuit.waitReason).toBe({ start: 'ready to continue', cancel: '跟进已取消（原会话未回复）', pause: '跟进已暂停（原会话未回复）', 'deadline-reply': '跟进已暂停', 'late-reply': 'ready to continue', 'sharing-revoked': '原会话已不可用，可在 Mind 决定是否跟进', 'sharing-reopened': '原会话已不可用，可在 Mind 决定是否跟进', 'new-questions-disabled': 'ready to continue', 'coverage-gap': '原会话接收记录有缺口，请在 Mind 决定是否跟进', rejected: 'suppressed by explicit user feedback', 'unrelated-withdrawal': 'ready to continue', 'manual-pause': 'paused by user' }[scenario]);
 } finally { f.close(); }
});

test('a failed evidence understanding settles without querying pursuit approvals; new evidence progresses', async () => {
 const calls: string[] = [];
 const f = new Fixture({ readApprovals: id => { calls.push(id); throw Error('pursuit not found'); } });
 try {
  const ingest = (cursor: number, text: string) => {
   const id = `message-${cursor}`;
   f.service.ingest({ sourceIdentity: 'owner', epoch: 'one', expectedCheckpointRevision: cursor - 1, nextCursor: String(cursor),
    scopeRevision: 1, capturedAt: f.now, coverage: { complete: true }, events: [{ id, eventId: id, cursor: String(cursor),
     object: { kind: 'message', id, revision: 1 }, kind: 'message', actor: 'user', scope: {}, origin: { rootId: 'qq-thread' },
     occurredAt: f.now, receivedAt: f.now, scopeRevision: 1, content: { text, truncated: false } }] }, RUNTIME_ACCESS);
  };
  ingest(1, 'Earlier request');
  await f.runtime.tick(true);
  const prior = f.runtime.journal.outstanding()!;
  expect(prior.purpose).toBe('understand');
  expect(prior.subject).toStartWith('evidence:');
  f.finish('failed');
  f.advance(60_000);
  ingest(2, '你能给我发送过来吗');
  await f.runtime.tick(true);
  expect(f.runtime.journal.get(prior.id).settled).toBe(true);
  expect(calls).toEqual([]);
  expect(f.runs()).toHaveLength(2);
  expect(f.runs()[1]?.args.prompt).toContain('你能给我发送过来吗');
 } finally { f.close(); }
});

test('large understanding batches keep omitted evidence for a later Run and respect learning pause', async()=>{
 const f=new Fixture();try{
  const events=Array.from({length:25},(_,i)=>({id:`request-${i}`,eventId:`request-${i}`,cursor:String(i+1),object:{kind:'message' as const,id:`request-${i}`,revision:1},kind:'message' as const,actor:'user' as const,scope:{},origin:{rootId:`request-${i}`},occurredAt:f.now,receivedAt:f.now,scopeRevision:1,content:{text:`Request ${i} `+'x'.repeat(9000),truncated:false}}));
  for(let i=0;i<events.length;i+=5)f.service.ingest({sourceIdentity:'owner',epoch:'one',expectedCheckpointRevision:i/5,
   nextCursor:String(i+5),scopeRevision:1,capturedAt:f.now,coverage:{complete:true},events:events.slice(i,i+5)},RUNTIME_ACCESS);
  const learning=(learningEnabled:boolean)=>f.service.settings({actionKey:`learning-${learningEnabled}`,expectedRevision:f.store.read().settings.revision,expectedVisibilityRevision:f.store.read().visibilityRevision,patch:{learningEnabled}},owner);
  learning(false);await f.runtime.tick(true);expect(f.runs()).toHaveLength(0);
  learning(true);await f.runtime.tick(true);
  const first=f.runtime.journal.outstanding()!;
  expect(first.purpose).toBe('understand');expect(first.evidenceRefs!.length).toBeLessThan(25);
  expect(String(first.args.prompt).length).toBeLessThanOrEqual(200000);
  f.finish();await f.runtime.tick(true);
  const second=f.runtime.journal.outstanding()!;
  expect(second.purpose).toBe('understand');expect(second.evidenceRefs!.every(id=>!first.evidenceRefs!.includes(id))).toBe(true);
  expect(first.evidenceRefs!.length+second.evidenceRefs!.length).toBe(25);
 }finally{f.close();}
});

test('investigation can hand evidence to a development run without a synthetic artifact',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();const run=f.runs().at(-1)!,p=f.pursuit;
  const input=f.runtime.workerMutation({pursuitId:p.id,actionKey:'build-next',nextStage:'development',summary:'The timetable needs an application change',desiredStatus:'active',nextStep:'Implement timetable lookup',artifactRefs:[],evidenceRefs:p.evidenceRefs},run.runId);
  const receipt=f.service.progress(input as never,f.runtime.accessForCaller('adapter:mind',true,run.runId));
  run.items.push({kind:'tool-result',payload:{type:'tool-result',value:{...identity,runId:run.runId,callId:'advance',target:{moduleId:identity.moduleId,tool:'progress'},status:'succeeded',outputState:'complete',output:receipt}}});f.save(run);
  f.finish('finished');await f.runtime.tick();await f.runtime.tick();
  expect(f.runs().at(-1)!.args.tools).not.toContain('modules.admit');
 }finally{f.close();}
});

test('a durable wait wakes only for the original application operation result',async()=>{
 const f=new Fixture();try{
  const app={moduleId:'reporter',module:'reporter',hash:'v1'};
  const report=(eventId:string,parentEventId?:string)=>ingestApplicationOperation(f.store,f.service,app,{eventId,operation:'Analyze request',outcome:parentEventId?'succeeded':'unknown',...(parentEventId?{parentEventId}:{})},f.now);
  report('original');report('another');
  const anchor=f.store.read().evidence.find(e=>e.eventId==='original')!;
  const pursuit=f.service.pursue({actionKey:'report-goal',expectedRevision:0,expectedVisibilityRevision:f.store.read().visibilityRevision,semanticKey:'original',goal:'Check the original request result',completionCriteria:['Original request result is established'],scope:{},reason:'explicit-goal',evidenceRefs:[anchor.id]},owner).value!;
  f.selected=pursuit.id;
  await f.runtime.tick();
  expect(()=>f.checkpoint('waiting','bad-anchor','external','unlinked-operation')).toThrow('original evidence reference');
  f.checkpoint('waiting','original-wait','external',anchor.id);f.finish();
  f.advance(1000);report('other-result','another');
  await f.runtime.tick();
  expect(f.pursuit).toMatchObject({waitFor:'external',wakeOnResultOf:anchor.id});
  f.restart();await f.runtime.tick();
  expect(f.runtime.journal.outstanding()?.subject).not.toBe(pursuit.id);
  if(f.runtime.journal.outstanding())f.finish();
  f.advance(1000);
  expect(()=>ingestApplicationOperation(f.store,f.service,{moduleId:'different-app',module:'different-app',hash:'v1'},{eventId:'foreign-result',parentEventId:'original',operation:'Analyze request',outcome:'succeeded'},f.now)).toThrow('Original operation');
  report('original-result','original');report('original-result','original');
  await f.runtime.tick();
  expect(f.runtime.journal.outstanding()?.subject).toBe(pursuit.id);
  const prompt=String(f.runs().at(-1)!.args.prompt),data=JSON.parse(prompt.split('\nData:\n').at(-1)!);
  expect(prompt).not.toContain('other-result');
  expect(data.wakeReason).toBe('The linked original operation produced a result');
  expect(data.originalEvidence).toContainEqual(expect.objectContaining({evidenceId:anchor.id,eventId:'original'}));
  expect(data.resultEvidence).toContainEqual(expect.objectContaining({eventId:'original-result',origin:expect.objectContaining({parentId:'original'})}));
  expect(()=>f.runtime.assertProgressStatus(f.runs().at(-1)!.runId,'active',undefined)).not.toThrow();
  f.finish();await f.runtime.tick();
  expect(f.runtime.journal.outstanding()?.subject).not.toBe(pursuit.id);
 }finally{f.close();}
});

test('a timed check of reviewed application evidence wakes only on a decision-relevant change, across restart',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();
  const run=f.runs()[0]!,p=f.pursuit;
  const access=f.runtime.accessForCaller('adapter:mind',true,run.runId);
  const adapter=await f.applicationAdapter().grant({moduleId:'request-history',activeHash:'v1',tool:'lookup',effect:'read',params:{requestId:'original'},description:'Read persisted request execution state'},owner);
  const mutation={pursuitId:p.id,expectedRevision:p.revision,expectedVisibilityRevision:0};
  const artifact=await f.actions.applicationRead({...mutation,actionKey:'initial-read',adapterId:adapter.id,params:adapter.params},access) as DocumentArtifact;
  const nextCheckAt='2026-11-13T10:01:00.000Z';
  const c=f.service.progress({...mutation,actionKey:'wait-for-execution',summary:'The original execution is active',uncertainty:'When does it stop?',
   desiredStatus:'waiting',waitFor:'external',waitReason:'The request is still executing',watchFields:['execution.active'],nextCheckAt,
   originalReceiptRef:artifact.ref,evidenceRefs:p.evidenceRefs},access);
  expect(c.value?.artifactRefs).toEqual([artifact.ref]);
  run.items.push({kind:'tool-result',payload:{type:'tool-result',value:{...identity,runId:run.runId,callId:'wait',target:{moduleId:identity.moduleId,tool:'progress'},status:'succeeded',outputState:'complete',output:c}}});
  f.save(run);f.finish();await f.runtime.tick();
  f.restart();f.advance(60000);f.lookup.unrelatedRevision++;await f.runtime.tick();
  expect(f.runs()).toHaveLength(1);
  f.advance(60000);f.lookup.execution.active=false;f.lookupUnavailable=true;await f.runtime.tick();
  expect(f.runs()).toHaveLength(1);
  f.advance(60000);f.lookupUnavailable=false;await f.runtime.tick();
  expect(f.runs()).toHaveLength(2);
  expect(JSON.parse(String(f.runs()[1]!.args.prompt).split('\nData:\n').at(-1)!).applicationObservation).toEqual({receiptRef:artifact.ref,fields:['execution.active']});
  f.finish();await f.runtime.tick();f.restart();await f.runtime.tick();expect(f.runs()).toHaveLength(2);
 }finally{f.close();}
});

test.each(['collection','version','owner'] as const)('a Token verification wait reacts only to the expected %s condition',async(change)=>{
 const f=new Fixture();try{
  f.tokenHash='token-v1';f.goal();await f.runtime.tick();
  const run=f.runs()[0]!,p=f.pursuit;
  const access=f.runtime.accessForCaller('adapter:mind',true,run.runId);
  const mutation={pursuitId:p.id,expectedRevision:p.revision,expectedVisibilityRevision:0};
  const adapter=(await f.applicationAdapter().list(owner)).find(row=>row.tool==='verification-status')!;
  const artifact=await f.actions.applicationRead({...mutation,actionKey:'token-read',adapterId:adapter.id,params:{}},access) as DocumentArtifact;
  const c=f.service.progress({...mutation,actionKey:'wait-for-token-collection',summary:'New collection evidence is needed',desiredStatus:'waiting',
   ...(change==='owner'?{waitFor:'user' as const}:{}),artifactRefs:[artifact.ref],originalReceiptRef:artifact.ref,evidenceRefs:p.evidenceRefs},access);
  run.items.push({kind:'tool-result',payload:{type:'tool-result',value:{...identity,runId:run.runId,callId:'wait',target:{moduleId:identity.moduleId,tool:'progress'},status:'succeeded',outputState:'complete',output:c}}});
  f.save(run);f.finish();await f.runtime.tick();
  f.restart();f.advance(60000);await f.runtime.tick();
  expect(f.runs()).toHaveLength(1);
  const checks=f.tokenReads;
  expect(checks).toBeGreaterThanOrEqual(change==='owner'?1:2);
  f.advance(60000);
  if(change==='version')f.tokenHash='token-v2';
  else f.tokenCompletedAt=f.now;
  await f.runtime.tick();
  if(change==='owner'){
   expect(f.tokenReads).toBe(1);expect(f.runs()).toHaveLength(1);return;
  }
  expect(f.runs()).toHaveLength(2);
  const data=JSON.parse(String(f.runs()[1]!.args.prompt).split('\nData:\n').at(-1)!);
  expect(data.applicationObservation.receiptRef).toBe(artifact.ref);
  if(change==='version'){
   expect(f.tokenReads).toBe(checks);expect(data.applicationObservation.activeHash).toBe('token-v2');
  }else expect(data.applicationObservation.fields).toContain('collection.runs.completedAt');
  f.finish();await f.runtime.tick();f.restart();await f.runtime.tick();expect(f.runs()).toHaveLength(2);
 }finally{f.close();}
});

test('correcting a linked preference changes the next judgment after the original run settles',async()=>{
 const f=new Fixture();try{
  const preference=f.service.remember({actionKey:'preference',expectedRevision:0,expectedVisibilityRevision:0,kind:'preference',value:'Default to trains',scope:{},explicitness:'explicit',supportingRefs:[]},owner).value!;
  const pursuit=f.service.pursue({actionKey:'preference-goal',expectedRevision:0,expectedVisibilityRevision:0,semanticKey:'trip',goal:'Plan this trip by train as a one-time exception',completionCriteria:['A train itinerary'],scope:{},reason:'explicit-goal',evidenceRefs:[],understandingRefs:[preference.id]},owner).value!;
  await f.runtime.tick();f.finish();await f.runtime.tick();
  expect(f.runs()).toHaveLength(1);
  f.store.update(tx=>tx.put('pursuit',{...tx.get('pursuit',pursuit.id)!,status:'waiting',waitFor:'external',nextCheckAt:'2026-11-13T11:00:00.000Z'}));
  f.service.control({actionKey:'correct-preference',expectedRevision:preference.revision,expectedVisibilityRevision:0,id:preference.id,kind:'understanding',operation:'correct',value:'Default to buses'},owner);
  await f.runtime.tick();
  expect(f.runs()).toHaveLength(2);
  expect(f.runtime.journal.outstanding()?.subject).toBe(pursuit.id);
  const data=JSON.parse(String(f.runs()[1]!.args.prompt).split('\nData:\n').at(-1)!);
  expect(data.context.understandings).toContainEqual(expect.objectContaining({id:preference.id,value:'Default to buses'}));
  expect(data.requestEvidence[0].text).toContain('one-time exception');
 }finally{f.close();}
});

test('confirmed failed work retries twice at persisted 60s and 5m boundaries, then remains exhausted across restart',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();expect(f.runs()).toHaveLength(1);
  f.finish('failed');await f.runtime.tick();expect(f.runtime.view().retry[0]).toMatchObject({attempts:1,nextRetryAt:'2026-11-13T10:01:00.000Z',error:'Worker ended with failed status'});
  f.restart();f.advance(59999);await f.runtime.tick(true);expect(f.runs()).toHaveLength(1);
  f.advance(1);await f.runtime.tick();expect(f.runs()).toHaveLength(2);expect(new Set(f.keys).size).toBe(2);
  f.finish('failed');await f.runtime.tick();expect(f.runtime.view().retry[0].nextRetryAt).toBe('2026-11-13T10:06:00.000Z');
  f.restart();f.advance(299999);await f.runtime.tick();expect(f.runs()).toHaveLength(2);
  f.advance(1);await f.runtime.tick();expect(f.runs()).toHaveLength(3);
  f.finish('failed');await f.runtime.tick();expect(f.runtime.view().retry[0]).toMatchObject({attempts:3,nextRetryAt:null});
  f.restart();f.advance(86400000);await f.runtime.tick(true);expect(f.runs()).toHaveLength(3);
 }finally{f.close();}
});

for(const hold of ['none','pause','forget','unknown-effect'] as const)test(`unrelated source updates leave the worker running unless its own task is held: ${hold}`,async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();const original=f.runs()[0];
  for(const revision of [1,2])f.service.ingest({sourceIdentity:'other-chat',epoch:'one',expectedCheckpointRevision:revision-1,nextCursor:String(revision),scopeRevision:1,capturedAt:f.now,coverage:{complete:true},events:[{id:`execution-${revision}`,eventId:`execution-${revision}`,cursor:String(revision),object:{kind:'execution',id:'other-chat',revision},kind:'operation',actor:'application',scope:{sessionId:'other-chat'},origin:{rootId:'other-chat'},occurredAt:f.now,receivedAt:f.now,scopeRevision:1,content:{text:JSON.stringify({foregroundActive:revision===1,pendingCommand:false,terminalConfirmed:revision===2}),truncated:false}}]},RUNTIME_ACCESS);
  if(hold==='pause')f.control('pause');
  if(hold==='forget')f.service.forget({actionKey:'forget-goal-source',expectedVisibilityRevision:f.store.read().visibilityRevision,target:{kind:'evidence',id:f.pursuit.evidenceRefs[0]}},owner);
  await f.runtime.tick();expect(f.runtime.journal.outstanding()?.stopRequested).toBe(hold==='pause'||hold==='forget');expect(f.runtime.journal.outstanding()?.stopConfirmed).toBe(false);
  f.restart();f.advance(60000);await f.runtime.tick();expect(f.runs()).toHaveLength(1);
  f.finish(hold==='none'?'finished':hold==='unknown-effect'?'failed':'cancelled');
  if(hold==='unknown-effect'){const run=f.runs()[0];run.items=[{kind:'tool-result',payload:{type:'tool-result',value:{...identity,runId:run.runId,callId:'uncertain',target:{moduleId:identity.moduleId,tool:'detail'},status:'unknown',outputState:'pending'}}}];f.save(run);}
  await f.runtime.tick();expect(f.runs()).toHaveLength(1);
  f.restart();f.advance(59999);await f.runtime.tick();expect(f.runs()).toHaveLength(1);
  f.advance(1);await f.runtime.tick();expect(f.runs()).toHaveLength(1);
  expect(f.pursuit.status).not.toBe('done');
  expect(f.runs()[0].runId).toBe(original.runId);
 }finally{f.close();}
});

test('lost run replies recover the original key and unknown effects occupy concurrency beyond the observation cap',async()=>{
 const f=new Fixture();try{
  f.goal();f.loseReply=true;await f.runtime.tick();expect(f.runtime.view().phase).toBe('unknown');expect(f.runs()).toHaveLength(1);
  const original=f.keys[0];f.runtime.journal.db.query('UPDATE runtime_observation_budget SET credits=0').run();
  f.restart();await f.runtime.tick();expect(f.keys).toEqual([original,original]);expect(f.pursuit.currentActor?.runRef).toBe('run-1');
  const run=f.runs()[0],fact:ToolFact={...identity,runId:run.runId,callId:'uncertain-read',target:{moduleId:identity.moduleId,tool:'detail'},status:'unknown',outputState:'pending'};
  run.items=[{kind:'tool-result',payload:{type:'tool-result',value:fact}}];run.active=false;run.ended=true;run.status='failed';f.save(run);
  await f.runtime.tick();expect(f.runtime.journal.outstanding()?.status).toBe('unknown');expect(f.pursuit.currentActor).toBeDefined();
  f.restart();f.advance(360000);await f.runtime.tick();expect(f.runs()).toHaveLength(1);expect(f.readCalls).toBeGreaterThan(1);expect(f.runtime.view().budget.observations).toBeGreaterThanOrEqual(2);
  run.items=[{kind:'tool-result',payload:{type:'tool-result',value:{...fact,status:'failed',outputState:'complete'}}}];f.save(run);await f.runtime.tick();
  expect(f.runtime.journal.outstanding()).toBeUndefined();expect(f.pursuit.currentActor).toBeUndefined();expect(f.runs()).toHaveLength(1);
 }finally{f.close();}
});

test('same successful basis never loops, including after journal pruning and restart',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();f.finish();await f.runtime.tick();
  f.restart();f.advance(31*86400000);await f.runtime.tick(true);await f.runtime.tick(true);
  expect(f.runs()).toHaveLength(1);expect(f.runtime.view().retry).toEqual([]);expect(f.pursuit.currentActor).toBeUndefined();
 }finally{f.close();}
});

test('authenticated owner pause/resume deliberately retries an unchanged goal; release revisions do not',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();f.finish();await f.runtime.tick();const goal=f.pursuit.goal;
  f.control('pause');await f.runtime.tick();expect(f.runs()).toHaveLength(1);
  f.control('resume');f.restart();await f.runtime.tick();expect(f.runs()).toHaveLength(2);expect(f.pursuit.goal).toBe(goal);
  f.finish();await f.runtime.tick();f.restart();await f.runtime.tick();expect(f.runs()).toHaveLength(2);
  f.control('resume','retry-once-more');await f.runtime.tick();expect(f.runs()).toHaveLength(3);
 }finally{f.close();}
});

test('directory changes wake only the pursuit waiting for the exact capability',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();f.finish();await f.runtime.tick();const ordinary=f.pursuit.id;
  f.goal('specific-tool');await f.runtime.tick();
  const p=f.pursuit,run=f.runs().at(-1)!,access=f.runtime.accessForCaller('adapter:mind',true,run.runId);
  const c=f.service.progress({pursuitId:p.id,expectedRevision:p.revision,expectedVisibilityRevision:0,actionKey:'wait-for-tool',
   summary:'A lookup is needed',desiredStatus:'waiting',waitFor:'external',waitReason:'Waiting for the request lookup to become available',
   wakeOnCapability:'request-history.lookup',artifactRefs:[],evidenceRefs:p.evidenceRefs},access);
  run.items.push({kind:'tool-result',payload:{type:'tool-result',value:{...identity,runId:run.runId,callId:'wait',target:{moduleId:identity.moduleId,tool:'progress'},status:'succeeded',outputState:'complete',output:c}}});
  f.save(run);f.finish();await f.runtime.tick();
  expect(f.pursuit.capabilityWait).toEqual({target:'request-history.lookup',baseline:null});
  f.reverse=true;f.hash='unrelated-author-version';f.advance(60000);f.restart();await f.runtime.tick();expect(f.runs()).toHaveLength(2);
  f.lookupPublished=true;f.advance(60000);await f.runtime.tick();expect(f.runs()).toHaveLength(3);
  expect(f.runtime.journal.outstanding()?.subject).toBe(p.id);
  expect(String(f.runs()[2]!.args.prompt)).toContain('"capabilityObservation":"request-history.lookup"');
  f.finish();await f.runtime.tick();f.restart();await f.runtime.tick();expect(f.runs()).toHaveLength(3);
  expect(f.runtime.journal.all().filter(row=>row.subject===ordinary)).toHaveLength(1);
 }finally{f.close();}
});

test('a one-use reviewed write holds its run across restart and settles only the original application receipt',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();const p=f.pursuit, run=f.runs()[0]!;
  const adapter=await f.applicationAdapter().grant({moduleId:'request-history',activeHash:'v1',tool:'archive',effect:'write',
   pursuitId:p.id,receiptTool:'archive-status',params:{requestId:'original'},description:'Archive the exact original request'},owner);
  const access=f.runtime.accessForCaller('adapter:mind',true,run.runId);
  const command={pursuitId:p.id,expectedRevision:p.revision,expectedVisibilityRevision:0,actionKey:'archive-original',adapterId:adapter.id,params:adapter.params,effect:'write' as const};
  await expect(f.actions.applicationRead({...command,effect:'read'},access)).rejects.toThrow('effect');
  const result=await f.actions.applicationRead(command,access);
  expect(result).toMatchObject({status:'unknown'});expect(f.writes).toEqual([result.ref]);
  await expect(f.actions.applicationRead({...command,actionKey:'try-another-key'},access)).rejects.toThrow('one-use');
  expect(await f.actions.applicationRead(command,access)).toMatchObject({status:'unknown'});
  const next=f.goal('another-goal');f.finish();await f.runtime.tick();
  expect(f.runtime.journal.outstanding()?.subject).toBe(p.id);
  f.writeOutcome='succeeded';f.wrongWriteReceipt=true;f.restart();await f.runtime.tick();
  expect(f.runtime.journal.outstanding()?.subject).toBe(p.id);expect(f.runs()).toHaveLength(1);
  f.wrongWriteReceipt=false;await f.runtime.tick();expect(f.runtime.journal.outstanding()?.subject).toBe(next.id);
  expect(f.writes).toEqual([result.ref]);
  expect(f.actions.list(p.id).map(item=>item.ref)).toContain(result.ref);
  expect(JSON.parse(f.actions.read(result.ref).body)).toMatchObject({kind:'application-write',response:{operationKey:result.ref,outcome:'succeeded'}});
 }finally{f.close();}
});

test('throttling charges before failed dispatch, persists through restart and replenishes without a daily reset',async()=>{
 const f=new Fixture();try{
  f.runtime.journal.db.query('UPDATE runtime_observation_budget SET credits=4').run();
  f.failDescription=true;
  await expect(f.runtime.observe('modules.tools',{})).rejects.toThrow('Directory unavailable');
  expect(f.runtime.view().budget).toMatchObject({observations:1,remaining:3,observationLimit:518});
  await expect(f.runtime.observe('modules.list',{})).rejects.toThrow('budget exhausted');
  expect(f.runtime.view().budget.throttled).toBe(true);expect(f.directoryCalls).toBe(1);
  f.restart();await expect(f.runtime.observe('modules.list',{})).rejects.toThrow('budget exhausted');
  f.advance(10000);await f.runtime.observe('modules.list',{});expect(f.runtime.view().budget).toMatchObject({observations:2,remaining:3});
  // Source control calls retain the reserve, while ordinary discovery cannot spend it.
  await f.runtime.observe({moduleId:'source',tool:'observation-scope'},{},undefined,'source-control').catch(()=>{});
  expect(f.runtime.view().budget.remaining).toBe(2);
 }finally{f.close();}
});

test('idle capability success is reused for sixty seconds; incomplete refresh preserves prior identity and unrelated activation leaves the goal settled',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();f.finish();await f.runtime.tick();const prior=f.runtime.capabilities;
  expect(f.directoryCalls).toBe(2);f.hash='late-activation';f.failDescription=true;
  f.advance(59999);await f.runtime.tick(true);expect(f.directoryCalls).toBe(2);
  f.advance(1);await f.runtime.tick();expect(f.directoryCalls).toBe(4);expect(f.runtime.capabilities).toBe(prior);expect(f.runs()).toHaveLength(1);
  f.failDescription=false;await f.runtime.tick();expect(f.directoryCalls).toBe(4);
  f.advance(60000);await f.runtime.tick();expect(f.directoryCalls).toBe(6);expect(f.runtime.capabilities).not.toBe(prior);expect(f.runs()).toHaveLength(1);
 }finally{f.close();}
});

test('coordinator keeps unknown effects, controls and forget progressing while source sync is pending and credits are exhausted',async()=>{
 const f=new Fixture();let release!:()=>void;try{
  f.goal();await f.runtime.tick();const run=f.runs()[0];
  const fact:ToolFact={...identity,runId:run.runId,callId:'uncertain',target:{moduleId:identity.moduleId,tool:'detail'},status:'unknown',outputState:'pending'};
  run.items=[{kind:'tool-result',payload:{type:'tool-result',value:fact}}];run.active=false;run.ended=true;run.status='failed';f.save(run);
  f.runtime.journal.db.query('UPDATE runtime_observation_budget SET credits=0').run();
  let syncs=0;const pending=new Promise<void>(resolve=>{release=resolve;});
  const coordinator=new CoreObservationCoordinator(async()=>{syncs++;await pending;},manual=>f.runtime.tick(manual,false,false),()=>Date.parse(f.now));
  await coordinator.check();expect(syncs).toBe(1);expect(f.runtime.journal.outstanding()?.status).toBe('unknown');
  f.control('pause');f.advance(10000);await coordinator.check(true);expect(f.runtime.journal.outstanding()?.stopRequested).toBe(true);
  f.service.forget({actionKey:'forget-pending',expectedVisibilityRevision:f.store.read().visibilityRevision,target:{kind:'evidence',id:f.pursuit.evidenceRefs[0]}},owner);f.runtime.cleanupWithdrawn();
  run.items=[{kind:'tool-result',payload:{type:'tool-result',value:{...fact,status:'failed',outputState:'complete'}}}];f.save(run);
  const reads=f.readCalls;f.advance(10000);await coordinator.check();
  expect(f.readCalls).toBeGreaterThan(reads);expect(f.runtime.journal.outstanding()).toBeUndefined();expect(f.pursuit.currentActor).toBeUndefined();expect(f.runs()).toHaveLength(1);expect(syncs).toBe(1);
  release();await coordinator.settled();
 }finally{release?.();f.close();}
});

test('pending capability discovery never owns the reconciliation guard or blocks semantic admission',async()=>{
 const f=new Fixture();let release!:()=>void;try{
  f.goal();await f.runtime.tick();f.finish();await f.runtime.tick();f.control('pause');f.advance(60000);
  f.holdDirectory=new Promise<void>(resolve=>{release=resolve;});const refreshing=f.runtime.refreshCapabilities();
  const request=f.runtime.admission.enqueue('control',{actionKey:'resume-with-directory-pending',expectedRevision:f.pursuit.revision,expectedVisibilityRevision:f.store.read().visibilityRevision,kind:'pursuit',id:f.pursuit.id,operation:'resume',evidenceRefs:f.pursuit.evidenceRefs},{subject:'current-mind-worker',role:'runtime',scopes:[{}],execution:{actor:'mind',runRef:'source-run'}});
  f.runtime.journal.db.query('UPDATE runtime_observation_budget SET credits=0').run();
  await f.runtime.tick(false,false,false);expect(f.runtime.admission.outstanding()).toBeDefined();expect(f.runtime.admission.view(request.requestId).status).toBe('pending');
  release();await refreshing;
 }finally{release?.();f.close();}
});

test('settled history above the former daily cap does not block workers after restart',async()=>{
 const f=new Fixture();try{
  f.seed(f.runtime.journal,25);f.seed(f.runtime.verification.journal,8);f.seed(f.runtime.admission.journal,7);f.goal();
  f.restart();await f.runtime.tick();expect(f.runs()).toHaveLength(1);expect(f.runtime.view().budget.starts).toBe(26);
  f.finish();await f.runtime.tick();f.advance(86400000);await f.runtime.tick();expect(f.runtime.view().budget.starts).toBe(0);
 }finally{f.close();}
});

test('a ninth opportunity can start and keeps its original Run across restart',async()=>{
 const f=new Fixture();try{
  for(let i=0;i<3;i++){f.goal(`source-${i}`);f.control('pause',`pause-source-${i}`);}
  const evidenceRefs=f.store.read().evidence.map(e=>e.id);
  f.service.pursue({actionKey:'improvement',expectedRevision:0,expectedVisibilityRevision:f.store.read().visibilityRevision,semanticKey:'improve',goal:'Improve the recurring workflow',completionCriteria:['Useful improvement'],scope:{},reason:'improvement',evidenceRefs},owner);
  f.seed(f.runtime.journal,8,'opportunity');await f.runtime.tick();expect(f.runs()).toHaveLength(1);expect(f.runtime.view().budget.opportunities).toBe(9);expect(f.runtime.lastError).toBeNull();
  f.restart();await f.runtime.tick();expect(f.runs()).toHaveLength(1);
 }finally{f.close();}
});

test('a semantic resume remains a safety hold until accepted selected evidence and terminal verifier admission',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();f.finish();await f.runtime.tick();f.control('pause');
  const input={actionKey:'semantic-resume',expectedRevision:f.pursuit.revision,expectedVisibilityRevision:f.store.read().visibilityRevision,kind:'pursuit',id:f.pursuit.id,operation:'resume',evidenceRefs:f.pursuit.evidenceRefs};
  const request=f.runtime.admission.enqueue('control',input,{subject:'current-mind-worker',role:'runtime',scopes:[{}],execution:{actor:'mind',runRef:'source-run'}});
  await f.runtime.tick();expect(f.runs()).toHaveLength(2);expect(f.pursuit.paused).toBe(true);expect(f.runtime.pendingControl(f.pursuit.id)).toBe(true);
  const e=f.runtime.admission.outstanding()!,view=f.runtime.admission.view(request.requestId);
  const receipt=f.runtime.admission.verdict({requestId:view.requestId,candidateDigest:view.candidateDigest,targetDigest:view.targetDigest,sourceDigest:view.sourceDigest,decision:'accepted',reason:'The owner explicitly asks to resume this work in the cited source.'},{...identity,runId:e.runId!});
  const run=f.runs().at(-1)!;run.items=[{kind:'tool-result',payload:{type:'tool-result',value:{...identity,runId:run.runId,callId:'admission',target:{moduleId:identity.moduleId,tool:'admission-verdict'},status:'succeeded',outputState:'complete',output:receipt}}}];f.save(run);
  await f.runtime.tick();expect(f.pursuit.paused).toBe(true);expect(f.runs()).toHaveLength(2);
  f.restart();await f.runtime.tick();expect(f.pursuit.paused).toBe(true);expect(f.runs()).toHaveLength(2);
  f.finish();await f.runtime.tick();expect(f.runtime.admission.view(request.requestId).status).toBe('applied');expect(f.pursuit.paused).toBe(false);expect(f.runs()).toHaveLength(3);
  f.finish();await f.runtime.tick();f.advance(31*86400000);f.restart();await f.runtime.tick();expect(f.runs()).toHaveLength(3);
 }finally{f.close();}
});

test('slow successful discovery stays cached for sixty seconds after publication',async()=>{
 const f=new Fixture();let release!:()=>void;try{
  f.holdDirectory=new Promise<void>(resolve=>{release=resolve;});
  const refresh=f.runtime.refreshCapabilities();f.advance(65000);release();await refresh;
  expect(f.directoryCalls).toBe(2);
  await f.runtime.refreshCapabilities();f.advance(59999);await f.runtime.refreshCapabilities();expect(f.directoryCalls).toBe(2);
  f.advance(1);await f.runtime.refreshCapabilities();expect(f.directoryCalls).toBe(4);
 }finally{release?.();f.close();}
});

test('paginated discovery accumulates credits to complete throughout the day and detects late activation',async()=>{
 const f=new Fixture();try{
  f.runtime.journal.db.exec('PRAGMA synchronous=OFF');f.directoryPages=2;
  // Force discovery to encounter insufficient credits, then accumulate for a
  // complete scan while identity/scope/feed polling keeps its priority.
  f.runtime.journal.db.query('UPDATE runtime_observation_budget SET credits=6').run();
  let published=0,latePublished=0;let prior=f.runtime.capabilities;
  const coordinator=new CoreObservationCoordinator(async()=>{
   for(let n=0;n<3;n++)f.runtime.observationBudget.consume('source-control');
   f.runtime.observationBudget.consume('source-data');
   await f.runtime.refreshCapabilities();
   if(f.runtime.capabilities!==prior){published++;if(f.hash==='late-page-activation')latePublished++;prior=f.runtime.capabilities;}
  },async()=>{},()=>Date.parse(f.now));
  for(let minute=0;minute<1440;minute++){
   if(minute===1400)f.hash='late-page-activation';
   await Promise.all([coordinator.check(),coordinator.check(true)]);await coordinator.settled();f.advance(60000);
  }
  expect(published).toBeGreaterThan(500);expect(latePublished).toBeGreaterThan(0);
  expect(f.runtime.capabilities?.modules.some(m=>m.hash==='late-page-activation')).toBe(true);
  expect(f.runtime.view().budget.observations).toBeGreaterThan(500);
  expect(f.runtime.view().budget.remaining).toBeGreaterThanOrEqual(3);
 }finally{f.close();}
});

test('startup directory discovery does not block original lost-command reconciliation or dispatch fresh work',async()=>{
 const f=new Fixture();let release!:()=>void;try{
  f.goal();f.loseReply=true;await f.runtime.tick();const original=f.keys[0];f.restart();
  const pending=new Promise<void>(resolve=>{release=resolve;});let discoveries=0;
  const coordinator=new CoreObservationCoordinator(async()=>{discoveries++;await pending;},()=>f.runtime.reconcileOriginals(),()=>Date.parse(f.now));
  await coordinator.check();expect(f.keys).toEqual([original,original]);expect(f.pursuit.currentActor?.runRef).toBe('run-1');
  f.advance(10000);await coordinator.check();expect(f.readCalls).toBeGreaterThan(1);expect(f.runs()).toHaveLength(1);expect(discoveries).toBe(1);
  release();await coordinator.settled();
 }finally{release?.();f.close();}
});

test.each([true,false])('restart releases an older actor from terminal evidence without accessing its obsolete context (settled=%s)',async settled=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();const e=f.runtime.journal.outstanding()!;expect(f.pursuit.currentActor?.runRef).toBe(e.runId!);
  f.finish();e.ended=true;e.active=false;e.terminalStatus='finished';e.stopRequested=true;e.stopConfirmed=false;e.settled=settled;e.status='failed';f.runtime.journal.save(e);
  f.obsoleteContext=true;f.restart();await f.runtime.tick(false,false,false);
  expect(f.pursuit.currentActor).toBeUndefined();expect(f.runtime.journal.get(e.id).stopConfirmed).toBe(true);expect(f.runs()).toHaveLength(1);
 }finally{f.close();}
});

test('a review and independent exact-check pursuit can start together',async()=>{
 const f=new Fixture();try{
  const held=f.goal('held-for-review');f.control('pause','pause-held');
  const p=f.pursuit;
  const request=f.runtime.admission.enqueue('control',{actionKey:'resume-held',kind:'pursuit',id:held.id,operation:'resume',
   expectedRevision:p.revision,expectedVisibilityRevision:f.store.read().visibilityRevision,evidenceRefs:p.evidenceRefs},
  {subject:'worker',role:'runtime',scopes:[{}],execution:{actor:'mind',runRef:'source-run'}});
  const independent=f.goal('independent-exact');
  f.store.update(tx=>tx.put('pursuit',{...independent,resultAssertions:[{moduleId:'catalog',tool:'lookup',argsDigest:'a'.repeat(64),path:['ok'],equals:true}]}));
  f.seed(f.runtime.journal,22);f.seed(f.runtime.admission.journal,1);
  await f.runtime.tick();
  expect(f.runs()).toHaveLength(2);
  expect(f.store.read().pursuits.find(p=>p.id===independent.id)?.currentActor?.runRef).toBe(f.runtime.journal.outstanding()?.runId!);
  expect(f.runtime.admission.outstanding()?.subject).toBe(request.requestId);
  expect(f.runtime.admission.view(request.requestId).status).toBe('pending');
  expect(f.runtime.pendingControl(held.id)).toBe(true);
  f.advance(86400000);await f.runtime.tick();
  expect(f.runtime.admission.outstanding()?.subject).toBe(request.requestId);
 }finally{f.close();}
});

test('an uncertain verifier persists a second assessment without occupying its worker lane or losing aged workers',async()=>{
 const f=new Fixture();try{
  const produce=()=>{
   const worker=f.runtime.journal.outstanding()!,p=f.pursuit,run=f.runs().find(r=>r.runId===worker.runId)!;
   const access=f.runtime.accessForCaller('adapter:mind',true,run.runId);
   const mutation={pursuitId:p.id,expectedRevision:p.revision,expectedVisibilityRevision:f.store.read().visibilityRevision};
   const document=f.actions.create({...mutation,actionKey:`${p.id}:doc`,target:'document',arguments:{},document:{title:'Result',body:'A usable result'}},access);
   const progress=f.service.progress({...mutation,actionKey:`${p.id}:progress`,summary:'Result ready',artifactRefs:[document.ref],originalReceiptRef:document.ref,evidenceRefs:p.evidenceRefs,desiredStatus:'done'},access);
   for(const [tool,output] of [['action',artifactToolResult(document)],['progress',progress]] as const)run.items.push({kind:'tool-result',payload:{type:'tool-result',value:{...identity,runId:run.runId,callId:tool,target:{moduleId:identity.moduleId,tool},status:'succeeded',outputState:'complete',output}}});
   f.save({...run,ended:true,active:false,status:'finished'});
   return worker;
  };
  f.goal('first');await f.runtime.tick();const first=produce();await f.runtime.tick();
  const verifier=f.runtime.verification.outstanding()!;
  f.save({...f.runs().find(run=>run.runId===verifier.runId)!,status:'unknown'});
  const secondPursuit=f.goal('second');await f.runtime.tick();const second=produce();
  const third=f.goal('third');await f.runtime.tick();
  expect(f.runtime.journal.find(second.id)?.settled).toBe(true);
  expect(f.runtime.journal.outstanding()?.subject).toBe(third.id);
  expect(f.runtime.verification.outstanding()?.id).toBe(verifier.id);
  expect(f.runtime.verification.journal.all().find(e=>e.subject===secondPursuit.id)?.status).toBe('prepared');
  for(const worker of [first,second]){
   const stored=f.runtime.journal.get(worker.id);
   f.runtime.journal.save({...stored,createdAt:new Date(Date.parse(f.now)-31*86400000).toISOString()});
  }
  f.restart();f.finish();await f.runtime.tick();
  expect(f.runtime.journal.find(first.id)).toBeDefined();
  expect(f.runtime.journal.find(second.id)).toBeDefined();
  const activeVerifier=f.runs().find(run=>run.runId===verifier.runId)!;
  f.save({...activeVerifier,active:false,ended:true,status:'failed'});
  await f.runtime.tick();await f.runtime.tick();
  expect(f.runtime.verification.outstanding()?.subject).toBe(secondPursuit.id);
  expect(f.runtime.lastError).toBeNull();
 }finally{f.close();}
});

test('explicit resume ignores old read denial and continues after the new approved result',async()=>{
 const reads:{ref:string;status:string;reason?:string;expiresAt:string;revision:number;hasResult:boolean}[]=[];
 const f=new Fixture({readApprovals:()=>reads});try{
  f.goal();await f.runtime.tick();
  reads.push({ref:'read-denied',status:'failed',reason:'read-denied',expiresAt:f.now,revision:f.pursuit.revision,hasResult:false});
  f.finish();await f.runtime.tick();expect(f.runs()).toHaveLength(1);
  f.control('resume','retry-denied-read');f.restart();await f.runtime.tick();expect(f.runs()).toHaveLength(2);
  const read={ref:'read-approved',status:'unknown',reason:'awaiting-read-approval',expiresAt:f.now,revision:f.pursuit.revision,hasResult:false};
  reads.push(read);
  f.finish();await f.runtime.tick();expect(f.runs()).toHaveLength(2);
  Object.assign(read,{status:'succeeded',reason:undefined,hasResult:true});
  await f.runtime.tick();expect(f.runs()).toHaveLength(3);
  expect(String(f.runs().at(-1)?.args.prompt)).toContain(read.ref);
 }finally{f.close();}
});

test('explicit owner retry after failure creates a fresh attempt with failure context instead of replaying the failed command',async()=>{
 const f=new Fixture();try{
  await assertExplicitRetryIssuesFreshAttempt({
   runFailingAttempt:async()=>{f.goal();await f.runtime.tick();f.finish('failed');await f.runtime.tick();return f.runs()[0];},
   retry:async failed=>{f.control('resume','explicit-retry');f.restart();await f.runtime.tick();const retry=f.runs().at(-1)!;
    expect(retry.contextId).not.toBe(failed.contextId);expect(String(retry.args.prompt)).toContain('Worker ended with failed status');
    expect(String(retry.args.prompt)).toContain(`"previousRun":"${failed.runId}"`);
   },observedDownstreamAttempts:()=>new Set(f.keys).size
  });
 }finally{f.close();}
});

for(const waitFor of [undefined,'budget','permission'] as const)test(`concrete checkpoint continuation respects ${waitFor??'active'} status and stops on identical content`,async()=>{
 const f=new Fixture();try{
  const original=f.goal();await f.runtime.tick();
  const body='Workspace /workspace/train-app/src/index.ts now implements timetable parsing. Check: arrival-time test fails for 11:30. Next: fix the date conversion.';
  const artifact=f.checkpoint(body,'first',waitFor);f.finish();await f.runtime.tick();
  expect(f.pursuit.artifactRefs).toContain(artifact.ref);f.restart();f.advance(60000);await f.runtime.tick();
  expect(f.runs()).toHaveLength(waitFor==='permission'?1:2);
  if(waitFor==='permission'){expect(f.pursuit.waitFor).toBe('permission');return;}
  const prompt=String(f.runs()[1].args.prompt);expect(prompt).toContain(body);expect(prompt).toContain(artifact.ref);expect(prompt).toContain('Saved concrete progress');
  expect(f.pursuit.id).toBe(original.id);expect(f.pursuit.goal).toBe(original.goal);
  f.checkpoint(body,'same-bytes-new-key',waitFor);f.finish();await f.runtime.tick();f.restart();f.advance(86400000);await f.runtime.tick();
  expect(f.runs()).toHaveLength(2);expect(f.runtime.view().retry).toEqual([]);
 }finally{f.close();}
});

test('successive concrete development checkpoints are limited to three attempts across restart',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();
  for(let attempt=1;attempt<=3;attempt++){
   f.checkpoint(`Workspace /workspace/train-app: implemented step ${attempt}; next check ${attempt+1}`,`step-${attempt}`,'budget');
   f.finish();await f.runtime.tick();f.restart();f.advance(attempt===1?60000:300000);await f.runtime.tick();
   expect(f.runs()).toHaveLength(Math.min(attempt+1,3));
  }
  expect(f.runtime.view().retry[0]).toMatchObject({attempts:3,nextRetryAt:null});
  f.advance(86400000);await f.runtime.tick(true);expect(f.runs()).toHaveLength(3);
 }finally{f.close();}
});

test('a long-running development worker preserves its checkpoint and resumes after terminal failure',async()=>{
 const f=new Fixture();try{
  const goal=f.goal();await f.runtime.tick();const first=f.runs()[0];
  const artifact=f.checkpoint('Workspace /workspace/train-app: parser implemented and checked; fix the arrival-time test next','timed-out','budget');
  f.advance(180001);await f.runtime.tick();expect(f.runtime.journal.outstanding()?.stopRequested).toBe(false);
  f.advance(420000);await f.runtime.tick();expect(f.runtime.journal.outstanding()?.stopRequested).toBe(false);expect(f.runtime.journal.outstanding()?.stopConfirmed).toBe(false);
  f.restart();f.advance(60000);await f.runtime.tick();expect(f.runs()).toHaveLength(1);expect(f.pursuit.currentActor?.runRef).toBe(first.runId);
  f.finish('failed');await f.runtime.tick();expect(f.pursuit.artifactRefs).toContain(artifact.ref);expect(f.pursuit.currentActor).toBeUndefined();
  f.restart();f.advance(60000);await f.runtime.tick();expect(f.runs()).toHaveLength(2);expect(f.pursuit.id).toBe(goal.id);
  expect(String(f.runs()[1].args.prompt)).toContain('/workspace/train-app');expect(String(f.runs()[1].args.prompt)).toContain('fix the arrival-time test next');
 }finally{f.close();}
});

test('continuation includes the newest candidate handoffs in creation order rather than UUID order',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();
  for(let i=0;i<7;i++){f.advance(1);f.checkpoint(`Workspace /workspace/train-app: concrete implementation step ${i}`,`context-${i}`);}
  f.finish('failed');await f.runtime.tick();f.restart();f.advance(60000);await f.runtime.tick();
  const data=JSON.parse(String(f.runs()[1].args.prompt).split('\nData:\n').at(-1)!);
  expect(data.continuation.candidates.map((c:{summary:string})=>c.summary)).toEqual([6,5,4,3,2].map(i=>`Saved actual implementation progress: context-${i}`));
 }finally{f.close();}
});

test('terminal workers release the single active slot for later goals across restarts',async()=>{
 const f=new Fixture();try{
  await assertTerminalRecordsReleaseQuota({quota:1,extra:2,
   allocate:async index=>{const p=f.goal(`goal-${index}`);await f.runtime.tick();expect(f.runs()).toHaveLength(index+1);expect(f.pursuit.currentActor).toBeDefined();return p.id;},
   settleTerminal:async id=>{f.finish();await f.runtime.tick();f.restart();expect(f.store.read().pursuits.find(p=>p.id===id)?.currentActor).toBeUndefined();expect(f.runtime.journal.outstanding()).toBeUndefined();},
  });
 }finally{f.close();}
});

test('a delayed continuation retains failure and concrete workspace context after execution retention pruning',async()=>{
 const f=new Fixture();try{
  f.goal();f.service.settings({actionKey:'retain-source',expectedRevision:f.store.read().settings.revision,
   expectedVisibilityRevision:f.store.read().visibilityRevision,patch:{eventRetentionDays:90}},owner);
  await f.runtime.tick();const document=f.checkpoint('Workspace /workspace/train-app: saved timetable parser and failing noon-boundary check','delayed');
  f.finish('failed');await f.runtime.tick();f.restart();f.advance(31*86400000);await f.runtime.tick();
  expect(f.runs()).toHaveLength(2);expect(f.runtime.journal.all()).toHaveLength(1);
  const prompt=String(f.runs()[1].args.prompt);expect(prompt).toContain('Worker ended with failed status');expect(prompt).toContain(document.body);expect(prompt).toContain('run-1');
 }finally{f.close();}
});

test('the final permission wait supersedes an earlier active checkpoint from the same worker',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();
  f.checkpoint('Implemented the parser in /workspace/train-app','intermediate');
  f.advance(1);f.checkpoint('Parser ready; owner must approve access to the private timetable','final-wait','permission');
  f.finish();await f.runtime.tick();
  expect(f.store.read().pursuits[0]?.waitFor).toBe('permission');
  f.restart();f.advance(60000);await f.runtime.tick();
  expect(f.runs()).toHaveLength(1);
 }finally{f.close();}
});

test('a stale completion candidate cannot schedule repair over an already applied permission wait',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();const document=f.checkpoint('Workspace /workspace/train-app: awaiting private timetable permission','permission','permission');
  const pending=f.store.read().candidates.find(c=>c.runRef==='run-1')!,run=f.runs()[0];
  const completion=f.service.progress({actionKey:'stale-completion',pursuitId:f.pursuit.id,expectedRevision:f.pursuit.revision,
   expectedVisibilityRevision:f.store.read().visibilityRevision,summary:'Claimed complete before permission was applied',desiredStatus:'done',
   artifactRefs:[document.ref],evidenceRefs:f.pursuit.evidenceRefs,originalReceiptRef:'permission:document'},f.runtime.accessForCaller('adapter:mind',true,run.runId));
  run.items.push({kind:'tool-result',payload:{type:'tool-result',value:{...identity,runId:run.runId,callId:'stale-completion',
   target:{moduleId:identity.moduleId,tool:'progress'},status:'succeeded',outputState:'complete',output:completion}}});f.save(run);
  f.service.applyProgress({candidateId:pending.id,expectedRevision:pending.pursuitRevision,expectedVisibilityRevision:pending.visibilityRevision,
   actionKey:'permission:apply',verified:{candidateReceipt:pending.receipt,runRef:run.runId,originalReceiptRef:pending.originalReceiptRef,
    artifactRefs:[document.ref],method:'Exact persisted local artifact digest',criteriaSatisfied:false,executionTerminal:true}},RUNTIME_ACCESS);
  f.finish();await f.runtime.tick();expect(f.pursuit.waitFor).toBe('permission');expect(f.runtime.view().retry).toEqual([]);
  f.restart();f.advance(60000);await f.runtime.tick();expect(f.runs()).toHaveLength(1);expect(f.pursuit.waitFor).toBe('permission');
 }finally{f.close();}
});

test('failed worker cannot override its final permission wait',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();
  f.checkpoint('Ready for owner permission to access the private timetable','wait-before-failure','permission');
  f.finish('failed');await f.runtime.tick();
  f.restart();f.advance(60000);await f.runtime.tick();
  expect(f.pursuit.waitFor).toBe('permission');expect(f.runs()).toHaveLength(1);
 }finally{f.close();}
});

test('escaped checkpoint bodies leave continuation within the agent prompt contract',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();f.checkpoint('\u0001'.repeat(40000),'escaped-checkpoint');
  f.finish();await f.runtime.tick();f.restart();f.advance(60000);await f.runtime.tick();
  expect(f.runs()).toHaveLength(2);
  const prompt=String(f.runs().at(-1)!.args.prompt);
  expect(prompt.length).toBeLessThanOrEqual(200000);expect(prompt).toContain('"truncated":true');
 }finally{f.close();}
});

test('capability changes do not release a permission wait; owner resume does',async()=>{
 const f=new Fixture();try{
  f.goal();await f.runtime.tick();f.checkpoint('Waiting for owner access to private data','waiting-owner','permission');
  f.finish('failed');await f.runtime.tick();f.restart();f.hash='new-tool-version';f.advance(60000);await f.runtime.tick();
  expect(f.pursuit.waitFor).toBe('permission');expect(f.runs()).toHaveLength(1);
  f.control('resume');await f.runtime.tick();expect(f.runs()).toHaveLength(2);
 }finally{f.close();}
});

/** Real checked-in descriptions, including irrelevant owner settings/secrets, rather than padded text. */
async function largeDirectory(){
 const modules:Record<string,unknown>[]=[],items:{target:Parameters<CoreCall>[0];description:string}[]=[];
 const external=new URL('../',import.meta.url);
 for(const folder of readdirSync(external)){
  const file=new URL(`${folder}/module.json`,external);
  if(!await Bun.file(file).exists())continue;
  const manifest=JSON.parse(readFileSync(file,'utf8')) as {name:string;description:string;tools:{name:string;description:string;visibility?:string[]}[]};
  const moduleId=manifest.name==='mind'?identity.moduleId:manifest.name==='author'?'installed-app':`installed-${manifest.name}`;
  modules.push({id:moduleId,name:manifest.name,description:manifest.description,status:'active',activeHash:'a'.repeat(40),hash:'a'.repeat(40),builtin:false,
   versions:[{hash:'a'.repeat(40),status:'active',createdAt:'2026-11-13T09:00:00.000Z',errors:null,git:null}],runs:[]});
  for(const tool of manifest.tools??[])if((tool.visibility??['owner']).some(v=>v==='owner'||v==='provider'))items.push({target:{moduleId,tool:tool.name},description:tool.description});
 }
 for(const [module,tools] of Object.entries(publicSystemTools))for(const tool of tools)
  if(tool.visibility.some(v=>v==='owner'||v==='provider'))items.push({target:`${module}.${tool.name}`,description:tool.description});
 return readCapabilities(async target=>{
  if(target==='modules.list')return {items:modules,nextCursor:null};
  if(target==='modules.tools')return {items,nextCursor:null};
  throw Error(`Unexpected fixture directory call ${JSON.stringify(target)}`);
 });
}

function deliveryOutcome(pursuitId:string,worker:DeliveryOutcome['worker']):DeliveryOutcome{
 const material={name:'timetable',materialDigest:'b'.repeat(64),baseline:{moduleId:'existing-timetable',expectedActiveHash:'c'.repeat(40)}};
 return {id:'existing-delivery',pursuitId,worker,status:'submitted',observation:'Original receipt pending user approval',actionKey:'original-prepare-key',
  author:{moduleId:'installed-app',hash:'a'.repeat(40)},admissionId:'original-admission',requestKey:'original-submit-key',materials:[material],updatedAt:'2026-11-13T10:00:00.000Z',
  payload:{pursuitId,expectedRevision:1,expectedVisibilityRevision:0,actionKey:'original-prepare-key',author:{moduleId:'installed-app',hash:'a'.repeat(40)},admissionId:'original-admission',requestKey:'original-submit-key',
   items:[{...material,dir:'packages/timetable-update/source',intent:{changes:['Fix noon arrival parsing'],preserves:['Existing journeys and data']}}],criteria:['A usable result']},
  receipt:{receiptId:'original-receipt',admissionId:'original-admission',requestKey:'original-submit-key',submitter:{moduleId:'installed-app',hash:'a'.repeat(40)},state:'pending_approval',approvalId:'approval-id',
   members:[{name:material.name,moduleId:'existing-timetable',hash:'d'.repeat(40),versionId:'candidate-version',expectedActiveHash:material.baseline.expectedActiveHash,materialDigest:material.materialDigest,status:'pending_review',selected:false}]},
  directory:[{id:'existing-timetable',name:'timetable',status:'active',activeHash:material.baseline.expectedActiveHash}]};
}

test('only a new result from the activated delivery wakes its original waiting pursuit',async()=>{
 const deliveries:DeliveryOutcome[]=[];
 const f=new Fixture({deliveryOutcomes:()=>deliveries});try{
  f.goal();await f.runtime.tick(true);
  const worker=f.runtime.journal.outstanding()!;
  f.checkpoint('The tested update is ready','prepared','external');f.finish();await f.runtime.tick(true);
  expect(f.pursuit.status).toBe('waiting');
  const delivery=deliveryOutcome(f.pursuit.id,{executionId:worker.id,runId:worker.runId!,actor:'mind',principal:identity});
  const member=delivery.receipt!.members[0]!;
  delivery.receipt!.state='approved';member.selected=true;member.status='approved';delivery.directory[0]!.activeHash=member.hash;
  deliveries.push(delivery);
  const report=(moduleId:string,hash:string,eventId:string,parentEventId?:string)=>ingestApplicationOperation(f.store,f.service,
   {moduleId,module:'timetable',hash},{eventId,operation:'Publish timetable',outcome:parentEventId?'succeeded':'unknown',...(parentEventId?{parentEventId}:{})},f.now);
  f.advance(1000);
  report(member.moduleId,member.expectedActiveHash!,'old-start');report(member.moduleId,member.expectedActiveHash!,'old-result','old-start');
  report('unrelated',member.hash,'other-start');report('unrelated',member.hash,'other-result','other-start');
  await f.runtime.tick(true);
  expect(f.runtime.journal.outstanding()?.purpose).toBe('understand');
  report(member.moduleId,member.hash,'fresh-start');report(member.moduleId,member.hash,'fresh-result','fresh-start');
  f.finish();await f.runtime.tick(true);
  expect(f.runtime.journal.outstanding()?.subject).toBe(f.pursuit.id);
  const prompt=JSON.parse(String(f.runs().at(-1)!.args.prompt).split('\nData:\n').at(-1)!);
  expect(prompt.pursuit.id).toBe(f.pursuit.id);
  expect(prompt.resultEvidence).toHaveLength(1);
  expect(JSON.stringify(prompt.resultEvidence)).toContain('fresh-result');
 }finally{f.close();}
});

/** Reconstruct the old serialization with otherwise identical evidence, artifacts and prompt instructions. */
function oldPromptSize(prompt:string,directory:Awaited<ReturnType<typeof readCapabilities>>,deliveries:DeliveryOutcome[],understand=false){
 const marker=understand?'\nContext/data:\n':'\nData:\n',offset=prompt.lastIndexOf(marker);
 const data=JSON.parse(prompt.slice(offset+marker.length));
 data.capabilities=understand?directory.tools:directory;
 if(!understand)data.continuation.deliveries=deliveries.map(({actionKey:_actionKey,author:_author,directory:_directory,...original})=>original);
 const instructions=prompt.slice(0,offset).replace(/continuation\.deliveries contains existing owner-recorded status[^\n]*\n/,'');
 return (instructions+marker+JSON.stringify(data)).length;
}

for(const mode of ['understand','pursuit'] as const)test(`large directory ${mode} prompts retain executable discovery and real context with fewer characters`,async()=>{
 let deliveries:DeliveryOutcome[]=[];
 const f=new Fixture({deliveryOutcomes:()=>deliveries});try{
  f.directorySnapshot=await largeDirectory();
  if(mode==='understand')f.service.ingest({sourceIdentity:'real-chat',epoch:'one',expectedCheckpointRevision:0,nextCursor:'2',scopeRevision:1,capturedAt:f.now,coverage:{complete:true},events:[
   {id:'user-request',eventId:'user-request',cursor:'1',object:{kind:'message',id:'user-request',revision:1},kind:'message',actor:'user',scope:{sessionId:'real-task'},origin:{rootId:'real-task'},occurredAt:f.now,receivedAt:f.now,scopeRevision:1,content:{text:'Fix the timetable app: the noon arrival is wrong. Preserve my saved journeys.',truncated:false}},
   {id:'foreground-ended',eventId:'foreground-ended',cursor:'2',object:{kind:'execution',id:'real-task',revision:1},kind:'operation',actor:'application',scope:{sessionId:'real-task'},origin:{rootId:'real-task'},occurredAt:f.now,receivedAt:f.now,scopeRevision:1,content:{text:JSON.stringify({foregroundActive:false,pendingCommand:false,terminalConfirmed:true}),truncated:false}}
  ]},RUNTIME_ACCESS);
  else f.goal();
  await f.runtime.tick(true);
  const measurements:{stage:number;before:number;after:number}[]=[];
  for(let stage=1;stage<=(mode==='understand'?1:3);stage++){
   const run=f.runs().at(-1)!,prompt=String(run.args.prompt),directory=f.runtime.capabilities!;
   const data=JSON.parse(prompt.split(mode==='understand'?'\nContext/data:\n':'\nData:\n').at(-1)!);
   const selectedMode = data.stage === 'development' ? 'development' : data.stage === 'follow-up' ? 'pursuit' : mode === 'understand' ? 'understand' : 'investigation';
   expect(run.args.tools).toEqual(selectMindTools(directory,identity.moduleId,selectedMode));
   const describedTargets=[...data.capabilities.system.map((t:{target:string})=>t.target),
    ...data.capabilities.modules.flatMap((m:{moduleId:string;tools:{name:string}[]})=>m.tools.map(t=>({moduleId:m.moduleId,tool:t.name})))];
   const targetIdentity = (target: Parameters<CoreCall>[0]) => typeof target === 'string' ? target : `${target.moduleId}:${target.tool}`;
   expect(describedTargets.map(targetIdentity).sort()).toEqual((run.args.tools as Parameters<CoreCall>[0][]).map(targetIdentity).sort());
   expect(run.args.tools).toContain('modules.list');expect(run.args.tools).toContain('modules.describe');expect(run.args.tools).toContain('modules.receipt');
   const serialized=JSON.stringify(data.capabilities);
   expect(serialized).not.toContain('secrets.');expect(serialized).not.toContain('settings.');expect(serialized).not.toContain('installed-qq');
   const author=data.capabilities.modules.find((m:{moduleId:string})=>m.moduleId==='installed-app');
   if(mode==='understand'){
    expect(author).toBeUndefined();expect(data.evidence.some((e:{content?:{text:string}})=>e.content?.text.includes('Preserve my saved journeys'))).toBe(true);
    expect(data.evidence.every((e:{id:string})=>!!e.id)).toBe(true);expect(data.actionInputGuide.pursue.evidenceRefs).toBeDefined();
   }else{
    expect(Boolean(author)).toBe(data.stage === 'development'); expect(data.stage).toBe(selectedMode === 'pursuit' ? 'follow-up' : selectedMode);
    expect(data.capabilities.modules.find((m:{moduleId:string})=>m.moduleId===identity.moduleId).tools.some((t:{name:string})=>t.name==='artifact')).toBe(true);
    expect(data.pursuit.id).toBe(f.pursuit.id);expect(data.pursuit.goal).toBe('Prepare a useful result');
    if(stage>1){
     expect(data.continuation.failure).toContain('Worker ended with failed status');expect(data.continuation.artifacts[0].body).toContain('/workspace/train-app');
     expect(data.continuation.candidates[0].originalReceiptRef).toBe(`stage-${stage-1}:document`);
     const outcome=data.continuation.deliveries[0];
     expect(outcome.actionKey).toBe('original-prepare-key');expect(outcome.requestKey).toBe('original-submit-key');expect(outcome.receipt.receiptId).toBe('original-receipt');
     expect(outcome.materials[0]).toMatchObject({dir:'packages/timetable-update/source',materialDigest:'b'.repeat(64),baseline:{moduleId:'existing-timetable',expectedActiveHash:'c'.repeat(40)}});
     expect(outcome.receipt.members[0]).toMatchObject({moduleId:'existing-timetable',hash:'d'.repeat(40),versionId:'candidate-version',selected:stage===3});
     expect(outcome.directory[0].activeHash).toBe(stage===3?'d'.repeat(40):'c'.repeat(40));expect(outcome.payload).toBeUndefined();
    }
   }
   const before=oldPromptSize(prompt,directory,deliveries,mode==='understand');measurements.push({stage,before,after:prompt.length});
   expect(prompt.length).toBeLessThan(before*.55);
   if(mode==='pursuit'&&stage<3){
    f.checkpoint(`/workspace/train-app/src/index.ts: implemented parser step ${stage}; actual noon-boundary assertion still fails. Preserve existing material and fix conversion.`,`stage-${stage}`);
    const execution=f.runtime.journal.outstanding()!;
    deliveries=[deliveryOutcome(f.pursuit.id,{executionId:execution.id,runId:run.runId,actor:'mind',principal:identity})];
    if(stage===2){deliveries[0].receipt!.state='approved';deliveries[0].receipt!.members[0]!.selected=true;deliveries[0].receipt!.members[0]!.status='approved';deliveries[0].directory[0]!.activeHash='d'.repeat(40);deliveries[0].observation='Exact candidate is active; original usable-result criterion still needs checking';}
    f.finish('failed');await f.runtime.tick();f.restart();f.advance(stage===1?60000:300000);await f.runtime.tick();
    expect(f.runs()).toHaveLength(stage+1);
   }
  }
  console.info(JSON.stringify({fixture:'checked-in user-visible tool descriptions',mode,modules:f.directorySnapshot.modules.length,capabilities:f.directorySnapshot.tools.length,characters:measurements}));
 }finally{f.close();}
});

for(const status of ['awaiting-worker-proof','coordinator-ready','submit-unknown','failed'] as const)test(`delivery prompt retains ${status} facts without inventing a submission receipt`,()=>{
 const original=deliveryOutcome('pursuit',{executionId:'original-execution',runId:'original-run',actor:'mind',principal:identity});
 original.status=status;original.receipt=null;original.directory=[];
 original.observation=status==='failed'?'Validation failed: missing compiled timetable handler':`Actual delivery status: ${status}`;
 const context=mindPromptDelivery(original);
 expect(context.status).toBe(status);expect(context.observation).toBe(original.observation);expect(context.receipt).toBeNull();
 expect(context.admissionId).toBe('original-admission');expect(context.requestKey).toBe('original-submit-key');expect(context.actionKey).toBe('original-prepare-key');
 expect(context.worker.runId).toBe('original-run');expect(context.author).toEqual(original.author);
 expect(context.materials[0]).toMatchObject({name:'timetable',dir:'packages/timetable-update/source',materialDigest:'b'.repeat(64)});
 original.payload=null;
 expect(mindPromptDelivery(original).materials[0]).not.toHaveProperty('dir');
});

test('continuation retains older withdrawn unknown submission identities beyond recent delivery history',async()=>{
 let deliveries:DeliveryOutcome[]=[];
 const f=new Fixture({deliveryOutcomes:()=>deliveries});try{
  const pursuit=f.goal();
  deliveries=Array.from({length:7},(_,i)=>({...deliveryOutcome(pursuit.id,{executionId:'prior-'+i,runId:'prior-run-'+i,actor:'mind',principal:identity}),
   id:'delivery-'+i,requestKey:'original-key-'+i,admissionId:'admission-'+i,updatedAt:`2026-11-13T09:0${i}:00.000Z`}));
  Object.assign(deliveries[0]!,{status:'submit-unknown',withdrawn:true,receipt:null,payload:null});
  await f.runtime.tick(true);
  const data=JSON.parse(String(f.runs()[0]!.args.prompt).split('\nData:\n').at(-1)!);
  expect(data.continuation.deliveries).toHaveLength(7);
  expect(data.continuation.deliveries).toContainEqual(expect.objectContaining({
   id:'delivery-0',status:'submit-unknown',withdrawn:true,requestKey:'original-key-0',admissionId:'admission-0'
  }));
 }finally{f.close();}
});


test('worker prompt budgets recent history after the complete goal, wake reason and original evidence',async()=>{
 let deliveries:DeliveryOutcome[]=[];
 const f=new Fixture({deliveryOutcomes:()=>deliveries});try{
  const pursuit=f.goal(),sourceId=pursuit.evidenceRefs[0]!;
  const related=f.service.remember({actionKey:'related-rule',expectedRevision:0,expectedVisibilityRevision:0,
   kind:'constraint',value:'Preserve the published timetable',scope:{},explicitness:'explicit',supportingRefs:[sourceId]},owner).value!;
  const contextOnly=f.service.remember({actionKey:'context-only-rule',expectedRevision:0,expectedVisibilityRevision:0,
   kind:'constraint',value:'Check the published timetable before changing a journey',scope:{},explicitness:'explicit',supportingRefs:[]},owner).value!;
  await f.runtime.tick();
  const firstPrompt=String(f.runs()[0]!.args.prompt),firstData=JSON.parse(firstPrompt.split('\nData:\n').at(-1)!);
  expect(firstData.context.pursuits.map((p:{id:string})=>p.id)).not.toContain(pursuit.id);
  expect(firstData.context.evidence.map((e:{id:string})=>e.id)).not.toContain(sourceId);
  for(let i=0;i<5;i++){
   f.advance(1);f.checkpoint(`Checkpoint ${i}: ${'workspace timetable implementation '.repeat(950)}`,`history-${i}`);
  }
  f.finish('failed');await f.runtime.tick();
  const goal=`Verify the published timetable after the fix. ${'journey '.repeat(600)}Keep the original owner request.`;
  const criteria=Array.from({length:18},(_,i)=>`Criterion ${i}: ${'timetable record '.repeat(365)} Preserve the original record ${i}.`);
  f.store.update(tx=>{
   const p=tx.get('pursuit',pursuit.id)!;
   tx.put('pursuit',{...p,goal,completionCriteria:criteria});
   for(const c of tx.list('candidate'))tx.put('candidate',{...c,summary:`${c.summary} ${'prior '.repeat(1200)}`});
  });
  f.control('resume','resume-with-history');
  const historicalWorker={executionId:'prior',runId:'older-run',actor:'mind',principal:identity};
  deliveries=Array.from({length:80},(_,i)=>({...deliveryOutcome(f.pursuit.id,historicalWorker),id:`large-${i}`,status:'failed',receipt:null,
   observation:`Old delivery ${i}: ${'historical material '.repeat(550)}`}));
  Object.assign(deliveries[0]!,{status:'submit-unknown',withdrawn:true,receipt:null,payload:null,requestKey:'old-unknown-submit'});
  await f.runtime.tick();
  expect(f.runs()).toHaveLength(2);
  const run=f.runs()[1]!,prompt=String(run.args.prompt),data=JSON.parse(prompt.split('\nData:\n').at(-1)!);
  console.info(JSON.stringify({fixture:'pursuit history packing',firstCharacters:firstPrompt.length,continuationCharacters:prompt.length}));
  expect(run.args.tools).toEqual(f.runs()[0]!.args.tools);
  expect(prompt.length).toBeLessThanOrEqual(200000);
  expect(data.pursuit).toMatchObject({id:f.pursuit.id,goal,completionCriteria:criteria});
  expect(data.wakeReason).toBe('The user resumed this pursuit');
  expect(data.requestEvidence).toContainEqual(expect.objectContaining({evidenceId:sourceId,text:'Prepare a useful result'}));
  expect(data.context.pursuits.map((p:{id:string})=>p.id)).not.toContain(f.pursuit.id);
  expect(data.context.evidence.map((e:{id:string})=>e.id)).not.toContain(sourceId);
  expect(data.context.understandings).toContainEqual(expect.objectContaining({id:related.id}));
  expect(data.continuation.candidates[0]).toMatchObject({originalReceiptRef:'history-4:document'});
  expect(data.continuation.artifacts[0].body).toContain('Checkpoint 4');
  expect(data.continuation.deliveries[0]).toMatchObject({id:'large-0',status:'submit-unknown',requestKey:'old-unknown-submit'});
  expect(data.continuation.deliveriesOmitted).toBeGreaterThan(0);
  expect(prompt).not.toContain('Before deciding or changing this pursuit, use mind.detail');
  expect(f.runtime.journal.outstanding()?.contextRefs).toMatchObject({
   evidence:[sourceId,...data.context.evidence.map((e:{id:string})=>e.id)],
   understandings:[...data.context.understandings.map((u:{id:string})=>u.id)],pursuits:[f.pursuit.id],
  });
  expect(data.context.understandings).toContainEqual(expect.objectContaining({id:contextOnly.id}));
  f.service.forget({actionKey:'forget-context-only',expectedVisibilityRevision:f.store.read().visibilityRevision,
   target:{kind:'understanding',id:contextOnly.id}},owner);
  f.runtime.cleanupWithdrawn();
  expect(f.runtime.journal.outstanding()).toMatchObject({args:{},stopRequested:true});
 }finally{f.close();}
});

test('oversized required criteria are diagnosed without blocking the next pursuit',async()=>{
 const f=new Fixture();try{
  f.goal('oversized');f.goal('ready-after-oversized');
  const [blocked,ready]=f.store.read().pursuits;
  f.store.update(tx=>{tx.put('pursuit',{...blocked,completionCriteria:Array.from({length:30},(_,i)=>`${i} ${'x'.repeat(7000)}`)});});
  await f.runtime.tick(true);
  expect(f.runs()).toHaveLength(1);
  expect(f.runtime.journal.outstanding()?.subject).toBe(ready.id);
  expect(f.runtime.view().retry).toContainEqual(expect.objectContaining({subject:blocked.id,attempts:0,error:expect.stringContaining('exceed the Run prompt limit')}));
 }finally{f.close();}
});

test('long delivery history stays inside the Run prompt limit and retains the oldest unknown receipt selector',async()=>{
 let deliveries:DeliveryOutcome[]=[];
 const f=new Fixture({deliveryOutcomes:()=>deliveries});try{
  const pursuit=f.goal(), worker={executionId:'prior',runId:'prior-run',actor:'mind',principal:identity} as const;
  deliveries=Array.from({length:220},(_,i)=>({...deliveryOutcome(pursuit.id,worker),
   id:`delivery-${i}`,observation:'x'.repeat(24000),requestKey:`submit-${i}`,admissionId:`admission-${i}`}));
  Object.assign(deliveries[0]!,{status:'submit-unknown',withdrawn:true,receipt:null,payload:null});
  await f.runtime.tick(true);
  const prompt=String(f.runs()[0]!.args.prompt);
  expect(prompt.length).toBeLessThanOrEqual(200000);
  const data=JSON.parse(prompt.split('\nData:\n').at(-1)!);
  expect(data.continuation.deliveries).toHaveLength(deliveries.length);
  expect(data.continuation.deliveries[0]).toMatchObject({status:'submit-unknown',requestKey:'submit-0',admissionId:'admission-0'});
 }finally{f.close();}
});
