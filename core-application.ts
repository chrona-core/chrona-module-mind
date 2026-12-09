import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { canonical, coreDigest } from './core-store';
import { redactSensitiveText, REDACTED } from './core-redaction';
import { scopeCovers, type CoreMindService } from './core-service';
import type { CoreCall } from './core-execution';
import { CoreError, type CoreAccess, type CoreState, type GuardActionInput, type Pursuit, type Scope } from './core-types';

const MAX_PARAMS_BYTES = 8 * 1024;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const credentialKey = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?(?:secret|token|key)|token|password|passphrase|secret|authorization|cookie|set-cookie|private[_-]?key)$/i;
function clean(value: unknown): unknown {
  if (typeof value === 'string') return redactSensitiveText(value, Number.MAX_SAFE_INTEGER);
  if (Array.isArray(value)) return value.map(clean);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [redactSensitiveText(k, Number.MAX_SAFE_INTEGER), credentialKey.test(k) ? REDACTED : clean(v)]));
  return value;
}
function text(v: unknown, label: string, max = 256): asserts v is string {
  if (typeof v !== 'string' || !v.trim() || Buffer.byteLength(v) > max) throw new CoreError('INVALID_INPUT', `Invalid ${label}`);
}
function owner(access: CoreAccess) {
  if (access?.role !== 'owner' || !access.subject) throw new CoreError('FORBIDDEN', 'Trusted owner configuration is required; autonomous agents cannot grant adapters');
}

export interface ApplicationGrantInput {
  moduleId: string; activeHash: string; tool: string; effect: 'read' | 'write';
  /** A one-use, pursuit-scoped write and its read-only application receipt tool. */
  pursuitId?: string; receiptTool?: string;
  params: Record<string, unknown>; description: string;
  requestParam?: { name: string; kind: 'public-url' | 'identifier'; fromSameToolResponse?: true };
}
export interface ApplicationAdapter extends ApplicationGrantInput {
  id: string; source: 'owner' | 'builtin'; grantedBy: string; grantedAt: string; revokedAt?: string;
  pursuitDigest?: string;
}
export interface ApplicationFocus { moduleId?: string; name?: string }
export interface ApplicationInvokeInput {
  actionKey: string; pursuitId: string; expectedRevision: number; expectedVisibilityRevision: number;
  adapterId?: string; applicationTarget?: { moduleId: string; tool: string }; params: Record<string, unknown>; fromReceipt?: string; effect?: 'read' | 'write';
  /** Local projection of the reviewed apps overview; never forwarded as application params. */
  focus?: ApplicationFocus;
}
export interface ApplicationReceipt {
  ref: string; actionKey: string; intentDigest: string; adapterId: string;
  moduleId: string; activeHash: string; tool: string; effect: 'read' | 'write'; argsDigest: string;
  receiptTool?: string;
  goalDigest?: string;
  applicationName?: string; focus?: ApplicationFocus;
  pursuitId: string; pursuitRevision: number; visibilityRevision: number;
  actor: string; runRef: string; createdAt: string; completedAt?: string;
  status: 'unknown' | 'succeeded' | 'failed' | 'withheld';
  /** Digest of the complete sanitized responseBody; never a digest asserted by a model. */
  responseDigest?: string; responseBody?: unknown;
  reason?: 'dispatch-exception' | 'unknown-reply' | 'application-error' | 'invalid-result' | 'result-too-large' | 'authorization-changed' |
    'awaiting-read-approval' | 'read-denied' | 'read-expired';
  /** Content was withdrawn; status still describes only the outcome actually observed before cleanup. */
  contentWithdrawn?: true;
}
interface StoredInvocation {
  receipt: ApplicationReceipt; guard?: GuardActionInput; access?: CoreAccess; fromReceipt?: string;
  approval?: { expiresAt: string; dispatched?: true };
  /** IDs and scope only, so later edits cannot detach the original read-permission dependencies. */
  basis?: { scope: Scope; evidenceRefs: string[]; understandingRefs: string[] };
}
export interface ApplicationCleanupResult {
  scrubbed: number;
  /** Scrubbed unknown outcomes still require reconciliation; cleanup does not confirm external completion. */
  deferred: number;
  checkpoint: 'complete' | 'busy';
}
interface DirectoryRow { id: string; name: string; activeHash: string }
type ReadApprovalTransport = {
  request(key: string, request: { title: string; detail: string; preview: string; expiresAt: string }): Promise<unknown>;
  status(target: Parameters<CoreCall>[0], key: string): Promise<{ status: string; output?: unknown; error?: string } | undefined>;
  withdraw?(approval: string, reason: string): Promise<void>;
};
function replyStatus(raw: unknown): ApplicationReceipt['status'] {
  if (raw === undefined || isObject(raw) && (raw.status === 'unknown' || raw.outputState === 'unknown' || raw.approvalRequired === true || raw.status === 'pending')) return 'unknown';
  if (isObject(raw) && (raw.ok === false || raw.success === false || raw.isError === true || raw.status === 'failed' || raw.error != null)) return 'failed';
  return 'succeeded';
}

/** Mind-private registry and original read receipts. CoreCall and CoreAccess must come from main, never tool JSON. */
export class CoreApplication {
  private readonly db: Database;
  private readonly inFlight = new Set<string>();
  constructor(directory: string, private readonly service: CoreMindService, private readonly call: CoreCall,
    private readonly selfModuleId: string, private readonly pendingControl?: (pursuitId:string) => boolean,
    private readonly approveRead?: (request: { title: string; detail: string; preview: string }, key: string, deadlineAt: string, check: () => void) => Promise<void>,
    private readonly readApproval?: ReadApprovalTransport) {
    text(selfModuleId, 'Mind module ID');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, 'mind.sqlite');
    this.db = new Database(path, { create: true }); chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS adapters(id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS invocations(ref TEXT PRIMARY KEY, action_key TEXT UNIQUE NOT NULL, json TEXT NOT NULL);`);
  }
  private async directory(call: CoreCall = this.call): Promise<DirectoryRow[]> {
    const rows: DirectoryRow[] = [], seen = new Set<string>(); let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const result = await call('modules.list', { limit: 100, ...(cursor ? { cursor } : {}) });
      if (!isObject(result) || !Array.isArray(result.items) || result.items.length > 100 ||
        !(result.nextCursor == null || typeof result.nextCursor === 'string')) throw Error('Invalid module directory');
      for (const row of result.items) {
        if (!isObject(row) || typeof row.id !== 'string' || typeof row.name !== 'string') throw Error('Invalid module directory entry');
        if (typeof row.activeHash === 'string' && row.activeHash) rows.push({ id: row.id, name: row.name, activeHash: row.activeHash });
      }
      if (!result.nextCursor) {
        if (new Set(rows.map(r => r.id)).size !== rows.length) throw Error('Ambiguous module directory');
        return rows;
      }
      if (seen.has(result.nextCursor)) throw Error('Repeated module directory cursor');
      seen.add(result.nextCursor); cursor = result.nextCursor;
    }
    throw Error('Module directory exceeds bounded inventory');
  }
  private safeTarget(row: DirectoryRow, tool: string) {
    // Directory identities, not display text/tool descriptions, exclude self and privileged surfaces.
    if (row.id === this.selfModuleId || row.id.startsWith('system:') || /^(mind|author|approvals?|secrets?|kernel|system|agent|modules)$/i.test(row.name) ||
      /(?:^|[._:/-])(submit|approvals?|secrets?|kernel|payment|pay|send|delete|publish)(?:$|[._:/-])/i.test(tool)) {
      throw new CoreError('FORBIDDEN', 'Administrative or unsupported application target');
    }
    if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/.test(tool)) throw new CoreError('INVALID_INPUT', 'Invalid application tool');
  }
  private validate(input: ApplicationGrantInput) {
    text(input.moduleId, 'module ID'); text(input.activeHash, 'active hash'); text(input.tool, 'tool');
    text(input.description, 'reviewed description', 1024);
    if (input.effect === 'write') {
      text(input.pursuitId, 'authorized pursuit ID'); text(input.receiptTool, 'read-only receipt tool');
      if (input.requestParam || input.receiptTool === input.tool || /(?:^|[._:/-])(report|issues?|feedback)(?:$|[._:/-])/i.test(input.tool))
        throw new CoreError('INVALID_INPUT', 'Write requires fixed arguments and a separate receipt tool');
    } else if (input.effect !== 'read' || input.pursuitId !== undefined || input.receiptTool !== undefined) throw new CoreError('INVALID_INPUT', 'Invalid reviewed application effect');
    if (!isObject(input.params)) throw new CoreError('INVALID_INPUT', 'Expected fixed parameters');
    if (input.requestParam !== undefined) {
      const rule = input.requestParam;
      if (!isObject(rule) || Object.keys(rule).some(key => !['name', 'kind', 'fromSameToolResponse'].includes(key)) ||
          (rule.fromSameToolResponse !== undefined && (rule.fromSameToolResponse !== true || rule.kind !== 'identifier')) || typeof rule.name !== 'string' ||
          !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(rule.name) || !['public-url', 'identifier'].includes(rule.kind) ||
          Object.hasOwn(input.params, rule.name)) throw new CoreError('INVALID_INPUT', 'Invalid request parameter rule');
    }
    const params = canonical(input.params);
    if (Buffer.byteLength(params) > MAX_PARAMS_BYTES) throw new CoreError('INVALID_INPUT', 'Params exceed 8 KiB');
    if (canonical(clean(input.params)) !== params || redactSensitiveText(input.description, Number.MAX_SAFE_INTEGER) !== input.description) throw new CoreError('INVALID_INPUT', 'Credentials cannot be stored in adapter configuration');
  }
  changeStamp() {
    return coreDigest(this.db.query("SELECT id, json_extract(json, '$.revokedAt') AS revoked FROM adapters ORDER BY id").all());
  }
  private adapters(): ApplicationAdapter[] {
    return (this.db.query('SELECT json FROM adapters ORDER BY id').all() as { json: string }[]).map(r => JSON.parse(r.json));
  }
  reviewedReads(moduleId: string, activeHash: string) {
    return this.adapters().filter(a => a.moduleId === moduleId && a.activeHash === activeHash && a.effect === 'read' && !a.revokedAt)
      .map(({ id, tool, params }) => ({ id, tool, params }));
  }
  private builtin(rows: DirectoryRow[]): ApplicationAdapter[] {
    const out: ApplicationAdapter[] = [];
    const piMatches = rows.filter(r => r.name === 'pi');
    if (piMatches.length > 1) throw Error('Ambiguous Pi application');
    const pi = piMatches[0];
    if (pi) {
      this.safeTarget(pi, 'models');
      // Explicit reviewed adapter: pi.models discovers model options without calling a model. No other pi tools.
      out.push({ id: `builtin:pi.models:${coreDigest([pi.id, pi.activeHash])}`, moduleId: pi.id, activeHash: pi.activeHash,
        tool: 'models', effect: 'read', params: {}, description: 'Discover locally configured Pi model options without model invocation',
        source: 'builtin', grantedBy: 'mind:reviewed-pi-models', grantedAt: 'builtin' });
    }
    const appsMatches = rows.filter(r => r.name === 'apps');
    if (appsMatches.length === 1) {
      const apps = appsMatches[0]!;
      this.safeTarget(apps, 'overview');
      out.push({ id: `builtin:apps.overview:${coreDigest([apps.id, apps.activeHash])}`, moduleId: apps.id, activeHash: apps.activeHash,
        tool: 'overview', effect: 'read', params: {}, description: 'Read official application center overview and local module ledger without remote fetch',
        source: 'builtin', grantedBy: 'mind:reviewed-apps-overview', grantedAt: 'builtin' });
    }
    for (const [name,tool,description] of [
      ['qq','auth-verification','Read QQ configuration, binding and connection status for the requested authentication check'],
      ['token-usage','verification-status','Read collection status and attribution counts for the requested usage check'],
    ]) {
      const matches=rows.filter(row=>row.name===name);
      if(matches.length!==1)continue;
      const row=matches[0]!;
      out.push({id:`builtin:${name}.${tool}:${coreDigest([row.id,row.activeHash])}`,moduleId:row.id,activeHash:row.activeHash,
        tool,effect:'read',params:{},description,source:'builtin',grantedBy:`mind:reviewed-${name}-verification`,grantedAt:'builtin'});
    }
    return out;
  }
  async list(access: CoreAccess): Promise<ApplicationAdapter[]> {
    if (!access?.subject || !['owner', 'runtime', 'application'].includes(access.role)) throw new CoreError('FORBIDDEN', 'Trusted access required');
    const rows = await this.directory(), builtins = this.builtin(rows);
    const pursuit = access.execution && this.service.store.read().pursuits.find(p => p.currentActor?.runRef === access.execution?.runRef);
    const used = pursuit ? new Set((this.db.query("SELECT json_extract(json,'$.receipt.adapterId') AS id FROM invocations WHERE json_extract(json,'$.receipt.pursuitId')=? AND json_extract(json,'$.receipt.effect')='write'").all(pursuit.id) as {id:string}[]).map(row=>row.id)) : undefined;
    return [...builtins, ...this.adapters().filter(a => !a.revokedAt && rows.some(r => r.id === a.moduleId && r.activeHash === a.activeHash) &&
      (a.effect === 'read' || access.role === 'owner' || pursuit?.id === a.pursuitId && !!used && !used.has(a.id)))];
  }
  async readOnlyTools(moduleId: string) {
    const info = await this.call('modules.describe', { moduleId });
    if (!isObject(info) || info.id !== moduleId || info.status !== 'active' || typeof info.name !== 'string' || typeof info.activeHash !== 'string')
      throw new CoreError('CONFLICT', 'The requested application is not active');
    const tools: { tool: string; description: string; inputSchema: Record<string, unknown> }[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
      const page = await this.call('modules.tools', { query: `${info.name}.`, limit: 100, ...(cursor ? { cursor } : {}) });
      if (!isObject(page) || !Array.isArray(page.items) || !(page.nextCursor == null || typeof page.nextCursor === 'string'))
        throw Error('Invalid application tool directory');
      // The directory lists candidates; only the exact target contract has admission.readOnly.
      for (const item of page.items) {
        if (!isObject(item) || item.hash !== info.activeHash || !isObject(item.target) ||
            item.target.moduleId !== moduleId || typeof item.target.tool !== 'string') continue;
        const target = { moduleId, tool: item.target.tool };
        const contract = await this.call('modules.tools', { target });
        if (!isObject(contract) || !isObject(contract.source) || contract.source.hash !== info.activeHash ||
            !isObject(contract.admission) || contract.admission.readOnly !== true ||
            typeof contract.description !== 'string' || !isObject(contract.inputSchema)) continue;
        tools.push({ tool: target.tool, description: contract.description, inputSchema: contract.inputSchema });
      }
      if (!page.nextCursor) return { moduleId, activeHash: info.activeHash, tools };
      cursor = page.nextCursor;
      if (seen.has(cursor)) throw Error('Repeated application tool directory cursor');
      seen.add(cursor);
    }
    throw Error('Application tool directory exceeds pagination bound');
  }
  /** Main exposes this only on its authenticated owner configuration path, after source review. */
  async grant(input: ApplicationGrantInput, access: CoreAccess): Promise<ApplicationAdapter> {
    owner(access);
    input = structuredClone({ moduleId: input.moduleId, activeHash: input.activeHash, tool: input.tool,
      effect: input.effect, params: input.params, description: input.description,
      ...(input.effect === 'write' ? { pursuitId: input.pursuitId, receiptTool: input.receiptTool } : {}),
      ...(input.requestParam !== undefined ? { requestParam: input.requestParam } : {}) });
    this.validate(input);
    const row = (await this.directory()).find(r => r.id === input.moduleId);
    if (!row || row.activeHash !== input.activeHash) throw new CoreError('CONFLICT', 'Exact active application version is required');
    this.safeTarget(row, input.tool);
    let pursuitDigest: string | undefined;
    if (input.effect === 'write') {
      this.safeTarget(row, input.receiptTool!);
      const pursuit = this.service.detail({ kind: 'pursuit', id: input.pursuitId! }, access);
      if (!pursuit.goal || ['done','ended'].includes(pursuit.status)) throw new CoreError('CONFLICT', 'Write grant requires a live pursuit');
      pursuitDigest = coreDigest({goal:pursuit.goal,criteria:pursuit.completionCriteria,scope:pursuit.scope,decision:pursuit.decisionRevision});
    }
    return this.db.transaction(() => {
      const id = `owner:${coreDigest({ moduleId: input.moduleId, activeHash: input.activeHash, tool: input.tool,
        effect: input.effect, params: input.params, description: input.description,
        ...(input.effect === 'write' ? { pursuitId: input.pursuitId, receiptTool: input.receiptTool, pursuitDigest } : {}),
        ...(input.requestParam ? { requestParam: input.requestParam } : {}) })}`;
      const matching = this.adapters().filter(a => a.id === id || a.id.startsWith(`${id}:`));
      const active = matching.find(a => !a.revokedAt);
      if (active) return active;
      // Reauthorization gets a distinct ID; old invocations cannot silently inherit a new grant.
      const adapter: ApplicationAdapter = { ...input, id: matching.length ? `${id}:${crypto.randomUUID()}` : id,
        source: 'owner', grantedBy: access.subject, grantedAt: new Date().toISOString(), ...(pursuitDigest ? { pursuitDigest } : {}) };
      this.db.query('INSERT INTO adapters(id,json) VALUES(?,?)').run(adapter.id, JSON.stringify(adapter));
      return adapter;
    }).immediate();
  }
  revoke(id: string, access: CoreAccess): ApplicationAdapter {
    owner(access); text(id, 'adapter ID', 512);
    const adapter = this.adapters().find(a => a.id === id); if (!adapter) throw new CoreError('NOT_FOUND', 'Owner adapter not found');
    if (!adapter.revokedAt) { adapter.revokedAt = new Date().toISOString(); this.db.query('UPDATE adapters SET json=? WHERE id=?').run(JSON.stringify(adapter), id); }
    return adapter;
  }
  private async resolve(id: string, call?: CoreCall): Promise<ApplicationAdapter & { applicationName: string }> {
    const rows = await this.directory(call), builtins = this.builtin(rows);
    const adapter = builtins.find(a => a.id === id) ?? this.adapters().find(a => a.id === id && !a.revokedAt);
    if (!adapter) throw new CoreError('FORBIDDEN', 'Adapter authorization missing or revoked');
    const row = rows.find(r => r.id === adapter.moduleId);
    if (!row || row.activeHash !== adapter.activeHash) throw new CoreError('CONFLICT', 'Application active version changed');
    return this.validateResolved(adapter, row, call);
  }
  private async validateResolved(adapter: ApplicationAdapter, row: DirectoryRow, call?: CoreCall) {
    this.validate(adapter); this.safeTarget(row, adapter.tool);
    if (adapter.source==='builtin' && ['auth-verification','verification-status'].includes(adapter.tool)) {
      const contract=await (call ?? this.call)('modules.tools',{target:{moduleId:adapter.moduleId,tool:adapter.tool}});
      if(!isObject(contract)||!isObject(contract.source)||contract.source.hash!==adapter.activeHash||
        !isObject(contract.admission)||contract.admission.readOnly!==true) throw new CoreError('FORBIDDEN','Reviewed verification tool is unavailable for the current version');
    }
    return { ...adapter, applicationName: row.name };
  }
  private async resolveRead(input: ApplicationInvokeInput, access: CoreAccess, call?: CoreCall) {
    if (!input.adapterId) throw new CoreError('INVALID_INPUT', 'An application adapter is required');
    return this.authorizeRead(await this.resolve(input.adapterId, call), input, access, call);
  }
  private async authorizeRead(adapter: ApplicationAdapter & { applicationName: string }, input: ApplicationInvokeInput, access: CoreAccess, call?: CoreCall) {
    if (adapter.effect !== (input.effect ?? 'read') || adapter.effect === 'write' && adapter.pursuitId !== input.pursuitId)
      throw new CoreError('FORBIDDEN', 'Adapter effect or pursuit does not match its authorization');
    if (adapter.effect === 'write') {
      const p = this.service.detail({kind:'pursuit',id:input.pursuitId},access);
      if (adapter.pursuitDigest !== coreDigest({goal:p.goal,criteria:p.completionCriteria,scope:p.scope,decision:p.decisionRevision}))
        throw new CoreError('CONFLICT', 'Write grant no longer matches the pursuit goal or decision');
    }
    const rule = adapter.requestParam;
    if (!rule) {
      if (input.fromReceipt !== undefined) throw new CoreError('INVALID_INPUT', 'Adapter does not bind a request parameter');
      return adapter;
    }
    const value = input.params?.[rule.name];
    text(value, 'request parameter', 2048);
    if (rule.kind === 'public-url') {
      const url = URL.parse(value);
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
        throw new CoreError('INVALID_INPUT', 'Expected a public URL without credentials, query or fragment');
    } else if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)) throw new CoreError('INVALID_INPUT', 'Expected a request identifier');
    if (clean(value) !== value) throw new CoreError('INVALID_INPUT', 'Sensitive request parameter');
    const pursuit = this.service.detail({ kind: 'pursuit', id: input.pursuitId }, access);
    const requested = pursuit.evidenceRefs.some(id => {
      const e = this.service.detail({ kind: 'evidence', id }, access);
      return e.actor === 'user' && e.kind === 'message' && scopeCovers(e.scope, pursuit.scope) && !e.retractedAt && !e.expiredAt &&
        e.content?.text?.split(/[\s<>"“”`，。；！？、]+/u).includes(value);
    });
    let recorded = false;
    if (input.fromReceipt !== undefined) {
      if (!rule.fromSameToolResponse) throw new CoreError('FORBIDDEN', 'Adapter does not authorize request parameters from receipts');
      text(input.fromReceipt, 'original application receipt', 256);
      const receipt = this.readReceipt(input.fromReceipt, access);
      const original = await this.resolve(receipt.adapterId, call);
      recorded = !original.requestParam && canonical(original.params) === canonical(adapter.params) && receipt.status === 'succeeded' && receipt.pursuitId === pursuit.id && receipt.moduleId === adapter.moduleId &&
        receipt.activeHash === adapter.activeHash && receipt.tool === adapter.tool && isObject(receipt.responseBody) && receipt.responseBody[rule.name] === value;
      if (!recorded) throw new CoreError('FORBIDDEN', 'Request identifier must match the original response from the same authorized tool and pursuit');
    }
    if (pursuit.reason !== 'explicit-goal' || (!requested && !recorded)) throw new CoreError('FORBIDDEN', 'Request parameter must come from live user evidence linked to this pursuit');
    return { ...adapter, params: { ...adapter.params, [rule.name]: value } };
  }
  private stored(ref: string): StoredInvocation {
    const row = this.db.query('SELECT json FROM invocations WHERE ref=?').get(ref) as { json: string } | null;
    if (!row) throw new CoreError('NOT_FOUND', 'Application receipt not found');
    return JSON.parse(row.json);
  }
  private save(stored: StoredInvocation) {
    // SQLite CAS preserves the first terminal result even across two adapter instances.
    this.db.query(`INSERT INTO invocations(ref,action_key,json) VALUES(?,?,?) ON CONFLICT(ref) DO UPDATE SET json=excluded.json
      WHERE json_extract(invocations.json,'$.receipt.status')='unknown'
        AND (json_extract(invocations.json,'$.receipt.contentWithdrawn') IS NULL OR json_extract(excluded.json,'$.receipt.contentWithdrawn')=1)`)
      .run(stored.receipt.ref, stored.receipt.actionKey, JSON.stringify(stored));
    const latest = this.stored(stored.receipt.ref);
    delete stored.guard; delete stored.access; delete stored.basis;
    Object.assign(stored, latest);
  }
  private basis(pursuitId: string, state: CoreState): NonNullable<StoredInvocation['basis']> {
    const p = state.pursuits.find(p => p.id === pursuitId);
    if (!p) throw new CoreError('NOT_FOUND', 'Application pursuit not found');
    const understandings = state.understandings.filter(u => p.understandingRefs.includes(u.id));
    return { scope: p.scope, understandingRefs: [...p.understandingRefs],
      evidenceRefs: [...new Set([...p.evidenceRefs, ...understandings.flatMap(u => [...u.supportingRefs, ...u.opposingRefs])])] };
  }
  private withdrawn(stored: StoredInvocation, state: CoreState): boolean {
    const r = stored.receipt, p = state.pursuits.find(p => p.id === r.pursuitId);
    if (r.contentWithdrawn || state.settings.restoreBlocked || !p || !p.goal) return true;
    const basis = stored.basis ?? this.basis(p.id, state);
    const evidenceRefs = new Set([...basis.evidenceRefs, ...p.evidenceRefs]);
    for (const id of new Set([...basis.understandingRefs, ...p.understandingRefs])) {
      const u = state.understandings.find(u => u.id === id);
      if (!u || u.status === 'retracted' || !u.value) return true;
      for (const ref of [...u.supportingRefs, ...u.opposingRefs]) evidenceRefs.add(ref);
    }
    return [...evidenceRefs].some(id => {
      const e = state.evidence.find(e => e.id === id); return !e || !!e.retractedAt || !!e.expiredAt;
    });
  }
  private visible(stored: StoredInvocation, access: CoreAccess) {
    const r = stored.receipt;
    const p = this.service.detail({ kind: 'pursuit', id: r.pursuitId }, access);
    const state = this.service.store.read();
    if (this.withdrawn(stored, state)) throw new CoreError('FORBIDDEN', 'Receipt visibility withdrawn');
    const basis = stored.basis ?? this.basis(p.id, state);
    if (!access.scopes.some(scope => scopeCovers(scope, basis.scope))) throw new CoreError('FORBIDDEN', 'Caller scope does not cover original receipt');
    // Read permission uses the caller's current scope and live evidence, not the original actor's responsibility.
    const evidenceRefs = new Set([...basis.evidenceRefs, ...p.evidenceRefs]);
    for (const id of new Set([...basis.understandingRefs, ...p.understandingRefs])) {
      const u = this.service.detail({ kind: 'understanding', id }, access);
      for (const ref of [...u.supportingRefs, ...u.opposingRefs]) evidenceRefs.add(ref);
    }
    for (const id of evidenceRefs) {
      const e = this.service.detail({ kind: 'evidence', id }, access);
      if (e.retractedAt || e.expiredAt || (e.sourceIdentity !== 'owner' && e.sourceIdentity !== 'mind-owner' &&
        !state.checkpoints.some(cp => cp.sourceIdentity === e.sourceIdentity && cp.epoch === e.epoch &&
          cp.scopeRevision === e.scopeRevision && cp.coverage.complete))) throw new CoreError('FORBIDDEN', 'Receipt evidence is no longer readable');
    }
  }
  readReceipt(ref: string, access: CoreAccess): ApplicationReceipt {
    const stored = this.stored(ref), receipt = stored.receipt; this.visible(stored, access);
    if (receipt.responseDigest && coreDigest(receipt.responseBody) !== receipt.responseDigest) throw Error('Application response digest mismatch');
    return receipt;
  }
  async compareRead(ref: string, pursuitId: string, fields: string[], access: CoreAccess, call: CoreCall, current: () => boolean) {
    const original = this.readReceipt(ref, access);
    if (original.effect !== 'read' || original.pursuitId !== pursuitId || original.status !== 'succeeded' || !original.responseDigest || original.focus)
      throw Error('The wait requires an exact successful application read from this pursuit');
    const stored = this.stored(ref), guard = stored.guard;
    const params = isObject(guard?.arguments) ? guard.arguments.params : undefined;
    if (!guard || !isObject(params) || coreDigest(params) !== original.argsDigest) throw Error('Original application arguments are unavailable');
    const authorize = async () => {
      const adapter = await this.resolveRead({ actionKey: original.actionKey, pursuitId, expectedRevision: guard.expectedRevision,
        expectedVisibilityRevision: guard.expectedVisibilityRevision, adapterId: original.adapterId, params, fromReceipt: stored.fromReceipt }, access, call);
      this.readReceipt(ref, access);
      if (!current() || adapter.moduleId !== original.moduleId || adapter.activeHash !== original.activeHash || adapter.tool !== original.tool || coreDigest(adapter.params) !== original.argsDigest)
        throw Error('Application observation authorization changed');
    };
    await authorize();
    const raw = await call({ moduleId: original.moduleId, tool: original.tool }, structuredClone(params),
      { expectedTarget: { moduleId: original.moduleId, hash: original.activeHash } });
    await authorize();
    if (replyStatus(raw) !== 'succeeded') return undefined;
    canonical(raw);
    const signature = (body: unknown) => coreDigest(fields.length ? fields.map(path => {
      let value = body;
      for (const key of path.split('.')) {
        if (!isObject(value) || !Object.hasOwn(value, key)) return [false];
        value = value[key];
      }
      return [true, value];
    }) : body);
    const digest = signature(clean(raw));
    return digest === signature(original.responseBody) ? null : digest;
  }
  /** Logical deletion from this private journal only; does not erase backups, other apps, or in-flight memory. */
  cleanupWithdrawn(): ApplicationCleanupResult {
    const result = this.db.transaction(() => {
      const state = this.service.store.read(); let scrubbed = 0, deferred = 0;
      const rows = this.db.query('SELECT ref,json FROM invocations').all() as { ref: string; json: string }[];
      for (const row of rows) {
        const stored = JSON.parse(row.json) as StoredInvocation;
        if (!this.withdrawn(stored, state)) continue;
        if (stored.receipt.status === 'unknown') deferred++;
        if (stored.receipt.contentWithdrawn) continue;
        delete stored.receipt.responseBody; delete stored.receipt.responseDigest;
        stored.receipt.contentWithdrawn = true;
        delete stored.guard; delete stored.access; delete stored.fromReceipt;
        // Exact original identities/digests and outcome remain; no command payload is needed for a forbidden retry.
        scrubbed += this.db.query('UPDATE invocations SET json=? WHERE ref=? AND json=?')
          .run(JSON.stringify(stored), row.ref, row.json).changes;
      }
      return { scrubbed, deferred };
    }).immediate();
    // Outside the write transaction. SQLite reports pinned readers; never delete/truncate WAL files manually.
    const checkpoint = this.db.query('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number };
    return { ...result, checkpoint: checkpoint.busy ? 'busy' : 'complete' };
  }
  private record(stored: StoredInvocation) {
    if (stored.receipt.contentWithdrawn || !stored.access) return;
    const r = stored.receipt;
    this.service.recordAction({ actionKey: `${r.actionKey}:application-outcome:${r.status}`,
      expectedVisibilityRevision: this.service.store.read().visibilityRevision, effectActionKey: r.actionKey,
      outcome: r.status === 'succeeded' ? 'succeeded' : r.status === 'unknown' ? 'unknown' : 'failed', originalReceiptRef: r.ref },
    { subject: 'mind:application-adapter', role: 'runtime', scopes: stored.access.scopes });
  }
  private async reconcileWrite(stored: StoredInvocation) {
    const r = stored.receipt;
    if (r.status !== 'unknown' || r.effect !== 'write' || !r.receiptTool) return;
    let raw: unknown;
    try {
      raw = await this.call({moduleId:r.moduleId,tool:r.receiptTool}, {operationKey:r.ref},
        {expectedTarget:{moduleId:r.moduleId,hash:r.activeHash}});
    } catch { return; }
    if (!isObject(raw) || raw.operationKey !== r.ref || (raw.outcome !== 'succeeded' && raw.outcome !== 'failed')) return;
    canonical(raw);
    const latest = this.db.transaction(() => {
      const original = this.stored(r.ref), receipt = original.receipt;
      if (receipt.status !== 'unknown') return original;
      receipt.status = raw.outcome === 'succeeded' ? 'succeeded' : 'failed';
      receipt.completedAt = new Date().toISOString();
      // A withdrawn pursuit retains effect identity and terminal status without retaining response content.
      if (!this.withdrawn(original, this.service.store.read())) {
        receipt.responseBody = clean(raw); receipt.responseDigest = coreDigest(receipt.responseBody);
      }
      this.db.query('UPDATE invocations SET json=? WHERE ref=?').run(JSON.stringify(original),r.ref);
      return original;
    }).immediate();
    this.record(latest);
  }
  writeRefs(pursuitId: string) {
    return (this.db.query("SELECT ref FROM invocations WHERE json_extract(json,'$.receipt.effect')='write' AND json_extract(json,'$.receipt.pursuitId')=? AND json_extract(json,'$.receipt.status') IN ('succeeded','failed')").all(pursuitId) as {ref:string}[]).map(row=>row.ref);
  }
  async reconcileWrites(runRef: string) {
    const rows = this.db.query("SELECT json FROM invocations WHERE json_extract(json,'$.receipt.effect')='write' AND json_extract(json,'$.receipt.runRef')=?").all(runRef) as {json:string}[];
    for (const row of rows) {
      const stored = JSON.parse(row.json) as StoredInvocation;
      if (this.inFlight.has(stored.receipt.actionKey)) return { settled:false, observed:false };
      await this.reconcileWrite(stored);
      const latest = this.stored(stored.receipt.ref);
      if (latest.receipt.status === 'unknown') return { settled:false, observed:false };
      this.record(latest);
    }
    return { settled:true, observed:rows.length>0 };
  }
  private readGoal(pursuit: Pursuit) {
    return coreDigest({ goal: pursuit.goal, criteria: pursuit.completionCriteria, scope: pursuit.scope });
  }
  private async advanceReadApproval(stored: StoredInvocation, dispatch: boolean) {
    const transport = this.readApproval!;
    const approval = stored.approval!;
    const receipt = stored.receipt;
    const target = { moduleId: receipt.moduleId, tool: receipt.tool };
    const arguments_ = stored.guard?.arguments;
    const params = isObject(arguments_) ? arguments_.params : undefined;
    const finish = (status: ApplicationReceipt['status'], reason?: ApplicationReceipt['reason'], body?: unknown) => {
      const latest = this.db.transaction(() => {
        const original = this.stored(receipt.ref);
        const result = original.receipt;
        if (result.status !== 'unknown') return;
        result.status = status;
        result.reason = reason;
        if (status !== 'unknown') result.completedAt = new Date().toISOString();
        if (body !== undefined && !result.contentWithdrawn) {
          result.responseBody = clean(body);
          result.responseDigest = coreDigest(result.responseBody);
        }
        const recorded = { ...original };
        if (status !== 'unknown') { delete original.guard; delete original.access; }
        this.save(original);
        return recorded;
      }).immediate();
      if (latest) this.record(latest);
    };
    const current = () => {
      const state = this.service.store.read();
      const p = state.pursuits.find(item => item.id === receipt.pursuitId);
      if (!p || !state.settings.enabled || p.paused || ['done', 'ended'].includes(p.status) ||
          this.pendingControl?.(p.id) || this.withdrawn(stored, state) || !stored.access ||
          !isObject(params) || coreDigest(params) !== receipt.argsDigest || this.readGoal(p) !== receipt.goalDigest ||
          (p.currentActor ? p.currentActor.runRef !== receipt.runRef || p.currentActor.stopRequested || p.revision !== receipt.pursuitRevision :
            p.revision !== receipt.pursuitRevision + 1)) return;
      return p;
    };
    const mayExpose = () => {
      if (!current()) return false;
      try { this.visible(stored, stored.access!); return true; }
      catch (error) {
        console.error(JSON.stringify({component:'mind',event:'read_approval_visibility_changed',ref:receipt.ref,
          error:error instanceof Error?redactSensitiveText(error.message,256):'Visibility check failed'}));
        return false;
      }
    };
    if (approval.dispatched) {
      const result = await transport.status(target, receipt.ref);
      if (result?.status === 'succeeded') {
        const status = replyStatus(result.output);
        finish(status, status === 'failed' ? 'application-error' : status === 'unknown' ? 'unknown-reply' : undefined,
          mayExpose() ? result.output : undefined);
        return;
      }
      if (result?.status === 'failed') return finish('failed', 'application-error');
      if (result) return;
    }
    if (this.pendingControl?.(receipt.pursuitId)) return;
    const expired = () => Date.parse(approval.expiresAt) <= Date.now();
    if (expired()) return finish('failed', 'read-expired');
    const decision = await transport.status('approvals.request', receipt.adapterId);
    if (expired() || decision?.error === 'Approval request expired') return finish('failed', 'read-expired');
    if (!mayExpose()) {
      if (decision?.status === 'queued' || decision?.status === 'running') return;
      if (decision?.status === 'waiting' && isObject(decision.output) && typeof decision.output.approval === 'string') {
        await transport.withdraw?.(decision.output.approval, 'Mind read authorization or task changed');
      }
      return finish('withheld', 'authorization-changed');
    }
    if (!decision) {
      await transport.request(receipt.adapterId, { title: `读取 ${receipt.applicationName}.${receipt.tool}`,
        detail: `允许此事项读取一次，目标版本 ${receipt.activeHash}。`, preview: canonical(params), expiresAt: approval.expiresAt });
      return;
    }
    if (decision.status === 'failed') return finish('failed', 'dispatch-exception');
    const outcome = isObject(decision.output) ? decision.output.decision : undefined;
    if (decision.status !== 'succeeded') return;
    if (outcome === 'denied') return finish('failed', 'read-denied');
    if (outcome !== 'approved') return finish('failed', 'invalid-result');
    if (!dispatch || current()?.currentActor) return;
    const contract = await this.call('modules.tools', { target });
    if (!isObject(contract) || !isObject(contract.source) || contract.source.hash !== receipt.activeHash ||
        !isObject(contract.admission) || contract.admission.readOnly !== true || !mayExpose())
      return finish('withheld', 'authorization-changed');
    if (expired()) return finish('failed', 'read-expired');
    const claimed = this.db.transaction(() => {
      const latest = this.stored(receipt.ref);
      if (latest.receipt.status !== 'unknown' || latest.receipt.contentWithdrawn || latest.approval?.dispatched && !approval.dispatched) return false;
      approval.dispatched = true;
      receipt.reason = 'unknown-reply';
      this.save(stored);
      return true;
    }).immediate();
    if (!claimed) return;
    const raw = await this.call(target, structuredClone(params) as Record<string, unknown>,
      { key: receipt.ref, expectedTarget: { moduleId: receipt.moduleId, hash: receipt.activeHash } });
    const status = replyStatus(raw);
    finish(status, status === 'failed' ? 'application-error' : status === 'unknown' ? 'unknown-reply' : undefined, mayExpose() ? raw : undefined);
  }
  async reconcileReadApprovals() {
    if (!this.readApproval) return;
    const rows = this.db.query(`SELECT json FROM invocations WHERE json_extract(json,'$.approval') IS NOT NULL
      AND json_extract(json,'$.receipt.status')='unknown'`).all() as { json: string }[];
    for (const row of rows) {
      const stored = JSON.parse(row.json) as StoredInvocation;
      const { actionKey, ref } = stored.receipt;
      if (this.inFlight.has(actionKey)) continue;
      this.inFlight.add(actionKey);
      try { await this.advanceReadApproval(stored, true); }
      catch (error) {
        console.error(JSON.stringify({ component: 'mind', event: 'read_approval_reconcile_failed', ref,
          error: error instanceof Error ? redactSensitiveText(error.message,256) : 'Unknown failure' }));
      } finally { this.inFlight.delete(actionKey); }
    }
  }
  approvedReadRefs(pursuitId: string) {
    return this.readApprovals(pursuitId, { subject: 'mind:application-adapter', role: 'runtime', scopes: [{}] })
      .filter(read => read.status === 'succeeded' && read.hasResult).map(read => read.ref);
  }
  readApprovals(pursuitId: string, access: CoreAccess) {
    const goal = this.readGoal(this.service.detail({ kind: 'pursuit', id: pursuitId }, access));
    const rows = this.db.query(`SELECT json FROM invocations WHERE json_extract(json,'$.approval') IS NOT NULL
      AND json_extract(json,'$.receipt.pursuitId')=? AND json_extract(json,'$.receipt.contentWithdrawn') IS NULL
      ORDER BY json_extract(json,'$.receipt.createdAt'), rowid`).all(pursuitId) as { json: string }[];
    return rows.map(row => JSON.parse(row.json) as StoredInvocation).filter(stored =>
      goal === stored.receipt.goalDigest && !this.withdrawn(stored, this.service.store.read()))
      .map(({ receipt, approval }) => ({ ref: receipt.ref, status: receipt.status, reason: receipt.reason, expiresAt: approval!.expiresAt, revision: receipt.pursuitRevision, hasResult: receipt.responseDigest !== undefined }));
  }
  private async readTarget(input: ApplicationInvokeInput, access: CoreAccess): Promise<ApplicationGrantInput & { id: string; applicationName: string; source?: ApplicationAdapter['source'] }> {
    const target = input.applicationTarget;
    if (!target || input.adapterId !== undefined || input.effect === 'write' || !access.execution)
      throw new CoreError('INVALID_INPUT', 'One-time approval requires an exact read target and an active Mind execution');
    text(target.moduleId, 'module ID', 512); text(target.tool, 'tool', 128);
    const rows = await this.directory();
    let row = rows.find(candidate => candidate.id === target.moduleId);
    if (!row) {
      const info = await this.call('modules.describe', { moduleId: target.moduleId });
      if (!isObject(info) || typeof info.name !== 'string' || typeof info.activeHash !== 'string' || info.status !== 'active')
        throw new CoreError('CONFLICT', 'The requested read application is no longer active');
      row = { id: target.moduleId, name: info.name, activeHash: info.activeHash };
    }
    this.safeTarget(row, target.tool);
    const candidates = [...this.builtin([row]), ...this.adapters()].filter(adapter =>
      adapter.moduleId === target.moduleId && adapter.activeHash === row.activeHash && adapter.tool === target.tool &&
      adapter.effect === 'read' && !adapter.revokedAt);
    const matching = candidates.filter(adapter => {
      const rule = adapter.requestParam;
      if (input.fromReceipt !== undefined && !rule?.fromSameToolResponse) return false;
      const authorized = rule ? { ...adapter.params, [rule.name]: input.params?.[rule.name] } : adapter.params;
      return (!rule || Object.hasOwn(input.params ?? {}, rule.name)) && canonical(input.params) === canonical(authorized);
    });
    if (matching.length) {
      const semantics = new Set(matching.map(adapter => canonical({ params: adapter.params, requestParam: adapter.requestParam ?? null })));
      if (semantics.size > 1) throw new CoreError('INVALID_INPUT', 'Select an explicit adapter ID for this application read');
      return this.authorizeRead(await this.validateResolved(matching[0]!, row), input, access);
    }
    if (input.fromReceipt !== undefined || input.focus !== undefined) throw new CoreError('INVALID_INPUT', 'This read requires a matching application adapter');
    if (candidates.some(adapter => adapter.source === 'builtin' && ['auth-verification', 'verification-status'].includes(adapter.tool)))
      throw new CoreError('INVALID_INPUT', 'Params differ from exact reviewed authorization');
    const contract = await this.call('modules.tools', { target });
    if (!isObject(contract) || !isObject(contract.source) || contract.source.hash !== row.activeHash ||
      !isObject(contract.admission) || contract.admission.readOnly !== true)
      throw new CoreError('FORBIDDEN', 'The requested application tool must declare itself read-only');
    if (!this.approveRead && !this.readApproval) throw new CoreError('FORBIDDEN','One-time application read approval is unavailable');
    const adapter = { id: `once:${coreDigest({ target, hash: row.activeHash, params: input.params, run: access.execution.runRef, action: input.actionKey })}`,
      moduleId: row.id, activeHash: row.activeHash, applicationName: row.name, tool: target.tool, params: input.params,
      effect: 'read' as const, description: 'One-time application read' };
    this.validate(adapter);
    return adapter;
  }
  async invoke(input: ApplicationInvokeInput, access: CoreAccess, deadlineAt?: string, checkExecution?: () => void): Promise<ApplicationReceipt> {
    // Freeze caller objects before any await: retries must preserve the exact original command.
    input = structuredClone(input); access = structuredClone(access);
    text(input.actionKey, 'action key', 400);
    if (!input.applicationTarget) text(input.adapterId, 'adapter ID', 512);
    const ref = `mind-application:${coreDigest(input.actionKey)}`;
    const prior = input.applicationTarget ? this.db.query('SELECT json FROM invocations WHERE ref=?').get(ref) as { json:string } | null : null;
    if (prior) {
      const original = JSON.parse(prior.json) as StoredInvocation;
      const { receipt } = original;
      if (original.approval) {
        if (!access.execution || receipt.actor !== access.execution.actor || receipt.runRef !== access.execution.runRef ||
            input.adapterId !== undefined || input.effect === 'write' || input.fromReceipt !== undefined || input.focus !== undefined ||
            receipt.pursuitId !== input.pursuitId || receipt.pursuitRevision !== input.expectedRevision ||
            receipt.visibilityRevision !== input.expectedVisibilityRevision || receipt.moduleId !== input.applicationTarget!.moduleId ||
            receipt.tool !== input.applicationTarget!.tool || receipt.argsDigest !== coreDigest(input.params)) {
          throw new CoreError('CONFLICT', 'Action key cannot change original application command');
        }
        return this.readReceipt(ref, access);
      }
    }
    if (this.inFlight.has(input.actionKey)) throw new CoreError('CONFLICT', 'Application read already in flight; query its receipt');
    this.inFlight.add(input.actionKey);
    try {
      const adapter = input.applicationTarget ? await this.readTarget(input, access) : await this.resolveRead(input, access);
      if (canonical(input.params) !== canonical(adapter.params)) throw new CoreError('INVALID_INPUT', 'Params differ from exact owner authorization');
      if (input.focus !== undefined) {
        // Projection is defined only for this reviewed response shape, never arbitrary owner tool replies.
        if (adapter.source !== 'builtin' || adapter.applicationName !== 'apps' || adapter.tool !== 'overview') throw new CoreError('INVALID_INPUT', 'Application focus requires the reviewed apps overview');
        if (!isObject(input.focus) || (!input.focus.moduleId && !input.focus.name)) throw new CoreError('INVALID_INPUT', 'Application focus requires moduleId or name');
        if (input.focus.moduleId !== undefined) text(input.focus.moduleId, 'focus module ID');
        if (input.focus.name !== undefined) text(input.focus.name, 'focus application name');
        input.focus = { ...(input.focus.moduleId ? { moduleId: input.focus.moduleId } : {}), ...(input.focus.name ? { name: input.focus.name } : {}) };
      }
      if (adapter.effect === 'write' && this.pendingControl?.(input.pursuitId)) throw new CoreError('CONFLICT', 'Pending user control holds the write');
      const guard: GuardActionInput = { actionKey: input.actionKey, pursuitId: input.pursuitId,
        expectedRevision: input.expectedRevision, expectedVisibilityRevision: input.expectedVisibilityRevision,
        target: adapter.effect === 'write' ? 'application-write' : 'application-read', arguments: { adapterId: adapter.id, moduleId: adapter.moduleId, activeHash: adapter.activeHash,
          tool: adapter.tool, effect: adapter.effect, params: adapter.params, ...(input.focus ? { focus: input.focus } : {}) } };
      const hasOtherWrite = () => this.db.query("SELECT 1 FROM invocations WHERE json_extract(json,'$.receipt.adapterId')=? AND ref<>?").get(adapter.id,ref);
      if (adapter.effect === 'write' && hasOtherWrite()) throw new CoreError('CONFLICT', 'This one-use write grant already has an original invocation');
      const check = () => {
        checkExecution?.();
        if (this.pendingControl?.(input.pursuitId)) throw new CoreError('CONFLICT', 'A pending user control holds the read');
        this.service.checkAction(guard, access);
      };
      if (input.applicationTarget) {
        check();
        if (adapter.source === undefined && !this.readApproval) {
          if (!deadlineAt) throw new CoreError('CONFLICT', 'The original tool call deadline is unavailable');
          await this.approveRead!({ title: `读取 ${adapter.applicationName}.${adapter.tool}`,
            detail: `允许当前 Mind 调查读取一次。目标版本 ${adapter.activeHash}。仅在原工具调用仍有效时执行。`,
            preview: canonical(adapter.params) }, adapter.id, deadlineAt, check);
          check();
        }
      }
      this.service.guardAction(guard, access);
      const intentDigest = coreDigest({ guard, subject: access.subject, role: access.role, execution: access.execution });
      let originalDispatch = false;
      const stored = this.db.transaction(() => {
        const prior = this.db.query('SELECT json FROM invocations WHERE ref=?').get(ref) as { json: string } | null;
        if (prior) {
          const original = JSON.parse(prior.json) as StoredInvocation;
          if (original.receipt.intentDigest !== intentDigest) throw new CoreError('CONFLICT', 'Action key cannot change original application command');
          return original;
        }
        if (adapter.effect === 'write' && hasOtherWrite()) throw new CoreError('CONFLICT', 'This one-use write grant already has an original invocation');
        const receipt: ApplicationReceipt = { ref, actionKey: input.actionKey, intentDigest, adapterId: adapter.id,
          moduleId: adapter.moduleId, activeHash: adapter.activeHash, tool: adapter.tool, effect: adapter.effect, argsDigest: coreDigest(adapter.params), ...(adapter.receiptTool ? { receiptTool: adapter.receiptTool } : {}),
          applicationName: clean(adapter.applicationName) as string, ...(input.focus ? { focus: input.focus } : {}),
          pursuitId: input.pursuitId, pursuitRevision: input.expectedRevision, visibilityRevision: input.expectedVisibilityRevision,
          actor: access.execution!.actor, runRef: access.execution!.runRef, createdAt: new Date().toISOString(), status: 'unknown' };
        if (adapter.effect === 'write') {
          const p = this.service.detail({kind:'pursuit',id:input.pursuitId},access);
          receipt.goalDigest = coreDigest({goal:p.goal,criteria:p.completionCriteria,scope:p.scope});
        }
        const prepared: StoredInvocation = { receipt, guard, access, fromReceipt: input.fromReceipt, basis: this.basis(input.pursuitId, this.service.store.read()) };
        if (adapter.source === undefined && this.readApproval) {
          const p = this.service.detail({ kind: 'pursuit', id: input.pursuitId }, access);
          receipt.goalDigest = this.readGoal(p);
          receipt.reason = 'awaiting-read-approval';
          prepared.approval = { expiresAt: new Date(Date.now() + 9 * 60_000).toISOString() };
        }
        this.save(prepared); originalDispatch = true; return prepared;
      }).immediate();
      if (stored.receipt.status !== 'unknown') { this.visible(stored, access); this.record(stored); return stored.receipt; }
      if (stored.receipt.contentWithdrawn || !stored.guard || !stored.access) throw new CoreError('FORBIDDEN', 'Receipt visibility withdrawn; original outcome may still be unknown');
      this.record(stored);
      if (stored.approval) {
        await this.advanceReadApproval(stored, false);
        return this.readReceipt(ref, access);
      }
      if (adapter.effect === 'write') {
        if (originalDispatch) {
          try { await this.call({moduleId:adapter.moduleId,tool:adapter.tool}, structuredClone(adapter.params),
            {key:ref,expectedTarget:{moduleId:adapter.moduleId,hash:adapter.activeHash}}); }
          catch { /* Only the application receipt establishes the effect. */ }
        }
        await this.reconcileWrite(stored);
        return this.readReceipt(ref,access);
      }
      // An unknown read can repeat only this persisted original command and key.
      if (adapter.source === 'owner' && !this.adapters().some(item => item.id === adapter.id && !item.revokedAt))
        throw new CoreError('FORBIDDEN','Adapter authorization was revoked');
      this.visible(stored, access);
      let raw: unknown;
      try { raw = await this.call({ moduleId: stored.receipt.moduleId, tool: stored.receipt.tool },
        structuredClone(adapter.params), { key: `mind-application:${coreDigest(input.actionKey)}`,
          expectedTarget: { moduleId: stored.receipt.moduleId, hash: stored.receipt.activeHash },
          ...(input.applicationTarget && deadlineAt ? { timeoutMs: Math.max(1, Date.parse(deadlineAt) - Date.now() - 1500) } : {}) }); }
      catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        const reason = error && typeof error === 'object' && 'reason' in error ? error.reason : undefined;
        const safeCode = typeof code === 'string' && ['unknown','unavailable','forbidden','conflict','not_found','invalid','failed','cycle'].includes(code) ? code : 'unknown';
        const rejected = input.applicationTarget && (reason === 'not_dispatched' || ['forbidden','conflict','not_found','invalid','cycle'].includes(safeCode));
        console.error(JSON.stringify({ component: 'mind', event: 'application_dispatch_exception', ref, code: safeCode, notDispatched: reason === 'not_dispatched' }));
        if (rejected) { stored.receipt.status = 'failed'; stored.receipt.completedAt = new Date().toISOString(); }
        // A previous unknown observation is not the result of this failed attempt.
        delete stored.receipt.responseBody; delete stored.receipt.responseDigest;
        stored.receipt.reason = 'dispatch-exception'; this.save(stored); this.record(stored); return this.readReceipt(ref, access);
      }
      // Every await that can change authority is followed by directory, registry, then synchronous core guard checks.
      try {
        if (input.applicationTarget) check();
        if (adapter.source !== undefined) {
          const current = await this.resolveRead({ ...input, adapterId: adapter.id }, access);
          if (current.moduleId !== adapter.moduleId || current.activeHash !== adapter.activeHash) throw Error('Application active version changed');
          this.service.guardAction(stored.guard, access);
        }
      }
      catch {
        console.error(JSON.stringify({ component: 'mind', event: 'application_response_withheld', reason: 'Adapter/version/core authorization revalidation failed' }));
        stored.receipt.status = 'withheld'; stored.receipt.reason = 'authorization-changed';
        stored.receipt.completedAt = new Date().toISOString(); this.save(stored); this.record(stored);
        throw new CoreError('CONFLICT', `Application response withheld after authorization changed; receipt ${ref}`);
      }
      const r = stored.receipt;
      // Each observation belongs to this actual reply; a retry must not reuse an older unknown body.
      delete r.responseBody; delete r.responseDigest; delete r.reason;
      if (raw === undefined) {
        r.reason = 'unknown-reply'; this.save(stored); return this.readReceipt(ref, access);
      }
      let body: unknown;
      try {
        canonical(raw);
        body = clean(raw);
      } catch (error) {
        r.status = 'failed'; r.reason = 'invalid-result';
        console.error(JSON.stringify({ component: 'mind', event: 'application_result_rejected', reason: r.reason, error: error instanceof Error ? error.message : String(error) }));
        r.completedAt = new Date().toISOString(); this.save(stored); this.record(stored); return this.readReceipt(ref, access);
      }
      const status = replyStatus(raw);
      if (status === 'unknown') {
        r.reason = 'unknown-reply'; r.responseBody = body; r.responseDigest = coreDigest(body);
        this.save(stored); return this.readReceipt(ref, access);
      }
      r.status = status;
      if (r.status === 'failed') r.reason = 'application-error'; else delete r.reason;
      r.responseBody = body; r.responseDigest = coreDigest(body); r.completedAt = new Date().toISOString();
      this.save(stored); this.record(stored); return this.readReceipt(ref, access);
    } finally { this.inFlight.delete(input.actionKey); }
  }
  close() { this.db.close(); }
}
