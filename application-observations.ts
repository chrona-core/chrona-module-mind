import { z } from 'zod';
import { coreDigest, evidenceId, type CoreMindStore } from './core-store';
import { ingestApplicationOperation, type SourceIngestor } from './core-sources';
import { CoreError } from './core-types';

const timestamp = z.iso.datetime({ precision: 3 });
const pointId = z.string().regex(/^[a-z][a-z0-9_.-]{1,79}$/);
const eventId = z.string().regex(/^[fs][a-f0-9]{64}$/);
const reportFields = z.object({ pointId, eventId, count: z.number().int().min(1).max(10_000), firstAt: timestamp, lastAt: timestamp }).strict();
const wireReportFields = reportFields.partial({ lastAt: true });
const validReportTiming = (report: z.infer<typeof wireReportFields>) => report.eventId.startsWith('f')
  ? report.count === 1 && (report.lastAt === undefined || report.firstAt === report.lastAt)
  : report.lastAt !== undefined && report.firstAt <= report.lastAt;
const reportSchema = wireReportFields.refine(validReportTiming);
const requiredFields = ['pointId', 'eventId', 'count', 'firstAt'] as const;
const inventory = z.object({ schema: z.literal(1), points: z.array(z.object({
  id: pointId, operation: z.string().min(1).max(200), trigger: z.string().min(1).max(300), source: z.string().min(1).max(256),
  symbol: z.string().regex(/^[\w$]+$/), fields: z.array(z.enum([...requiredFields, 'lastAt'])).max(5)
    .refine(fields => requiredFields.every(field => fields.includes(field)) && new Set(fields).size === fields.length),
  windowMs: z.number().int().min(1000).max(86_400_000), maxCount: z.number().int().min(1).max(10_000),
}).strict()).max(32) }).strict().refine(value => new Set(value.points.map(point => point.id)).size === value.points.length);
type Caller = { moduleId: string; hash: string; module: string };
type Report = z.infer<typeof reportFields>;
const storedSchema = z.object({ applicationId: z.string(), applicationVersion: z.string(), observation: reportFields.refine(validReportTiming) });
function storedObservation(text: string) {
  try {
    const parsed = storedSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch (error) {
    console.error(JSON.stringify({ component: 'mind', event: 'stored_observation_invalid', reason: error instanceof SyntaxError ? 'invalid_json' : 'failed' }));
    return undefined;
  }
}
type Reason = 'missing_inventory' | 'invalid_fields' | 'unknown_point' | 'conflict' | 'capacity';
const defaults = { windowMs: 60_000, moduleLimit: 12, pointLimit: 4, ruleIssueThreshold: 3 };

const contradictionId = (id: string) => `observation-contradicted:${id}`;
export const isObservationContradiction = (eventId: string) => /^observation-contradicted:f[a-f0-9]{64}$/.test(eventId);

const executionStatus = z.object({
  executionObservationId: eventId,
  execution: z.object({ state: z.literal('finished'), active: z.literal(false), terminalConfirmed: z.literal(true) }),
});

export function recordObservationContradiction(store: CoreMindStore, service: SourceIngestor, caller: Caller, response: unknown) {
  const status = executionStatus.safeParse(response);
  if (!status.success || !status.data.executionObservationId.startsWith('f')) return;
  const id = status.data.executionObservationId;
  const source = `application:${caller.moduleId}`;
  const original = store.inspect(tx => tx.get('evidence', evidenceId(source, 'application-operations-v1', id)));
  if (!original?.observationPoint || !original.content?.text || original.retractedAt || original.expiredAt) return;
  const data = storedObservation(original.content.text);
  if (!data || data.observation.count !== 1 || data.observation.eventId !== id || data.applicationVersion !== caller.hash) return;
  return ingestApplicationOperation(store, service, caller, {
    eventId: contradictionId(id),
    operation: 'QQ observation contradicted by confirmed execution success', outcome: 'succeeded', parentEventId: id,
  });
}

export class ApplicationObservations {
  private inventories = new Map<string, { hash: string; inventory: z.infer<typeof inventory> }>();
  private rejections = new Map<string, { window: number; counts: Partial<Record<Reason, number>> }>();

  constructor(private store: CoreMindStore, private service: SourceIngestor, private clock = Date.now, private limits = defaults) {}

  register(moduleId: string, hash: string, value: unknown) {
    const parsed = inventory.safeParse(value);
    if (!parsed.success) throw new Error('Invalid observation inventory');
    this.inventories.set(moduleId, { hash, inventory: parsed.data });
  }

  needsInventory(moduleId: string, hash: string) {
    return this.inventories.get(moduleId)?.hash !== hash;
  }

  receive(caller: Caller, input: unknown, structuredTransport = typeof input !== 'string') {
    let value: unknown = input;
    try {
      if (!structuredTransport && typeof input === 'string') value = JSON.parse(input);
    } catch (error) {
      console.error(JSON.stringify({ component: 'mind', event: 'observation_parse_failed', reason: error instanceof SyntaxError ? 'invalid_json' : 'failed' }));
      value = undefined;
    }
    const object = value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
    const declared = this.inventories.get(caller.moduleId);
    const current = declared?.hash === caller.hash ? declared : undefined;
    const structured = object && ['pointId', 'count', 'firstAt', 'lastAt'].some(key => Object.hasOwn(object, key));
    // The exact-version inventory route cannot distinguish legacy QQ from a failed inventory lookup.
    if (!structuredTransport && object && !structured && !current && caller.module !== 'qq') {
      return ingestApplicationOperation(this.store, this.service, caller, value);
    }
    const time = this.clock(), at = new Date(time).toISOString(), window = Math.floor(time / this.limits.windowMs);
    const reject = (reason: Reason, retryable = false) => {
      for (const [id, stats] of this.rejections) if (stats.window !== window) this.rejections.delete(id);
      if (this.rejections.size < 256 || this.rejections.has(caller.moduleId)) {
        const stats = this.rejections.get(caller.moduleId) ?? { window, counts: {} };
        const count = Math.min(Number.MAX_SAFE_INTEGER, (stats.counts[reason] ?? 0) + 1);
        stats.counts[reason] = count;
        this.rejections.set(caller.moduleId, stats);
        if (count === this.limits.ruleIssueThreshold && ['invalid_fields', 'conflict', 'capacity'].includes(reason)) {
          try {
            ingestApplicationOperation(this.store, this.service, caller, {
              eventId: `observation-rule:${coreDigest([caller.moduleId, caller.hash, reason, window])}`,
              operation: 'Application observation intake rule', outcome: 'failed', detail: reason,
            }, at);
          } catch (error) {
            console.error(JSON.stringify({ component: 'mind', event: 'observation_rule_issue_record_failed', reason,
              code: error instanceof CoreError ? error.code : 'failed' }));
          }
        }
      }
      return { error: { code: retryable ? 'unavailable' : 'invalid', message: reason } };
    };
    if (!object || !structuredTransport && (structured || current)) return reject('invalid_fields');
    if (!structuredTransport) return reject('missing_inventory', true);
    const parsed = reportSchema.safeParse(value);
    if (!parsed.success) return reject('invalid_fields');
    if (!current) return reject('missing_inventory', true);
    const point = current.inventory.points.find(p => p.id === parsed.data.pointId);
    if (!point) return reject('unknown_point');
    if (point.fields.includes('lastAt') !== (parsed.data.lastAt !== undefined)) return reject('invalid_fields');
    const report: Report = { ...parsed.data, lastAt: parsed.data.lastAt ?? parsed.data.firstAt };
    const source = `application:${caller.moduleId}`;
    const previous = this.store.inspect(tx => tx.get('evidence', evidenceId(source, 'application-operations-v1', report.eventId)));
    if (previous) {
      if (!previous.observationPoint || previous.retractedAt || previous.expiredAt || !previous.content?.text) return reject('conflict');
      const persisted = storedObservation(previous.content.text);
      return persisted?.applicationVersion === caller.hash
        && Object.entries(report).every(([key, field]) => persisted.observation[key as keyof Report] === field)
        ? { accepted: true, eventId: report.eventId } : reject('conflict');
    }
    if (report.count > point.maxCount) return reject('invalid_fields');
    const inWindow = this.store.inspect(tx => tx.applicationObservationPoints(source, new Date(window * this.limits.windowMs).toISOString(), this.limits.moduleLimit));
    if (inWindow.length >= this.limits.moduleLimit) return reject('capacity');
    if (inWindow.filter(id => id === point.id).length >= this.limits.pointLimit) return reject('capacity');
    return ingestApplicationOperation(this.store, this.service, caller, { eventId: report.eventId, operation: point.operation, outcome: 'failed' }, at, report);
  }

  view() {
    const stats = new Map<string, { moduleId: string; hash: string; pointId: string; count: number; contradicted: number; firstAt: string; lastAt: string }>();
    this.store.inspect(tx => {
      for (const e of tx.list('evidence')) {
        if (!e.observationPoint || !e.content?.text || e.retractedAt || e.expiredAt) continue;
        const data = storedObservation(e.content.text);
        if (!data) continue;
        const r = data.observation, key = JSON.stringify([data.applicationId, data.applicationVersion, r.pointId]);
        const item = stats.get(key) ?? { moduleId: data.applicationId, hash: data.applicationVersion, pointId: r.pointId, count: 0, contradicted: 0, firstAt: r.firstAt, lastAt: r.lastAt };
        item.count += r.count;
        if (r.eventId.startsWith('f')) {
          const correction = tx.get('evidence', evidenceId(e.sourceIdentity, e.epoch, contradictionId(r.eventId)));
          if (correction && !correction.expiredAt && !correction.retractedAt) item.contradicted++;
        }
        if (r.firstAt < item.firstAt) item.firstAt = r.firstAt;
        if (r.lastAt > item.lastAt) item.lastAt = r.lastAt;
        stats.set(key, item);
      }
    });
    const window = Math.floor(this.clock() / this.limits.windowMs);
    return { observedFailures: [...stats.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt)).slice(0, 50),
      rejected: [...this.rejections].filter(([, value]) => value.window === window).map(([moduleId, value]) => ({ moduleId, ...value.counts })) };
  }
}
