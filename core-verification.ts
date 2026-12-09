import { verifyPrompt } from './prompts/verify';
import {mainModelSelection} from './core-execution';
import { randomUUID, createHash } from 'node:crypto';
import { redactSensitiveText } from './core-redaction';
import { applicationReceiptRef, type CoreActions, type DocumentArtifact } from './core-actions';
import { artifactToolResult, type ArtifactChunk } from './core-artifact';
import { CoreExecutionJournal, CoreExecutor, type CoreCall, type Execution, type ExecutionHooks, type ToolFact } from './core-execution';
import { canonical, coreDigest, objectRetractionId, sessionRetractionId, type CoreMindStore } from './core-store';
import { CoreError, type Evidence, type ProgressCandidate, type Pursuit, type Understanding, type VerifiedProgress } from './core-types';

export type VerifierBinding = { moduleId: string; hash: string; runId: string };
export type VerdictInput = {
  requestId: string; candidateRef: string; artifacts: Array<{ ref: string; digest: string }>;
  decision: 'accepted' | 'needs-work' | 'rejected';
  foregroundAnswer?: { evidenceId: string; excerpt: string };
  observations: Array<{ criterion: string; satisfied: boolean; observation: string; artifactRefs: string[]; excerpt?: string }>;
};
export type VerdictReceipt = { receipt: string; requestId: string; candidateRef: string };
export type VerificationAssessment = {
  requestId: string; candidateRef: string; scope: 'local-document' | 'persisted-app-read-or-document' | 'foreground-answer';
  status: 'pending' | 'invalidated' | 'accepted' | 'needs-work' | 'rejected' | 'unverified';
  reason: string; verified?: VerifiedProgress;
};
export type VerificationOptions = {
  store: Pick<CoreMindStore, 'read'>; actions: Pick<CoreActions, 'read'>; call: CoreCall;
  self: () => { moduleId: string; hash: string };
  executionIdentity?: () => Execution['principal'];
  selectProvider?: ExecutionHooks['selectProvider'];
  /** Main's outstanding worker command, including prepared/unknown/settling, not just active=true. */
  hasActiveRun: () => boolean;
  lifecycleFacts?: (pursuitId: string) => unknown[];
};
type Material = { candidate: ProgressCandidate; pursuit: Pursuit; understandings: Understanding[]; evidence: Evidence[]; documents: DocumentArtifact[];
  sourceScopes: Array<{ sourceIdentity: string; epoch: string; scopeRevision: number }> };
type Request = {
  id: string; candidateId: string; candidateRef: string; fingerprint: string;
  identity: { moduleId: string; hash: string }; workerRunId: string; workerContextId: string;
  artifacts: VerdictInput['artifacts'];
  foregroundAnswerRefs?: string[];
  suppliedArtifactDigest?: string;
  verdict?: { receipt: VerdictReceipt; input: VerdictInput; binding: VerifierBinding };
  observed?: { fact: ToolFact; artifactsRead: boolean; terminal: boolean };
};
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const unwrap = (v: unknown): unknown => {
  try { return object(v) && typeof v.json === 'string' ? JSON.parse(v.json) as unknown : v; }
  catch (error) {
    console.error(JSON.stringify({ component: 'mind', event: 'verification_invalid_tool_json', error: error instanceof Error ? error.name : 'Invalid JSON' }));
    return undefined;
  }
};
const bodyDigest = (body: string) => createHash('sha256').update(body).digest('hex');
const terminal = (e: Execution) => e.ended && !e.active && (!e.stopRequested || e.stopConfirmed) && e.facts.every(f => f.status !== 'unknown');
const selected = (e: Execution, f: ToolFact, identity: Request['identity'], tool: string) =>
  f.runId === e.runId && f.moduleId === identity.moduleId && f.hash === identity.hash &&
  typeof f.target !== 'string' && f.target.moduleId === identity.moduleId && f.target.tool === tool &&
  e.tools.some(t => typeof t !== 'string' && t.moduleId === identity.moduleId && t.tool === tool) &&
  f.status === 'succeeded' && f.outputState === 'complete';
const same = (a: unknown, b: unknown) => a !== undefined && b !== undefined && canonical(a) === canonical(b);
const fingerprint = (m: Material, lifecycleFacts: unknown[]) => coreDigest(lifecycleFacts.length ? { material: m, lifecycleFacts } : m);

/** Structural evidence checks complement the independent semantic judgment; they cannot establish meaning themselves. */
export function assessDocumentVerdict(criteria: string[], documents: DocumentArtifact[], input: VerdictInput): boolean {
  if (!criteria.length || input.decision !== 'accepted' || input.observations.length !== criteria.length) return false;
  // Preserve duplicate criteria by position: every stated condition needs its own observation.
  return criteria.every((criterion, i) => {
    const o = input.observations[i];
    return o.criterion === criterion && o.satisfied && o.observation.trim().length > 0 &&
      o.artifactRefs.length > 0 && o.artifactRefs.every(ref => documents.some(d => d.ref === ref)) &&
      (o.excerpt === undefined || (!!o.excerpt.trim() && documents.some(d => o.artifactRefs.includes(d.ref) && d.body.includes(o.excerpt!))));
  });
}

/** Owns verification receipts, never pursuit mutation or module delivery. All Agent work uses the existing executor. */
export class CoreVerification {
  readonly journal: CoreExecutionJournal;
  readonly executor: CoreExecutor;
  constructor(directory: string, private readonly options: VerificationOptions) {
    // Separate filename namespace prevents worker/verifier journal collisions, while sharing kernel's unique queue.
    this.journal = new CoreExecutionJournal(directory,()=>mainModelSelection(options.store.read().settings),'verification');
    this.journal.db.exec(`CREATE TABLE IF NOT EXISTS verification_requests(id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS verification_verdicts(request_id TEXT NOT NULL, run_id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY(request_id,run_id));`);
    this.executor = new CoreExecutor(this.journal, options.call, {
      identity: options.executionIdentity ?? options.self,
      selectProvider: options.selectProvider,
      current: e => this.current(this.request(e.id)),
      settle: async e => this.settle(e),
    });
  }
  private request(id: string): Request {
    const row = this.journal.db.query('SELECT json FROM verification_requests WHERE id=?').get(id) as { json: string } | null;
    if (!row) throw new CoreError('NOT_FOUND', 'Verification request not found');
    return JSON.parse(row.json) as Request;
  }
  private save(request: Request) {
    this.journal.db.query('INSERT INTO verification_requests(id,json) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json')
      .run(request.id, JSON.stringify(request));
  }
  private meetsCriteria(material: Material, input: VerdictInput): boolean {
    const { pursuit, documents, evidence, candidate } = material;
    if (documents.length) return assessDocumentVerdict(pursuit.completionCriteria, documents, input);
    const answer = input.foregroundAnswer;
    if (input.decision !== 'accepted' || !answer || answer.evidenceId !== candidate.originalReceiptRef) return false;
    const text = evidence.find(e => e.id === answer.evidenceId)?.content?.text;
    return pursuit.completionCriteria.every((criterion, i) => {
      const observation = input.observations[i];
      return observation?.criterion === criterion && observation.satisfied && observation.artifactRefs.length === 0 &&
        (observation.excerpt === undefined || (!!observation.excerpt.trim() && !!text?.includes(observation.excerpt)));
    });
  }
  private material(candidateId: string): Material {
    const s = this.options.store.read();
    if (!s.settings.enabled || s.settings.restoreBlocked) throw Error('Mind verification is paused or restore blocked');
    const c = s.candidates.find(c => c.id === candidateId);
    if (!c || c.state !== 'pending') throw Error('Candidate is missing, withdrawn or already reconciled');
    const p = s.pursuits.find(p => p.id === c.pursuitId);
    if (!p || p.paused || ['done', 'ended'].includes(p.status) || p.revision !== c.pursuitRevision ||
      p.currentActor?.runRef !== c.runRef || p.currentActor.actor !== c.actor || p.currentActor.stopRequested)
      throw Error('Candidate no longer holds the exact pursuit revision and responsibility');
    if (!p.goal.trim() || !p.completionCriteria.length || p.completionCriteria.length > 30) throw Error('Actual goal and completion criteria are required');
    // Match application-read dependencies: both support and opposition remain required original evidence.
    const understandings = [...new Set(p.understandingRefs)].map(id => {
      const u = s.understandings.find(u => u.id === id);
      if (!u || u.status === 'retracted' || !u.value.trim()) throw Error('Original understanding is missing or withdrawn');
      return u;
    });
    const refs = [...new Set([...p.evidenceRefs, ...c.evidenceRefs,
      ...understandings.flatMap(u => [...u.supportingRefs, ...u.opposingRefs])])];
    if (!refs.length || refs.length > 100) throw Error('Verification needs bounded original evidence');
    const evidence = refs.map(ref => {
      const e = s.evidence.find(e => e.id === ref);
      if (!e || e.retractedAt || e.expiredAt || e.content?.truncated || !e.content?.text ||
        s.retractions.some(r => r.id === objectRetractionId(e.sourceIdentity, e.object.kind, e.object.id) ||
          e.scope.sessionId && r.id === sessionRetractionId(e.scope.sessionId)) ||
        e.sourceIdentity !== 'mind-owner' && e.sourceIdentity !== 'owner' &&
        !s.checkpoints.some(cp => cp.sourceIdentity === e.sourceIdentity && cp.epoch === e.epoch && cp.scopeRevision === e.scopeRevision && cp.coverage.complete))
        throw Error('Original evidence is missing, incomplete or withdrawn');
      return e;
    });
    if (c.artifactRefs.length > 20 || new Set(c.artifactRefs).size !== c.artifactRefs.length)
      throw Error('Only bounded exact persisted application-read or document artifacts can be verified here; module delivery requires its coordinator');
    const documents = c.artifactRefs.map(ref => {
      const d = this.options.actions.read(ref);
      if (d.ref !== ref || d.pursuitId !== c.pursuitId ||
        !d.body.trim() || d.body.length > 150000 || bodyDigest(d.body) !== d.digest)
        throw Error('Actual persisted artifact material does not match the candidate');
      // Large bodies travel in bounded chunks; the manifest must still fit a complete retained result.
      artifactToolResult(d);
      const json = JSON.stringify(d);
      if (redactSensitiveText(json, Number.MAX_SAFE_INTEGER) !== json) throw Error('Verification document contains credential material');
      return d;
    });
    const sourceScopes = s.checkpoints.filter(cp => evidence.some(e => e.sourceIdentity === cp.sourceIdentity))
      .map(({ sourceIdentity, epoch, scopeRevision }) => ({ sourceIdentity, epoch, scopeRevision }));
    return { candidate: c, pursuit: p, understandings, evidence, documents, sourceScopes };
  }
  private current(r: Request): boolean {
    const identity = this.options.self();
    if (!same(identity, r.identity)) return false;
    try {
      const material = this.material(r.candidateId);
      return fingerprint(material, this.options.lifecycleFacts?.(material.pursuit.id) ?? []) === r.fingerprint;
    }
    catch (error) {
      console.error(JSON.stringify({ component: 'mind', event: 'verification_invalidated', requestId: r.id,
        error: error instanceof Error ? error.message : String(error) }));
      return false;
    }
  }
  /** A normal view can use a saved artifact read by this worker, including after a previous Run. */
  private artifactActions(document: DocumentArtifact, worker: Execution, identity: Request['identity']) {
    const receiptRef = applicationReceiptRef(document.ref);
    if (receiptRef === document.ref) {
      const result = artifactToolResult(document);
      const slice = document.body.length ? artifactToolResult(document, 0) : undefined;
      const read = worker.facts.filter(f => selected(worker, f, identity, 'artifact') &&
        (same(unwrap(f.output), result) || slice && 'nextOffset' in slice && slice.nextOffset === null && same(unwrap(f.output), slice)));
      if (read.length) return read;
    }
    let original = document;
    if (receiptRef !== document.ref) {
      if (!worker.facts.some(f => selected(worker, f, identity, 'artifact') && same(unwrap(f.output), artifactToolResult(document))))
        return [];
      original = this.options.actions.read(receiptRef);
    }
    return worker.facts.filter(f => selected(worker, f, identity, 'action') && same(unwrap(f.output), artifactToolResult(original)));
  }
  private workerMaterial(candidateId: string, worker: Execution) {
    const material = this.material(candidateId), c = material.candidate, identity = this.options.self();
    if (!terminal(worker) || worker.runId !== c.runRef || !worker.contextId || worker.subject !== c.pursuitId)
      throw Error('Original worker execution and effects must be terminal before independent verification');
    const progress = worker.facts.some(f => {
      if (!selected(worker, f, identity, 'progress')) return false;
      const output = unwrap(f.output);
      return same(object(output) && object(output.value) ? output.value : output, c);
    });
    const proofs = material.documents.map(document => ({ document, actions: this.artifactActions(document, worker, identity),
      previous: document.createdAt < worker.createdAt }));
    const foregroundAnswerRefs = material.evidence.filter(e =>
      e.sourceKind === 'chat' && e.kind === 'result' && e.actor === 'assistant' && worker.evidenceRefs?.includes(e.id) && c.evidenceRefs.includes(e.id)).map(e => e.id);
    if (!progress || (proofs.length ? !proofs.every(p => p.previous || p.actions.length) || !proofs.some(({ document, actions }) =>
      [document.ref, applicationReceiptRef(document.ref), ...actions.map(a => a.callId)].includes(c.originalReceiptRef)) : !foregroundAnswerRefs.includes(c.originalReceiptRef)))
      throw Error('Candidate and original documents need matching persisted selected worker tool results');
    return { material, identity, foregroundAnswerRefs, proofs };
  }
  async checkAssertions(candidateId: string, worker: Execution): Promise<VerifiedProgress | false | undefined> {
    const pursuit = this.options.store.read().pursuits.find(p => p.id === worker.subject);
    if (!pursuit?.resultAssertions?.length) return undefined;
    const { material, proofs } = this.workerMaterial(candidateId, worker);
    const { candidate } = material;
    const results = proofs.filter(({ document, actions, previous }) => !previous && actions.some(action =>
      [document.ref, applicationReceiptRef(document.ref), action.callId].includes(candidate.originalReceiptRef)) &&
      document.ref.startsWith('mind-application:')).map(({ document }) =>
      JSON.parse(this.options.actions.read(applicationReceiptRef(document.ref), undefined, { full: true }).body) as unknown);
    const [read] = pursuit.resultAssertions;
    const result = results.find(value => object(value) && value.kind === 'application-read' && value.runRef === worker.runId &&
      value.moduleId === read!.moduleId && value.tool === read!.tool && value.argsDigest === read!.argsDigest);
    if (!object(result) || typeof result.activeHash !== 'string') return false;
    const target = await this.options.call('modules.describe', { moduleId: read!.moduleId });
    if (!object(target) || target.activeHash !== result.activeHash) return false;
    this.material(candidateId);
    if (!pursuit.resultAssertions.every(assertion => {
      const actual = assertion.path.reduce<unknown>((value, segment) =>
        value !== null && typeof value === 'object' && Object.hasOwn(value, segment) ? (value as Record<string, unknown>)[segment] : undefined,
      result.response);
      return actual === assertion.equals;
    })) return false;
    return { candidateReceipt: candidate.receipt, runRef: candidate.runRef, originalReceiptRef: candidate.originalReceiptRef,
      artifactRefs: [...candidate.artifactRefs], method: 'Exact assertions on the original persisted application read',
      criteriaSatisfied: true, executionTerminal: true };
  }
  /** Reserve during ended worker settlement, before its tool facts are cleared. Does not dispatch a run. */
  prepare(candidateId: string, worker: Execution, now = new Date().toISOString()): Request {
    const { material, identity, foregroundAnswerRefs } = this.workerMaterial(candidateId, worker);
    const c = material.candidate;
    const lifecycleFacts = this.options.lifecycleFacts?.(c.pursuitId) ?? [];
    const materialFingerprint = fingerprint(material, lifecycleFacts);
    const prior = (this.journal.db.query('SELECT json FROM verification_requests').all() as { json: string }[])
      .map(row => JSON.parse(row.json) as Request).find(r => r.candidateRef === c.receipt);
    if (prior) {
      if (prior.fingerprint !== materialFingerprint) throw Error('Verification material changed');
      return prior;
    }
    const fullArtifacts = material.documents.map(({ref,digest,body}) => ({ref,digest,body}));
    const inline = fullArtifacts.length > 0 && Buffer.byteLength(JSON.stringify(fullArtifacts)) <= 16_384;
    let readCalls = inline ? 0 : material.documents.length;
    for (const document of inline ? [] : material.documents) {
      if (!('kind' in artifactToolResult(document))) continue;
      let offset: number | null = 0;
      while (offset !== null) {
        readCalls++;
        offset = (artifactToolResult(document, offset) as ArtifactChunk).nextOffset;
      }
    }
    // Full documents come only from actual artifact tool reads, never a worker/model summary.
    const data = { candidateRef: c.receipt, pursuitId: c.pursuitId, goal: material.pursuit.goal,
      completionCriteria: material.pursuit.completionCriteria, understandings: material.understandings,
      evidence: material.evidence, lifecycleFacts, artifactReadCalls: readCalls,
      ...(inline ? { fullArtifacts } : {}),
      ...(foregroundAnswerRefs.length ? { foregroundAnswerRefs } : {}),
      artifacts: material.documents.map(({ ref, digest, title, createdAt }) => ({ ref, digest, title, createdAt,
        kind: ref.startsWith('mind-application:') ? 'application-receipt' : 'document' })) };
    if (Buffer.byteLength(JSON.stringify(data)) > 32768) throw Error('Original verification evidence exceeds the bounded context; narrow it first');
    if (redactSensitiveText(JSON.stringify(data), Number.MAX_SAFE_INTEGER) !== JSON.stringify(data))
      throw Error('Verification prompt requires credential-free original evidence');
    return this.journal.db.transaction(() => {
      const e = this.journal.prepare({ principal: identity, purpose: 'pursuit', subject: c.pursuitId, revision: c.pursuitRevision,
        visibilityRevision: c.visibilityRevision, tools: (readCalls ? ['artifact', 'verdict'] : ['verdict'])
          .map(tool => ({ moduleId: identity.moduleId, tool, direct: true })),
        prompt: verifyPrompt(data) }, now);
      const request: Request = { id: e.id, candidateId, candidateRef: c.receipt, fingerprint: materialFingerprint, identity,
        workerRunId: worker.runId!, workerContextId: worker.contextId!, ...(inline ? { suppliedArtifactDigest: coreDigest(fullArtifacts) } : {}), ...(foregroundAnswerRefs.length ? { foregroundAnswerRefs } : {}), artifacts: material.documents.map(({ ref, digest }) => ({ ref, digest })) };
      e.args.prompt = (e.args.prompt as string).replace('REQUEST_ID', JSON.stringify(e.id));
      this.journal.save(e); this.save(request); return structuredClone(request);
    }).immediate();
  }
  /** Adapter MUST supply actual kernel caller/run identity separately; input JSON cannot establish it. */
  verdict(input: Omit<VerdictInput, 'candidateRef' | 'artifacts' | 'observations'> & Partial<Pick<VerdictInput, 'candidateRef' | 'artifacts'>> & {
    observations: Array<Omit<VerdictInput['observations'][number], 'criterion'> & { criterion?: string }>;
  }, binding: VerifierBinding): VerdictReceipt {
    if (!object(input) || typeof input.requestId !== 'string' || !['accepted', 'needs-work', 'rejected'].includes(input.decision) ||
      !Array.isArray(input.observations) || input.observations.length > 30 || Buffer.byteLength(JSON.stringify(input)) > 32768)
      throw new CoreError('INVALID_INPUT', 'Invalid bounded verdict input: expected requestId, decision, and observations');
    return this.journal.db.transaction(() => {
      const r = this.request(input.requestId), e = this.journal.get(r.id);
      // During lost-admission recovery the true caller may arrive before agent.run's reply. Persist by authenticated
      // caller run; only the subsequently recovered original run's matching tool result can use that receipt.
      if (!binding || typeof binding.runId !== 'string' || !binding.runId || binding.moduleId !== r.identity.moduleId || binding.hash !== r.identity.hash ||
        (e.runId ? binding.runId !== e.runId : e.status !== 'unknown') || binding.runId === r.workerRunId || e.contextId === r.workerContextId ||
        e.settled || e.stopRequested || !this.current(r))
        throw new CoreError('FORBIDDEN', 'Verdict requires the actual current independent verifier caller/run');
      if (input.candidateRef !== undefined && input.candidateRef !== r.candidateRef ||
        input.artifacts !== undefined && !same(input.artifacts, r.artifacts))
        throw new CoreError('INVALID_INPUT', 'Verdict does not match the exact candidate and artifact digests');
      const m = this.material(r.candidateId);
      const criteria = m.pursuit.completionCriteria;
      if (input.observations.length !== criteria.length || input.observations.some((o, i) =>
        !object(o) || (o.criterion !== undefined && o.criterion !== criteria[i]) || typeof o.satisfied !== 'boolean' ||
        typeof o.observation !== 'string' || !o.observation.trim() || o.observation.length > 8192 ||
        !Array.isArray(o.artifactRefs) || o.artifactRefs.length > 20 || o.artifactRefs.some(ref => typeof ref !== 'string' || !m.candidate.artifactRefs.includes(ref)) ||
        o.excerpt !== undefined && (typeof o.excerpt !== 'string' || o.excerpt.length > 8192)))
        throw new CoreError('INVALID_INPUT', 'Every criterion requires a bounded actual observation');
      const bound: VerdictInput = { ...input, candidateRef: r.candidateRef, artifacts: r.artifacts,
        observations: input.observations.map((observation, i) => ({ ...observation, criterion: criteria[i]! })) };
      if (input.foregroundAnswer !== undefined) {
        const answer = input.foregroundAnswer;
        if (input.decision !== 'accepted' || !object(answer) || !r.foregroundAnswerRefs?.includes(answer.evidenceId) ||
          typeof answer.excerpt !== 'string' || !answer.excerpt.trim() || answer.excerpt.length > 8192 ||
          !m.evidence.find(e => e.id === answer.evidenceId)?.content?.text?.includes(answer.excerpt))
          throw new CoreError('INVALID_INPUT', 'Foreground answer requires an exact excerpt from an authenticated result for this request');
      }
      if (input.decision === 'accepted' && !this.meetsCriteria(m, bound))
        throw new CoreError('INVALID_INPUT', 'Acceptance requires satisfied criteria and exact original document excerpts or the authenticated foreground answer');
      const prior = this.journal.db.query('SELECT json FROM verification_verdicts WHERE request_id=? AND run_id=?').get(r.id, binding.runId) as { json: string } | null;
      if (prior) {
        const v = JSON.parse(prior.json) as NonNullable<Request['verdict']>;
        if (!same(v.input, bound) || !same(v.binding, binding)) throw new CoreError('CONFLICT', 'A persisted verifier verdict cannot change');
        return v.receipt;
      }
      const receipt = { receipt: randomUUID(), requestId: r.id, candidateRef: r.candidateRef };
      this.journal.db.query('INSERT INTO verification_verdicts(request_id,run_id,json) VALUES(?,?,?)')
        .run(r.id, binding.runId, JSON.stringify({ receipt, input: bound, binding }));
      return receipt;
    }).immediate();
  }
  private settle(e: Execution) {
    const r = this.request(e.id);
    const row = e.runId ? this.journal.db.query('SELECT json FROM verification_verdicts WHERE request_id=? AND run_id=?').get(r.id, e.runId) as { json: string } | null : null;
    if (row) r.verdict = JSON.parse(row.json) as NonNullable<Request['verdict']>;
    if (!r.verdict || !terminal(e) || e.stopRequested || e.terminalStatus && e.terminalStatus !== 'finished' ||
      e.runId === r.workerRunId || e.contextId === r.workerContextId || !this.current(r)) return;
    const fact = e.facts.find(f => selected(e, f, r.identity, 'verdict') && same(unwrap(f.output), r.verdict!.receipt));
    if (!fact || r.verdict.binding.runId !== e.runId) return;
    const m = this.material(r.candidateId);
    const reads = new Set(e.facts.filter(f => selected(e, f, r.identity, 'artifact'))
      .map(f => unwrap(f.output)).filter(output => output !== undefined).map(output => canonical(output)));
    const supplied = r.suppliedArtifactDigest && typeof e.args.prompt === 'string' &&
      e.args.prompt.includes(`\"fullArtifacts\":${JSON.stringify(m.documents.map(({ref,digest,body}) => ({ref,digest,body})))}`) &&
      r.suppliedArtifactDigest === coreDigest(m.documents.map(({ref,digest,body}) => ({ref,digest,body})));
    const artifactsRead = !!supplied || m.documents.every(d => {
      const result = artifactToolResult(d);
      const manifest = 'kind' in result && result.kind === 'artifact-manifest';
      if (!manifest && reads.has(canonical(result))) return true;
      if (manifest && !reads.has(canonical(result))) return false;
      // Exact contiguous slices bind every byte to current persisted material. Duplicate, overlapping,
      // corrupt, filtered or other-run chunks cannot fill a missing slice; a manifest proves no reading.
      if (!d.body.length) return false;
      let offset: number | null = 0;
      while (offset !== null) {
        const chunk = artifactToolResult(d, offset) as ArtifactChunk;
        if (!reads.has(canonical(chunk))) return false;
        offset = chunk.nextOffset;
      }
      return true;
    });
    // Only executor-observed facts persist here. Tool submission alone never populates observed.
    r.observed = { fact, artifactsRead, terminal: true }; this.save(r);
  }
  assess(id: string): VerificationAssessment {
    const r = this.request(id), e = this.journal.get(id);
    const scope: VerificationAssessment['scope'] = !r.artifacts.length ? 'foreground-answer' : r.artifacts.some(a => a.ref.startsWith('mind-application:')) ? 'persisted-app-read-or-document' : 'local-document';
    const base = { requestId: id, candidateRef: r.candidateRef, scope };
    if (!this.current(r)) return { ...base, status: 'invalidated', reason: 'Exact goal, candidate, understanding, evidence, visibility, responsibility or artifact material changed' };
    if (!e.settled) return { ...base, status: 'pending', reason: 'Original verifier execution or effects still require reconciliation' };
    if (!r.observed?.terminal || !r.observed.artifactsRead || !r.verdict ||
      !selected(e, r.observed.fact, r.identity, 'verdict') || !same(unwrap(r.observed.fact.output), r.verdict.receipt) ||
      r.verdict.binding.runId !== e.runId || e.contextId === r.workerContextId || e.runId === r.workerRunId)
      return { ...base, status: 'unverified', reason: 'Missing independent persisted verdict or full original artifact reads' };
    const m = this.material(r.candidateId), verdict = r.verdict.input;
    if (verdict.decision !== 'accepted') return { ...base, status: verdict.decision, reason: verdict.observations.map(o => o.observation).join('\n') };
    if (!this.meetsCriteria(m, verdict))
      return { ...base, status: 'unverified', reason: 'Semantic verdict lacks exact criterion observations' };
    return { ...base, status: 'accepted', reason: scope === 'foreground-answer' ? 'Independent assessment of the original foreground answer' : 'Independent persisted artifact semantic assessment; module delivery remains outside this result',
      verified: { candidateReceipt: m.candidate.receipt, runRef: m.candidate.runRef, originalReceiptRef: m.candidate.originalReceiptRef,
        artifactRefs: [...m.candidate.artifactRefs], method: `Independent ${scope} semantic verification; run=${e.runId}; verdict=${r.verdict.receipt.receipt}; tool-result=${r.observed.fact.callId}; module delivery excluded`,
        criteriaSatisfied: true, executionTerminal: true, ...(verdict.foregroundAnswer ? { foregroundAnswered: true } : {}) } };
  }
  cleanupWithdrawn(){const invalid=new Set<string>();
    for(const row of this.journal.db.query('SELECT id FROM verification_requests').all() as {id:string}[]){const r=this.request(row.id);if(!this.current(r)){invalid.add(row.id);delete r.verdict;delete r.observed;this.save(r);this.journal.db.query('DELETE FROM verification_verdicts WHERE request_id=?').run(row.id);}}
    return this.journal.scrubInvalid(e=>!invalid.has(e.id));
  }
  outstanding() { return this.journal.outstanding(); }
  async reconcile(now = new Date().toISOString()) {
    // This guard includes recovery dispatches, not merely fresh prepares. Main must symmetrically guard worker starts.
    if (this.options.hasActiveRun()) return;
    await this.executor.reconcile(now);
  }
  close() { this.journal.close(); }
}
