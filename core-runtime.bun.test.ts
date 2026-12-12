import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoreMindStore } from './core-store';
import { CoreMindService } from './core-service';
import { ApplicationObservations, recordObservationContradiction } from './application-observations';
import { CoreActions, type DocumentArtifact } from './core-actions';
import { CoreRuntime, RUNTIME_ACCESS } from './core-runtime';
import type { CoreCall, Target, ToolFact } from './core-execution';
import type { CoreAccess, IngestBatch, ProgressCandidate } from './core-types';
import type { VerdictInput } from './core-verification';
import { assertInterleavedSettlementConverges } from '../Chrona/packages/kernel/src/__testing__/state-machine-invariants';

const identity = { moduleId: 'mind-integration', hash: 'mind-current-version' };
const owner: CoreAccess = { subject: 'owner', role: 'owner', scopes: [{}] };
const scope = { sessionId: 'train-planning' };
const criterion = 'Give departure and arrival times supported by the original timetable, arriving before noon';
const body = 'Take the 09:00 train, arriving at 11:30 before noon. Source: the timetable supplied in the original user message.';
type Run = { runId: string; contextId: string; status: string; active: boolean; ended: boolean; args: Record<string, unknown>; items: unknown[] };

/** Bounded transport double: only Agent/directory I/O is replaced. Results survive runtime restarts. */
class AgentGateway {
  readonly db: Database;
  readonly stops: string[] = [];
  constructor(directory: string) {
    this.db = new Database(join(directory, 'test-agent.sqlite'));
    this.db.exec('CREATE TABLE runs(key TEXT PRIMARY KEY, json TEXT NOT NULL)');
  }
  runs(): Run[] { return (this.db.query('SELECT json FROM runs ORDER BY rowid').all() as { json: string }[]).map(r => JSON.parse(r.json) as Run); }
  get(id: string) { const run = this.runs().find(r => r.runId === id); if (!run) throw Error('Unknown test run'); return run; }
  save(run: Run) { this.db.query('UPDATE runs SET json=? WHERE json_extract(json,\'$.runId\')=?').run(JSON.stringify(run), run.runId); }
  finish(id: string, status = 'finished') { const run = this.get(id); run.status = status; run.active = false; run.ended = true; this.save(run); }
  result(id: string, tool: string, output: unknown, callId = tool) {
    const run = this.get(id), target = { moduleId: identity.moduleId, tool };
    expect(run.args.tools as Target[]).toContainEqual(expect.objectContaining(target));
    expect(run.active).toBe(true);
    const value: ToolFact = { ...identity, runId: id, callId, target, status: 'succeeded', outputState: 'complete', output: { json: JSON.stringify(output) } };
    run.items.push({ kind: 'tool-result', payload: { type: 'tool-result', value } });
    if (run.items.length > 50) throw Error('Fixture observation bound exceeded');
    this.save(run);
  }
  readonly call: CoreCall = async (target, args, options) => {
    if (target === 'modules.list') return { items: [{ id: identity.moduleId, name: 'mind' }], nextCursor: null };
    if (target === 'modules.tools') return { items: [], nextCursor: null };
    if (target === 'agent.run') {
      expect(options?.key).toBeTruthy();
      expect(args).not.toHaveProperty('content');
      const prior = this.db.query('SELECT json FROM runs WHERE key=?').get(options!.key!) as { json: string } | null;
      if (prior) { const run = JSON.parse(prior.json) as Run; expect(run.args).toEqual(args); return run; }
      expect(this.runs().filter(r => r.active)).toHaveLength(0);
      expect(args).toMatchObject({ lane: 'background', kind: 'conversation' });
      for (const field of ['contextId', 'model', 'profile', 'cwd']) expect(args[field]).toBeUndefined();
      const n = this.runs().length + 1;
      const run: Run = { runId: `run-${n}`, contextId: `context-${n}`, status: 'running', active: true, ended: false, args: structuredClone(args), items: [] };
      this.db.query('INSERT INTO runs(key,json) VALUES(?,?)').run(options!.key!, JSON.stringify(run));
      return run;
    }
    if (target === 'agent.read') {
      expect(args.limit).toBe(100); expect(args.waitMs).toBe(0);
      const run = this.get(String(args.runId));
      return { run, items: run.items, ended: run.ended, nextCursor: null, interactions: [] };
    }
    if (target === 'agent.stop') { const run = this.get(String(args.runId)); this.stops.push(run.runId); return { ...run, stopConfirmed: !run.active }; }
    throw Error(`Unexpected integration gateway call ${JSON.stringify(target)}`);
  };
  close() { this.db.close(); }
}

class Harness {
  readonly directory = mkdtempSync(join(tmpdir(), 'mind-runtime-integration-'));
  readonly gateway = new AgentGateway(this.directory);
  store!: CoreMindStore;
  service!: CoreMindService;
  actions!: CoreActions;
  runtime!: CoreRuntime;
  now = new Date().toISOString();
  advance(ms: number) { this.now = new Date(Date.parse(this.now) + ms).toISOString(); }
  constructor(private readonly holdPursuitWorkers = false) { this.open(); }
  private open() {
    this.store = new CoreMindStore(this.directory); this.service = new CoreMindService(this.store, { now: () => this.now });
    this.actions = new CoreActions(this.directory, this.service);
    this.runtime = new CoreRuntime(this.store, this.service, this.gateway.call, () => identity, this.actions, () => this.now,
      { blockedPursuit: () => this.holdPursuitWorkers });
  }
  restart() { this.runtime.close(); this.actions.close(); this.store.close(); this.open(); }
  cleanup() { this.runtime.close(); this.actions.close(); this.store.close(); this.gateway.close(); rmSync(this.directory, { recursive: true, force: true }); }
  ingest(text: string, complete = true) {
    const state = this.store.read(), checkpoint = state.checkpoints[0], now = this.now;
    this.service.ingest({ sourceIdentity: 'chat-source', epoch: 'epoch-1', expectedCheckpointRevision: checkpoint?.revision ?? 0,
      nextCursor: '2', scopeRevision: 1, capturedAt: now, coverage: { complete, ...(complete ? {} : { gap: 'snapshot page still missing' }) },
      events: checkpoint ? [] : [{ id: 'request', eventId: 'request', cursor: '1', object: { kind: 'message', id: 'request', revision: 1 },
        kind: 'message', actor: 'user', scope, origin: { rootId: scope.sessionId }, occurredAt: now, receivedAt: now,
        scopeRevision: 1, content: { text, truncated: false } },{id:'foreground-ended',eventId:'foreground-ended',cursor:'2',object:{kind:'execution',id:scope.sessionId,revision:1},kind:'operation',actor:'application',scope,origin:{rootId:scope.sessionId},occurredAt:now,receivedAt:now,scopeRevision:1,content:{text:JSON.stringify({foregroundActive:false,pendingCommand:false,terminalConfirmed:true}),truncated:false}}] }, RUNTIME_ACCESS);
    return this.store.read().evidence.find(e=>e.actor==='user')!.id;
  }
  get pursuit() { return this.store.read().pursuits[0]; }
  workerAccess() { return this.runtime.accessForCaller('adapter:mind', true,this.runtime.journal.outstanding()?.runId??undefined); }
  mutation(key: string) { return { actionKey: key, expectedRevision: this.pursuit.revision, expectedVisibilityRevision: this.store.read().visibilityRevision, pursuitId: this.pursuit.id }; }
  async discover() {
    const evidence = this.ingest('Please prepare a train itinerary arriving before noon. The published timetable says depart 09:00 and arrive 11:30. Remember that I prefer trains.');
    await this.runtime.tick(true);
    const understand = this.gateway.runs()[0];
    expect(understand.args.tools as Target[]).toContainEqual({ moduleId: identity.moduleId, tool: 'remember', direct: true });
    expect(understand.args.tools as Target[]).not.toContainEqual(expect.objectContaining({ moduleId: identity.moduleId, tool: 'action' }));
    const access = this.workerAccess();
    expect(access.execution?.runRef).toBe(understand.runId);
    const remembered = this.runtime.admission.enqueue('remember', { actionKey: 'request:preference', expectedRevision: 0, expectedVisibilityRevision: this.store.read().visibilityRevision,
      kind: 'preference', value: 'Prefers trains', scope, explicitness: 'explicit', supportingRefs: [evidence] }, access, this.now);
    this.gateway.result(understand.runId, 'remember', remembered);
    // Both candidates cite the original source; pending memory is not an active understanding dependency.
    const pursued = this.runtime.admission.enqueue('pursue', { actionKey: 'request:itinerary', expectedRevision: 0, expectedVisibilityRevision: this.store.read().visibilityRevision,
      semanticKey: 'train-before-noon', goal: 'Prepare a useful train itinerary arriving before noon', completionCriteria: [criterion], scope,
      reason: 'explicit-goal', evidenceRefs: [evidence] }, access, new Date(Date.parse(this.now) + 1).toISOString());
    this.gateway.result(understand.runId, 'pursue', pursued);
    expect(this.store.read().understandings).toEqual([]); expect(this.store.read().pursuits).toEqual([]);
    await this.runtime.tick(true);
    expect(this.gateway.runs()).toHaveLength(1); expect(this.runtime.admission.outstanding()).toBeUndefined();
    this.gateway.finish(understand.runId); await this.runtime.tick(true);
    const accepted = new Set<string>();
    const requests = [remembered, pursued];
    for (let n = 0; n < requests.length; n++) {
      if (!this.runtime.admission.outstanding()) await this.runtime.tick(true);
      for (const request of requests.filter(request => !accepted.has(request.requestId)))
        expect(this.runtime.admission.view(request.requestId).status).toBe('pending');
      const verifier = this.runtime.admission.outstanding()!;
      expect(verifier).toBeDefined(); expect(verifier.runId).toBeTruthy();
      expect(requests.map(request => request.requestId)).toContain(verifier.subject);
      expect(accepted.has(verifier.subject)).toBe(false);
      expect(verifier.tools).toEqual([{ moduleId: identity.moduleId, tool: 'admission-verdict', direct: true }]);
      const runs = this.gateway.runs();
      expect(runs).toHaveLength(2 + n);
      expect(new Set(runs.map(run => run.runId)).size).toBe(runs.length);
      expect(new Set(runs.map(run => run.contextId)).size).toBe(runs.length);
      const request = this.runtime.admission.view(verifier.subject);
      expect(request.status).toBe('pending');
      const receipt = this.runtime.admission.verdict({ requestId: request.requestId, candidateDigest: request.candidateDigest,
        targetDigest: request.targetDigest, sourceDigest: request.sourceDigest, decision: 'accepted',
        reason: request.operation === 'remember' ? 'The user explicitly asks to remember their preference for trains.'
          : 'The user requests an itinerary before noon and supplies the 09:00–11:30 timetable.' }, { ...identity, runId: verifier.runId! });
      this.gateway.result(verifier.runId!, 'admission-verdict', receipt);
      await this.runtime.tick(true); await this.runtime.tick(true);
      // A selected accepted result is still pending until its actual verifier is terminal.
      expect(this.runtime.admission.view(request.requestId).status).toBe('pending');
      expect(this.store.read().understandings).toHaveLength(accepted.has(remembered.requestId) ? 1 : 0);
      expect(this.store.read().pursuits).toHaveLength(accepted.has(pursued.requestId) ? 1 : 0);
      expect(this.pursuit?.currentActor).toBeUndefined();
      expect(this.store.read().actions).toEqual([]);
      expect(this.runtime.journal.outstanding()).toBeUndefined();
      expect(this.gateway.runs()).toHaveLength(2 + n);
      if (n === 0) this.store.update(tx => tx.setMeta({ ...tx.meta(), visibilityRevision: tx.meta().visibilityRevision + 1 }));
      this.gateway.finish(verifier.runId!); await this.runtime.tick(true);
      expect(this.runtime.admission.view(request.requestId).status).toBe('applied');
      accepted.add(request.requestId);
    }
    expect(this.runtime.admission.pending()).toEqual([]);
    expect(requests.map(request => this.runtime.admission.view(request.requestId).status)).toEqual(['applied', 'applied']);
    const worker = this.gateway.runs()[3];
    expect(this.gateway.runs()).toHaveLength(4);
    expect(worker).toBeDefined(); expect(this.pursuit.currentActor?.runRef).toBe(worker.runId);
    expect(new Set(this.gateway.runs().map(run => run.contextId)).size).toBe(4);
    expect(this.actions.list(this.pursuit.id)).toEqual([]);
    expect(() => this.actions.create({ ...this.mutation('discovery-run-document'), target: 'document', arguments: {},
      document: { title: 'Original discovery run', body } }, access)).toThrow('responsibility');
    return { evidence, worker };
  }
  produce(worker: Run, key = 'itinerary', documentBody = body, expectedVisibilityRevision = this.store.read().visibilityRevision): { document: DocumentArtifact; candidate: ProgressCandidate } {
    const document = this.actions.create({ ...this.mutation(`${key}:document`), expectedVisibilityRevision, target: 'document', arguments: {}, document: { title: 'Train itinerary', body: documentBody } }, this.workerAccess());
    this.gateway.result(worker.runId, 'action', document, `create-${key}`);
    const progress = this.service.progress({ ...this.mutation(`${key}:progress`), expectedVisibilityRevision, summary: 'Itinerary ready for independent review',
      artifactRefs: [document.ref], originalReceiptRef: `create-${key}`, evidenceRefs: this.pursuit.evidenceRefs, desiredStatus: 'done' }, this.workerAccess());
    this.gateway.result(worker.runId, 'progress', progress);
    return { document, candidate: progress.value! };
  }
  verdict(document: DocumentArtifact, candidate: ProgressCandidate, decision: VerdictInput['decision'] = 'accepted') {
    const verifier = this.runtime.verification.outstanding()!;
    const input: VerdictInput = { requestId: verifier.id, candidateRef: candidate.receipt, artifacts: [{ ref: document.ref, digest: document.digest }], decision,
      observations: [{ criterion, satisfied: decision === 'accepted', observation: decision === 'accepted'
        ? 'The itinerary gives 09:00 departure and 11:30 arrival, matches the source timetable, and arrives before noon.'
        : 'The proposed itinerary needs another check against the current timetable before it is useful.', artifactRefs: [document.ref],
      ...(decision === 'accepted' ? { excerpt: 'Take the 09:00 train, arriving at 11:30 before noon.' } : {}) }] };
    return this.runtime.verdict(input, {...identity,runId:verifier.runId!});
  }
}

test('QQ evidence can update its investigation and open separate reporting work through Mind admission', async () => {
  const f = new Harness(true);
  try {
    const caller = { module: 'qq', moduleId: 'qq-observations-source', hash: 'qq-version' };
    const pointId = 'qq.execution_failed';
    const observations = new ApplicationObservations(f.store, f.service, () => Date.parse(f.now));
    observations.register(caller.moduleId, caller.hash, { schema: 1, points: [{ id: pointId, operation: 'QQ message execution',
      trigger: 'Confirmed failure', source: 'index.ts', symbol: 'finish', windowMs: 60_000, maxCount: 1000,
      fields: ['pointId', 'eventId', 'count', 'firstAt', 'lastAt'] }] });
    const report = (id: string) => ({ pointId, eventId: `f${id.repeat(64)}`, count: 1, firstAt: f.now, lastAt: f.now });
    const first = report('1'), second = report('2');
    expect(observations.receive(caller, first)).toMatchObject({ accepted: true });
    const firstEvidence = f.store.read().evidence.find(e => e.eventId === first.eventId)!;
    const mutation = { expectedVisibilityRevision: f.store.read().visibilityRevision, scope: {}, reason: 'improvement' as const };
    const existing = f.service.pursue({ ...mutation, actionKey: 'existing-qq-investigation', expectedRevision: 0,
      semanticKey: 'qq-confirmed-failure', goal: 'Investigate confirmed QQ execution failures',
      completionCriteria: ['Identify the failure from the actual execution result'], evidenceRefs: [firstEvidence.id] }, owner).value!;
    expect(observations.receive(caller, second)).toMatchObject({ accepted: true });
    for (let i = 0; i < 3; i++) {
      expect(observations.receive(caller, { ...second, page: 'private-observation-fixture' })).toMatchObject({ error: { message: 'invalid_fields' } });
    }
    const evidence = f.store.read().evidence;
    const followUp = evidence.find(e => e.eventId === second.eventId)!;
    const rule = evidence.find(e => e.eventId.startsWith('observation-rule:'))!;
    await f.runtime.tick(true);
    const run = f.gateway.runs()[0]!;
    expect(run.args.prompt).toContain(existing.id);
    expect(run.args.prompt).toContain(followUp.id);
    expect(run.args.prompt).toContain(rule.id);
    expect(run.args.prompt).not.toContain('private-observation-fixture');
    const access = f.workerAccess();
    const update = f.runtime.admission.enqueue('pursue', { ...mutation, id: existing.id, actionKey: 'attach-qq-repeat',
      expectedRevision: existing.revision, semanticKey: 'qq-confirmed-failure', goal: existing.goal,
      completionCriteria: existing.completionCriteria, evidenceRefs: [followUp.id] }, access);
    const quality = f.runtime.admission.enqueue('pursue', { ...mutation, actionKey: 'investigate-qq-reporting',
      expectedRevision: 0, semanticKey: 'qq-invalid-observations', goal: 'Investigate invalid QQ observation reports',
      completionCriteria: ['Find why the reporter exceeds its field contract'], evidenceRefs: [rule.id] }, access);
    f.gateway.result(run.runId, 'pursue', update, 'update');
    f.gateway.result(run.runId, 'pursue', quality, 'quality');
    f.gateway.finish(run.runId);
    await f.runtime.tick(true);
    const verifier = f.runtime.admission.outstanding()!;
    const request = f.runtime.admission.view(update.requestId);
    expect(verifier.subject).toBe(update.requestId);
    const verdict = f.runtime.admission.verdict({ requestId: update.requestId, candidateDigest: request.candidateDigest,
      targetDigest: request.targetDigest, sourceDigest: request.sourceDigest, decision: 'accepted',
      reason: 'The second confirmed QQ failure supports the same existing investigation.' }, { ...identity, runId: verifier.runId! });
    f.gateway.result(verifier.runId!, 'admission-verdict', verdict);
    f.gateway.finish(verifier.runId!);
    await f.runtime.tick(true);
    const pursuits = f.store.read().pursuits;
    expect(pursuits).toHaveLength(2);
    expect(pursuits.find(p => p.id === existing.id)?.evidenceRefs).toEqual([firstEvidence.id, followUp.id]);
    expect(pursuits.find(p => p.id !== existing.id)?.evidenceRefs).toEqual([rule.id]);
    const runsBefore = f.gateway.runs().length;
    for (const report of [first, second]) {
      expect(recordObservationContradiction(f.store, f.service, caller, { executionObservationId: report.eventId,
        execution: { state: 'finished', active: false, terminalConfirmed: true } })).toMatchObject({ accepted: true });
    }
    await f.runtime.tick(true);
    const later = f.gateway.runs().at(-1)!;
    expect(f.gateway.runs()).toHaveLength(runsBefore + 1);
    expect(later.args.prompt).toContain('multiple independently contradicted first reports');
    for (const correction of f.store.read().evidence.filter(e => e.kind === 'result')) {
      expect(later.args.prompt).toContain(correction.id);
    }
  } finally { f.cleanup(); }
});

test('ingested evidence becomes understanding and a pursuit; bound actual work completes only after a separate terminal verifier reads and accepts the artifact', async () => {
  const f = new Harness(); try {
    const { evidence, worker } = await f.discover();
    expect(f.store.read().understandings[0]).toMatchObject({ value: 'Prefers trains', supportingRefs: [evidence], status: 'active' });
    const visibility = f.store.read().visibilityRevision;
    f.store.update(tx => tx.setMeta({ ...tx.meta(), visibilityRevision: visibility + 1 }));
    const { document, candidate } = f.produce(worker, 'itinerary', body, visibility);
    expect(f.actions.read(document.ref).body).toBe(body);
    await f.runtime.tick(true);
    expect(f.pursuit.status).toBe('active'); expect(f.runtime.verification.outstanding()).toBeUndefined(); expect(f.gateway.runs()).toHaveLength(4);
    f.restart(); await f.runtime.tick(true);
    expect(f.gateway.runs()).toHaveLength(4); expect(f.pursuit.currentActor?.runRef).toBe(worker.runId);
    f.gateway.finish(worker.runId); await f.runtime.tick(true);
    const verifier = f.runtime.verification.outstanding()!;
    expect(verifier.runId).not.toBe(worker.runId); expect(verifier.contextId).not.toBe(worker.contextId);
    expect(verifier.tools).toEqual(['verdict'].map(tool => ({ moduleId: identity.moduleId, tool, direct: true })));
    expect(f.pursuit.status).toBe('active'); expect(f.pursuit.currentActor?.runRef).toBe(worker.runId);
    f.restart();
    const read = f.actions.read(document.ref);
    expect(read.body).toBe(body);
    const receipt = f.verdict(document, candidate); f.gateway.result(verifier.runId!, 'verdict', receipt);
    await f.runtime.tick(true); expect(f.pursuit.status).toBe('active'); expect(f.pursuit.verification).toBeUndefined();
    f.gateway.finish(verifier.runId!); await f.runtime.tick(true);
    expect(f.runtime.lastError).toBeNull(); expect(f.pursuit.status).toBe('done'); expect(f.pursuit.currentActor).toBeUndefined();
    expect(f.pursuit.artifactRefs).toEqual([document.ref]); expect(f.store.read().candidates[0].state).toBe('applied');
    expect(f.pursuit.verification?.method).toContain(`run=${verifier.runId}`);
    f.restart(); await f.runtime.tick(true); expect(f.pursuit.status).toBe('done'); expect(f.gateway.runs()).toHaveLength(5);
  } finally { f.cleanup(); }
});

test('an invalidated proposal leaves the source available for a fresh understanding run after restart', async () => {
  const f = new Harness(); try {
    const evidenceId = f.ingest('Please remember that I prefer trains.');
    await f.runtime.tick(true);
    const original = f.gateway.runs()[0];
    const proposal = f.runtime.admission.enqueue('remember', { actionKey: 'old-preference', expectedRevision: 0,
      expectedVisibilityRevision: 0, kind: 'preference', value: 'Prefers trains', scope,
      explicitness: 'explicit', supportingRefs: [evidenceId] }, f.workerAccess());
    f.gateway.result(original.runId, 'remember', proposal);
    f.gateway.finish(original.runId);
    await f.runtime.tick(true);
    const verifier = f.runtime.admission.outstanding()!;
    expect(verifier.subject).toBe(proposal.requestId);
    f.store.update(tx => {
      const evidence = tx.get('evidence', evidenceId)!;
      evidence.content = { text: 'Please remember that I prefer buses.', truncated: false };
      tx.put('evidence', evidence);
    });
    f.runtime.cleanupWithdrawn();
    f.restart();
    f.gateway.finish(verifier.runId!, 'cancelled');
    await f.runtime.tick(true);
    expect(f.runtime.admission.view(proposal.requestId).status).toBe('invalidated');
    expect(f.store.read().understandings).toEqual([]);
    expect(f.gateway.runs()).toHaveLength(3);
    expect(f.gateway.runs().at(-1)!.args.prompt).toContain('I prefer buses');
  } finally { f.cleanup(); }
});

test('ordinary conversation settles a durable no-op watermark without creating understanding, pursuit or artifacts', async () => {
  const f = new Harness(); try {
    f.ingest('What is 2 + 2?');
    f.store.update(tx => tx.put('checkpoint', { id: 'other', sourceIdentity: 'other', epoch: '1', revision: 1,
      scopeRevision: 1, cursor: '0', coverage: { complete: false }, capturedAt: f.now }));
    await f.runtime.tick(true);
    const run = f.gateway.runs()[0]; expect(String(run.args.prompt)).toContain('What is 2 + 2?');
    f.gateway.finish(run.runId); await f.runtime.tick(true); f.restart(); await f.runtime.tick(true);
    const state = f.store.read(); expect(state.understandings).toEqual([]); expect(state.pursuits).toEqual([]); expect(state.actions).toEqual([]);
    expect(state.candidates).toEqual([]); expect(f.gateway.runs()).toHaveLength(1); expect(f.runtime.view().phase).toBe('idle');
  } finally { f.cleanup(); }
});

test('[MIND-046] Chat waits 20 minutes from the latest turn, includes its resolution and ignores a 24-hour backlog', async () => {
  const f = new Harness();
  try {
    const at = (ms: number) => new Date(Date.parse(f.now) + ms).toISOString();
    const event = (id: string, rootId: string, cursor: string, text: string, occurredAt: string,
      actor: 'user' | 'assistant' | 'application' = 'user'): IngestBatch['events'][number] => ({
      id, eventId: id, cursor, sourceKind: 'chat', object: { kind: actor === 'application' ? 'execution' : 'message', id, revision: 1 },
      kind: actor === 'application' ? 'operation' : actor === 'assistant' ? 'result' : 'message', actor,
      scope: {}, origin: { rootId }, occurredAt, receivedAt: f.now, scopeRevision: 1, content: { text, truncated: false },
    });
    const ended = JSON.stringify({ foregroundActive: false, pendingCommand: false, terminalConfirmed: true });
    const ingest = (events: IngestBatch['events']) => f.service.ingest({ sourceIdentity: 'chat-source', epoch: 'epoch-1',
      expectedCheckpointRevision: f.store.read().checkpoints[0]?.revision ?? 0, nextCursor: events.at(-1)!.cursor,
      scopeRevision: 1, capturedAt: f.now, coverage: { complete: true }, events }, RUNTIME_ACCESS);
    ingest([event('old', 'old-chat', '1', 'A still unresolved request from before the outage', at(-86_400_001)),
      event('old-end', 'old-chat', '2', ended, at(-86_400_001), 'application')]);
    await f.runtime.tick(true);
    expect(f.gateway.runs()).toEqual([]);

    ingest([event('request', 'recent-chat', '3', 'Chrona exports empty receipts', f.now),
      event('first-end', 'recent-chat', '4', ended, f.now, 'application')]);
    f.advance(19 * 60_000);
    ingest([event('fixed', 'recent-chat', '5', 'The export now includes every receipt. This is resolved.', f.now, 'assistant'),
      event('second-end', 'recent-chat', '6', ended, f.now, 'application')]);
    f.advance(20 * 60_000 - 1);
    await f.runtime.tick(true);
    expect(f.gateway.runs()).toEqual([]);
    f.restart(); f.advance(1);
    await f.runtime.tick(true);
    const [run] = f.gateway.runs();
    const data = JSON.parse(String(run.args.prompt).split('Context/data:\n')[1]!);
    expect(data.evidence.map((item: { eventId: string }) => item.eventId)).toEqual(['request', 'fixed']);
    f.gateway.finish(run.runId); await f.runtime.tick(true);
    expect(f.store.read().pursuits).toEqual([]);
    expect(f.gateway.runs()).toHaveLength(1);

    f.advance(1000);
    ingest([event('details', 'recent-chat', '7', 'Show the export example', f.now),
      event('sample', 'recent-chat', '8', 'long example: ' + 'abc,'.repeat(1500), f.now, 'assistant'),
      event('change', 'recent-chat', '9', 'Please change the export column order', f.now),
      event('answer', 'recent-chat', '10', 'Which columns?', f.now, 'assistant'),
      event('third-end', 'recent-chat', '11', ended, f.now, 'application')]);
    f.advance(20 * 60_000);
    await f.runtime.tick(true);
    f.gateway.finish(f.gateway.runs()[1]!.runId);
    await f.runtime.tick(true);
    f.restart(); f.advance(1000);
    ingest([event('cancel', 'recent-chat', '12', 'Never mind, leave it unchanged.', f.now),
      event('ack', 'recent-chat', '13', 'Cancelled.', f.now, 'assistant'),
      event('last-end', 'recent-chat', '14', ended, f.now, 'application')]);
    f.advance(20 * 60_000);
    await f.runtime.tick(true);
    const last = f.gateway.runs()[2]!;
    const prompt = String(last.args.prompt);
    expect(prompt.length).toBeLessThan(13_000);
    const { evidence: turns, firstPendingId, capabilities } = JSON.parse(prompt.split('Context/data:\n')[1]!);
    expect(firstPendingId).toBe(turns[2].id);
    expect(capabilities.discovery).not.toContain('mind.applications');
    expect(turns.map((item: { eventId: string }) => item.eventId)).toEqual(['change', 'answer', 'cancel', 'ack']);
    expect(prompt).not.toContain('long example:');
    expect(prompt).not.toContain('QQ request-status');
    f.gateway.finish(last.runId); await f.runtime.tick(true); f.restart(); await f.runtime.tick(true);
    expect(f.gateway.runs()).toHaveLength(3);
  } finally { f.cleanup(); }
});

test('understand sends each conversation turn once as new evidence and keeps supporting context references', async () => {
  const f = new Harness(); try {
    const firstUser = f.ingest('Please remember that I prefer trains.');
    const original = f.store.read().evidence.find(e => e.id === firstUser)!;
    const firstReply = { ...original, id: 'first-reply', eventId: 'first-reply', actor: 'assistant' as const, kind: 'result' as const,
      object: { ...original.object, id: 'first-reply' }, content: { text: 'I will remember your preference.', truncated: false } };
    const firstOperation = { ...original, id: 'first-operation', eventId: 'first-operation', actor: 'application' as const, kind: 'operation' as const,
      object: { kind: 'operation' as const, id: 'first-operation', revision: 1 } };
    f.store.update(tx => { tx.put('evidence', firstReply); tx.put('evidence', firstOperation); });
    const memory = f.service.remember({ actionKey: 'train-preference', expectedRevision: 0,
      expectedVisibilityRevision: f.store.read().visibilityRevision, kind: 'preference', value: 'Prefers trains', scope,
      explicitness: 'explicit', supportingRefs: [firstUser] }, owner).value!;
    const promptData = (run: Run) => JSON.parse(String(run.args.prompt).split('Context/data:\n')[1]) as {
      evidence: { id: string }[]; context: { evidence: { id: string }[]; understandings: { id: string }[] };
    };
    await f.runtime.tick(true);
    const first = f.gateway.runs()[0];
    const data = promptData(first);
    expect(data.evidence.map(e => e.id).sort()).toEqual([firstUser, firstReply.id, firstOperation.id].sort());
    expect(data.context.understandings.map(u => u.id)).toContain(memory.id);
    expect(data.context.evidence).toEqual([]);
    expect(f.runtime.journal.outstanding()?.contextRefs?.evidence).toContain(firstUser);
    f.gateway.finish(first.runId); await f.runtime.tick(true); f.restart();

    const secondUser = { ...original, id: 'second-user', eventId: 'second-user', object: { ...original.object, id: 'second-user' },
      content: { text: 'What time does the train leave?', truncated: false } };
    const secondReply = { ...firstReply, id: 'second-reply', eventId: 'second-reply', object: { ...firstReply.object, id: 'second-reply' },
      content: { text: 'The train leaves at 09:00.', truncated: false } };
    f.store.update(tx => { tx.put('evidence', secondUser); tx.put('evidence', secondReply); });
    await f.runtime.tick(true);
    expect(f.gateway.runs()).toHaveLength(2);
    const next = promptData(f.gateway.runs()[1]);
    expect(next.evidence.map(e => e.id)).toEqual([secondUser.id, secondReply.id]);
    expect(next.context.evidence.map(e => e.id)).toEqual([firstUser]);
  } finally { f.cleanup(); }
});

test('overlapping conversations retain evidence deferred until their foreground ends, including after restart', async () => {
  const f = new Harness(); try {
    f.ingest('A completed ordinary question');
    const state = f.store.read(), original = state.evidence.find(e => e.actor === 'user')!;
    const deferred = { ...original, id: 'deferred-user', eventId: 'deferred-user', object: { kind: 'message', id: 'deferred-user', revision: 1 },
      scope: { sessionId: 'overlapping-chat' }, origin: { rootId: 'overlapping-chat' },
      content: { text: 'Prepare the unfinished overlapping request', truncated: false } };
    const execution = { ...deferred, id: 'deferred-execution', eventId: 'deferred-execution', actor: 'application' as const, kind: 'operation' as const,
      object: { kind: 'execution', id: 'overlapping-chat', revision: 1 },
      content: { text: JSON.stringify({foregroundActive:true,pendingCommand:false,terminalConfirmed:false}), truncated: false } };
    f.store.update(tx => { tx.put('evidence', deferred); tx.put('evidence', execution); });
    await f.runtime.tick(true);
    const first = f.gateway.runs()[0]; expect(String(first.args.prompt)).not.toContain(deferred.content.text);
    f.gateway.finish(first.runId); await f.runtime.tick(true); f.restart();
    f.store.update(tx => tx.put('evidence', { ...execution, revision: 2,
      content: { text: JSON.stringify({foregroundActive:false,pendingCommand:false,terminalConfirmed:true}), truncated:false } }));
    await f.runtime.tick(true);
    expect(f.gateway.runs()).toHaveLength(2);
    const second = f.gateway.runs()[1]; expect(String(second.args.prompt)).toContain(deferred.content.text);
    f.gateway.finish(second.runId); await f.runtime.tick(true); f.restart(); await f.runtime.tick(true);
    expect(f.gateway.runs()).toHaveLength(2);
    expect(f.store.read().pursuits).toEqual([]);
  } finally { f.cleanup(); }
});

test('document action cannot run before bound pursuit responsibility or under a different caller', async () => {
  const f = new Harness(); try {
    const { worker } = await f.discover();
    const input = { ...f.mutation('unauthorized-document'), target: 'document', arguments: {}, document: { title: 'Unauthorized', body } };
    expect(() => f.actions.create(input, f.runtime.accessForCaller('other-application', false))).toThrow('responsibility');
    expect(() => f.actions.create(input, { ...RUNTIME_ACCESS, execution: { actor: 'mind', runRef: 'other-run' } })).toThrow('responsibility');
    expect(f.actions.list(f.pursuit.id)).toEqual([]);
    expect(f.workerAccess().execution?.runRef).toBe(worker.runId);
    f.produce(worker); expect(f.actions.list(f.pursuit.id)).toHaveLength(1);
  } finally { f.cleanup(); }
});

for (const withdrawal of ['pause', 'forget'] as const) test(`${withdrawal} while a worker has a done candidate prevents completion and waits for confirmed termination`, async () => {
  const f = new Harness(); try {
    const { evidence, worker } = await f.discover(); const { document } = f.produce(worker);
    if (withdrawal === 'pause') f.service.control({ actionKey: 'owner:pause', expectedVisibilityRevision: f.store.read().visibilityRevision,
      kind: 'pursuit', id: f.pursuit.id, expectedRevision: f.pursuit.revision, operation: 'pause' }, owner);
    else f.service.forget({ actionKey: 'owner:forget', expectedVisibilityRevision: f.store.read().visibilityRevision, target: { kind: 'evidence', id: evidence } }, owner);
    await f.runtime.tick(true);
    expect(f.gateway.stops).toContain(worker.runId); expect(f.runtime.journal.outstanding()?.stopConfirmed).toBe(false);
    expect(f.pursuit.status).not.toBe('done'); expect(f.pursuit.currentActor?.runRef).toBe(worker.runId);
    expect(() => f.actions.create({ ...f.mutation('late-action'), target: 'document', arguments: {}, document: { title: 'Late', body } }, f.workerAccess())).toThrow();
    f.restart(); await f.runtime.tick(true); expect(f.gateway.runs()).toHaveLength(4);
    f.gateway.finish(worker.runId, 'cancelled'); await f.runtime.tick(true);
    expect(f.pursuit.status).not.toBe('done'); expect(f.pursuit.verification).toBeUndefined(); expect(f.runtime.verification.outstanding()).toBeUndefined();
    expect(f.pursuit.currentActor).toBeUndefined(); expect(f.runtime.journal.outstanding()).toBeUndefined(); expect(f.gateway.runs()).toHaveLength(4);
    if (withdrawal === 'pause') expect(f.actions.read(document.ref).body).toBe(body);
  } finally { f.cleanup(); }
});

test('failed work is recorded as failed and cannot immediately redispatch the same unchanged pursuit, including after restart', async () => {
  const f = new Harness(); try {
    const { worker } = await f.discover(); f.gateway.finish(worker.runId, 'failed'); await f.runtime.tick(true);
    expect(f.runtime.journal.all().find(e => e.runId === worker.runId)?.status).toBe('failed');
    expect(f.pursuit.status).not.toBe('done'); expect(f.pursuit.currentActor).toBeUndefined();
    for (let n = 0; n < 3; n++) await f.runtime.tick(true);
    f.restart(); await f.runtime.tick(true); expect(f.gateway.runs()).toHaveLength(4); expect(f.runtime.verification.outstanding()).toBeUndefined();
  } finally { f.cleanup(); }
});

test('incomplete source coverage blocks both understanding and pursuit dispatch until ingestion commits complete coverage', async () => {
  const f = new Harness(); try {
    const evidence = f.ingest('Prepare the train itinerary from 09:00 to 11:30.', true);
    // The owner records an existing pursuit; it must obey a later coverage loss as well as new understanding.
    f.service.pursue({ actionKey: 'explicit-source-goal', expectedVisibilityRevision: f.store.read().visibilityRevision, expectedRevision: 0,
      semanticKey: 'train-before-noon', goal: 'Prepare train itinerary', completionCriteria: [criterion], scope, reason: 'explicit-goal', evidenceRefs: [evidence] }, owner);
    expect(f.pursuit.currentActor).toBeUndefined(); expect(f.actions.list(f.pursuit.id)).toEqual([]);
    expect(() => f.actions.create({ ...f.mutation('pre-claim-document'), target: 'document', arguments: {},
      document: { title: 'Too early', body } }, f.workerAccess())).toThrow('responsibility');
    f.store.update(tx=>{const cp=tx.list('checkpoint')[0]!;tx.put('checkpoint',{...cp,revision:cp.revision+1,coverage:{complete:false,gap:'retention_gap'}});});
    await f.runtime.tick(true); expect(f.gateway.runs()).toEqual([]);
    f.restart(); await f.runtime.tick(true); expect(f.gateway.runs()).toEqual([]); expect(f.pursuit.currentActor).toBeUndefined();
    f.ingest('', true); await f.runtime.tick(true);
    expect(f.gateway.runs()).toHaveLength(1); expect(f.pursuit.currentActor?.runRef).toBe(f.gateway.runs()[0].runId);
  } finally { f.cleanup(); }
});

for (const decision of ['needs-work', 'rejected'] as const) test(`independent ${decision} resumes the same goal with concrete repair context and completes only after a new accepted result`, async () => {
  const f = new Harness(); try {
    const { worker } = await f.discover(); const { document, candidate } = f.produce(worker);
    f.gateway.finish(worker.runId); await f.runtime.tick(true);
    const verifier = f.runtime.verification.outstanding()!;
    f.gateway.result(verifier.runId!, 'verdict', f.verdict(document, candidate, decision));
    f.gateway.finish(verifier.runId!); await f.runtime.tick(true);
    expect(f.pursuit.status).not.toBe('done'); expect(f.runtime.lastError).toBeNull(); expect(f.pursuit.currentActor).toBeUndefined();
    const originalGoal = f.pursuit.goal, originalId = f.pursuit.id;
    f.restart(); f.advance(59999); await f.runtime.tick(true); expect(f.runtime.lastError).toBeNull(); expect(f.gateway.runs()).toHaveLength(5);
    f.advance(1); await f.runtime.tick(true); expect(f.gateway.runs()).toHaveLength(6);
    const repair = f.gateway.runs()[5], prompt = String(repair.args.prompt);
    expect(repair.contextId).not.toBe(worker.contextId); expect(f.pursuit.id).toBe(originalId); expect(f.pursuit.goal).toBe(originalGoal);
    expect(prompt).toContain(`Independent verification ${decision}`); expect(prompt).toContain('needs another check against the current timetable');
    expect(prompt).toContain(document.ref); expect(prompt).toContain(body); expect(prompt).toContain('Itinerary ready for independent review');
    expect(f.pursuit.status).not.toBe('done');
    const repaired = f.produce(repair, 'repaired-itinerary', `${body}\nRechecked against the original timetable: 09:00 departure and 11:30 arrival.`);
    expect(repaired.document.digest).not.toBe(document.digest); f.gateway.finish(repair.runId); await f.runtime.tick(true);
    const secondVerifier = f.runtime.verification.outstanding()!;
    expect(secondVerifier.runId).not.toBe(verifier.runId); expect(secondVerifier.runId).not.toBe(repair.runId);
    f.gateway.result(secondVerifier.runId!, 'verdict', f.verdict(repaired.document, repaired.candidate));
    f.gateway.finish(secondVerifier.runId!); await f.runtime.tick(true);
    expect(f.pursuit.status).toBe('done'); expect(f.pursuit.artifactRefs).toEqual([repaired.document.ref]); expect(f.pursuit.currentActor).toBeUndefined();
    f.restart(); f.advance(86400000); await f.runtime.tick(true); expect(f.gateway.runs()).toHaveLength(7);
  } finally { f.cleanup(); }
});

test('a failed independent verifier cannot establish completion even with a persisted accepted verdict', async () => {
  const f = new Harness(); try {
    const { worker } = await f.discover(); const { document, candidate } = f.produce(worker);
    f.gateway.finish(worker.runId); await f.runtime.tick(true);
    const verifier = f.runtime.verification.outstanding()!;
    const receipt = f.verdict(document, candidate);
    f.gateway.result(verifier.runId!, 'verdict', receipt);
    f.gateway.finish(verifier.runId!, 'failed'); await f.runtime.tick(true);
    expect(f.pursuit.status).not.toBe('done');
    expect(f.pursuit.verification).toBeUndefined();
    expect(f.runtime.lastError).toBeNull();
    expect(f.pursuit.currentActor).toBeUndefined();
  } finally { f.cleanup(); }
});

for (const missing of ['selected-verdict-result'] as const) test(`a terminal verifier missing ${missing} cannot complete from a submitted verdict alone`, async () => {
  const f = new Harness(); try {
    const { worker } = await f.discover(); const { document, candidate } = f.produce(worker);
    f.gateway.finish(worker.runId); await f.runtime.tick(true);
    const verifier = f.runtime.verification.outstanding()!;

    const receipt = f.verdict(document, candidate);
    if (missing !== 'selected-verdict-result') f.gateway.result(verifier.runId!, 'verdict', receipt);
    f.gateway.finish(verifier.runId!); await f.runtime.tick(true);
    expect(f.store.read().candidates.find(c=>c.id===candidate.id)?.state).toBe('rejected');
    expect(f.pursuit.waitReason).toContain('unverified');
    expect(f.pursuit.status).not.toBe('done'); expect(f.pursuit.verification).toBeUndefined();
    expect(f.store.read().candidates[0].state).not.toBe('applied');
    expect(f.runtime.lastError).toBeNull(); expect(f.pursuit.currentActor).toBeUndefined();
    f.restart(); await f.runtime.tick(true); expect(f.gateway.runs()).toHaveLength(5);
  } finally { f.cleanup(); }
});

for (const completed of [false, true]) test(`background understanding sees authorized ${completed ? 'completed' : 'paused'} scoped history without broadening public context or reviving forgotten history`, async () => {
  const f = new Harness();
  try {
    const evidence = f.ingest('For the earlier trip, only count paid tickets and list pending tickets separately.');
    await f.runtime.tick(true);
    f.gateway.finish(f.gateway.runs()[0].runId);
    await f.runtime.tick(true);
    const understanding = f.service.remember({ actionKey: 'scoped-policy', expectedRevision: 0,
      expectedVisibilityRevision: f.store.read().visibilityRevision, kind: 'preference', value: 'Only paid tickets count; pending tickets are separate',
      scope, explicitness: 'explicit', supportingRefs: [evidence] }, owner).value!;
    const pursuit = f.service.pursue({ actionKey: 'scoped-goal', expectedRevision: 0,
      expectedVisibilityRevision: f.store.read().visibilityRevision, semanticKey: 'earlier-trip', goal: 'Reconcile the earlier trip tickets',
      completionCriteria: ['Useful ticket totals'], scope, reason: 'explicit-goal', evidenceRefs: [evidence] }, owner).value!;
    f.service.control({ actionKey: 'hold-earlier', expectedRevision: pursuit.revision,
      expectedVisibilityRevision: f.store.read().visibilityRevision, kind: 'pursuit', id: pursuit.id, operation: 'pause' }, owner);
    // Context-only fixture: completion semantics are covered by the full worker/verifier tests above.
    if (completed) f.store.update(tx => { const p = tx.get('pursuit', pursuit.id)!; p.status = 'done'; p.paused = false; tx.put('pursuit', p); });
    const checkpoint = f.store.read().checkpoints[0], now = new Date().toISOString();
    f.service.ingest({ sourceIdentity: 'chat-source', epoch: 'epoch-1', expectedCheckpointRevision: checkpoint.revision,
      nextCursor: '4', scopeRevision: 1, capturedAt: now, coverage: { complete: true }, events: [
        { id: 'continue', eventId: 'continue', cursor: '3', object: { kind: 'message', id: 'continue', revision: 1 }, kind: 'message', actor: 'user', scope: {},
          origin: { rootId: 'another-session' }, occurredAt: now, receivedAt: now, scopeRevision: 1, content: { text: 'Continue that trip accounting with the earlier rules.', truncated: false } },
        { id: 'continue-ended', eventId: 'continue-ended', cursor: '4', object: { kind: 'execution', id: 'another-session', revision: 1 }, kind: 'operation', actor: 'application', scope: {},
          origin: { rootId: 'another-session' }, occurredAt: now, receivedAt: now, scopeRevision: 1, content: { text: JSON.stringify({ foregroundActive: false, pendingCommand: false, terminalConfirmed: true }), truncated: false } },
      ] }, RUNTIME_ACCESS);
    expect(f.service.context({ scope: {} }, owner).understandings).toHaveLength(0);
    expect(f.service.context({ scope: {} }, owner).pursuits).toHaveLength(0);
    await f.runtime.tick(true);
    const first = f.gateway.runs().at(-1)!;
    const context = JSON.parse(String(first.args.prompt).split('Context/data:\n')[1]).context;
    expect(context.understandings.map((u: { id: string }) => u.id)).toContain(understanding.id);
    expect(context.pursuits).toContainEqual(expect.objectContaining({ id: pursuit.id, paused: !completed, ...(completed ? { status: 'done' } : {}) }));
    expect(context.evidence.map((e: { id: string }) => e.id)).toContain(evidence);
    f.gateway.finish(first.runId); await f.runtime.tick(true);
    f.service.forget({ actionKey: 'forget-scoped-history',
      expectedVisibilityRevision: f.store.read().visibilityRevision, target: { kind: 'evidence', id: evidence } }, owner);
    f.restart();
    const current = f.store.read().checkpoints[0];
    f.service.ingest({ sourceIdentity: 'chat-source', epoch: 'epoch-1', expectedCheckpointRevision: current.revision,
      nextCursor: '5', scopeRevision: 1, capturedAt: now, coverage: { complete: true }, events: [
        { id: 'after-forget', eventId: 'after-forget', cursor: '5', object: { kind: 'message', id: 'after-forget', revision: 1 }, kind: 'message', actor: 'user', scope: {},
          origin: { rootId: 'another-session' }, occurredAt: now, receivedAt: now, scopeRevision: 1, content: { text: 'What history remains available now?', truncated: false } },
      ] }, RUNTIME_ACCESS);
    await f.runtime.tick(true);
    const after = f.gateway.runs().at(-1)!;
    expect(after.runId).not.toBe(first.runId);
    const withdrawn = JSON.parse(String(after.args.prompt).split('Context/data:\n')[1]).context;
    expect(withdrawn.understandings).toHaveLength(0);
    expect(withdrawn.pursuits).toHaveLength(0);
    expect(withdrawn.evidence.map((e: { id: string }) => e.id)).not.toContain(evidence);
  } finally { f.cleanup(); }
});

test('forget removes verifier excerpts and prompts, withdrawn documents and old execution authority while retaining original run identity',async()=>{
 const f=new Harness();try{const {worker,evidence}=await f.discover();const {document,candidate}=f.produce(worker);f.gateway.finish(worker.runId);await f.runtime.tick(true);
 const verifier=f.runtime.verification.outstanding()!;const receipt=f.verdict(document,candidate);expect(receipt.receipt).toBeTruthy();
 expect(f.runtime.verification.journal.db.query('SELECT count(*) AS n FROM verification_verdicts').get()).toEqual({n:1});
 f.service.forget({actionKey:'forget-source',expectedVisibilityRevision:f.store.read().visibilityRevision,target:{kind:'evidence',id:evidence}},owner);
 const cleaned=f.runtime.cleanupWithdrawn();expect(cleaned.deferred).toBe(0);expect(()=>f.actions.read(document.ref)).toThrow('not found');
 expect(f.runtime.verification.journal.db.query('SELECT count(*) AS n FROM verification_verdicts').get()).toEqual({n:0});
 const r=f.runtime.verification.journal.db.query('SELECT json FROM verification_requests WHERE id=?').get(verifier.id) as {json:string};expect(r.json).not.toContain('excerpt');
 const e=f.runtime.verification.journal.get(verifier.id);expect(e.runId).toBe(verifier.runId);expect(e.args).toEqual({});expect(e.stopRequested).toBe(true);
 expect(f.runtime.accessForCaller('self',true,worker.runId).execution).toBeUndefined();
 }finally{f.cleanup();}
});

test('unreadable progress artifacts become a visible verification wait and never wedge terminal settlement',async()=>{
 const f=new Harness();try{
  const evidence=f.ingest('Prepare the requested train itinerary.');
  f.service.pursue({actionKey:'owner-goal',expectedRevision:0,expectedVisibilityRevision:f.store.read().visibilityRevision,semanticKey:'train-before-noon',goal:'Prepare train itinerary',completionCriteria:[criterion],scope,reason:'explicit-goal',evidenceRefs:[evidence]},owner);
  await f.runtime.tick();const worker=f.gateway.runs()[0];
  const progress=f.service.progress({...f.mutation('bad-artifact-progress'),summary:'Needs further verification',artifactRefs:['mind-document:withdrawn'],originalReceiptRef:'withdrawn',evidenceRefs:[evidence],desiredStatus:'waiting'},f.workerAccess());
  f.gateway.result(worker.runId,'progress',progress);f.gateway.result(worker.runId,'progress',progress,'replayed-progress');f.gateway.finish(worker.runId);await f.runtime.tick(false,false,false);
  expect(f.runtime.journal.outstanding()).toBeUndefined();expect(f.pursuit.currentActor).toBeUndefined();expect(f.pursuit).toMatchObject({status:'waiting',waitFor:'verification'});
  expect(f.pursuit.waitReason).toContain('需要重新核实');expect(f.pursuit.artifactRefs).toEqual([]);
  f.restart();await f.runtime.tick(false,false,false);expect(f.runtime.journal.outstanding()).toBeUndefined();expect(f.gateway.runs()).toHaveLength(1);
 }finally{f.cleanup();}
});

test('relabeling rejected artifact bytes as active progress cannot buy another automatic attempt',async()=>{
 const f=new Harness();try{
  const {worker}=await f.discover(),first=f.produce(worker);f.gateway.finish(worker.runId);await f.runtime.tick(true);
  const verifier=f.runtime.verification.outstanding()!;
  f.gateway.result(verifier.runId!,'verdict',f.verdict(first.document,first.candidate,'needs-work'));
  f.gateway.finish(verifier.runId!);await f.runtime.tick(true);f.advance(60000);await f.runtime.tick(true);
  const repair=f.gateway.runs().at(-1)!;
  const duplicate=f.actions.create({...f.mutation('unchanged:document'),target:'document',arguments:{},document:{title:'Same content, new identity',body}},f.workerAccess());
  expect(duplicate.ref).not.toBe(first.document.ref);expect(duplicate.digest).toBe(first.document.digest);
  const progress=f.service.progress({...f.mutation('unchanged:progress'),summary:'Still working on it',artifactRefs:[duplicate.ref],originalReceiptRef:'unchanged:document',
   evidenceRefs:f.pursuit.evidenceRefs,desiredStatus:'active',nextStep:'Recheck the timetable'},f.workerAccess());
  f.gateway.result(repair.runId,'progress',progress);f.gateway.finish(repair.runId);await f.runtime.tick(true);
  f.restart();f.advance(86400000);await f.runtime.tick(true);expect(f.gateway.runs()).toHaveLength(6);expect(f.runtime.view().retry).toEqual([]);
 }finally{f.cleanup();}
});

test('verification failure before or after runtime waiting converges to one persisted repair',async()=>{
 const fixtures:Harness[]=[];try{
  await assertInterleavedSettlementConverges({
   beginRequest:async()=>{
    const f=new Harness();fixtures.push(f);const {worker}=await f.discover(),first=f.produce(worker);
    f.gateway.finish(worker.runId);await f.runtime.tick(true);
    return {f,first,verifier:f.runtime.verification.outstanding()!};
   },
   resolveExternally:async({f,first,verifier})=>{
    f.gateway.result(verifier.runId!,'verdict',f.verdict(first.document,first.candidate,'needs-work'));
    f.gateway.finish(verifier.runId!);
   },
   enterWaiting:async({f})=>{f.restart();await f.runtime.tick(true);},
   readFinalState:async({f})=>{
    await f.runtime.tick(true);f.restart();f.advance(60000);await f.runtime.tick(true);
    const repair=f.gateway.runs().at(-1)!,prompt=String(repair.args.prompt);
    return {status:f.pursuit.status,runCount:f.gateway.runs().length,workerOwnsGoal:f.pursuit.currentActor?.runRef===repair.runId,
     failureIncluded:prompt.includes('Independent verification needs-work'),artifactIncluded:prompt.includes(body)};
   },
   isStuckWaiting:state=>state.runCount!==6||!state.workerOwnsGoal||!state.failureIncluded||!state.artifactIncluded,
  });
 }finally{for(const f of fixtures)f.cleanup();}
},15000);


test('a verifier that produces no verdict leaves a verification wait without repeating the worker',async()=>{
 const f=new Harness();try{
  const {worker}=await f.discover();f.produce(worker);f.gateway.finish(worker.runId);await f.runtime.tick(true);
  const verifier=f.runtime.verification.outstanding()!;
  f.gateway.finish(verifier.runId!);await f.runtime.tick(true);
  expect(f.pursuit).toMatchObject({status:'waiting',waitFor:'verification'});
  expect(f.pursuit.currentActor).toBeUndefined();
  f.restart();f.advance(86400000);await f.runtime.tick(true);
  expect(f.gateway.runs()).toHaveLength(5);
 }finally{f.cleanup();}
});
