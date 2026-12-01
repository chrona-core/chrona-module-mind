import { expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApplicationObservations, recordObservationContradiction } from './application-observations';
import { CoreMindStore } from './core-store';
import { CoreMindService } from './core-service';

const qq = { moduleId: 'qq-id', hash: 'version-a', module: 'qq' };
const first = Date.parse('2026-11-22T10:00:00.000Z');
const inventory = { schema: 1, points: [{ id: 'qq.execution_failed', operation: 'QQ message execution',
  trigger: 'Confirmed failed execution', source: 'agent-conversations.ts', symbol: 'refresh',
  fields: ['pointId', 'eventId', 'count', 'firstAt', 'lastAt'], windowMs: 60_000, maxCount: 1000 }] };
function fixture(run: (input: { store: CoreMindStore; mind: ApplicationObservations; now: () => number; advance: (ms: number) => void }) => unknown) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mind-observations-'));
    const store = new CoreMindStore(dir);
    let time = first;
    const now = () => time;
    const mind = new ApplicationObservations(store, new CoreMindService(store), now, { windowMs: 60_000, moduleLimit: 2, pointLimit: 1, ruleIssueThreshold: 3 });
    try { await run({ store, mind, now, advance: ms => { time += ms; } }); }
    finally { store.close(); rmSync(dir, { recursive: true }); }
  };
}

test('QQ summary replay after receipt loss preserves the observed count and times', fixture(({ mind, advance }) => {
  mind.register(qq.moduleId, qq.hash, inventory);
  const pointId = 'qq.execution_failed', firstAt = new Date(first).toISOString();
  const initial = { pointId, eventId: `f${'0'.repeat(64)}`, count: 1, firstAt, lastAt: firstAt };
  expect(mind.receive(qq, initial)).toEqual({ accepted: true, eventId: initial.eventId });
  advance(60_000);
  const summary = { pointId, eventId: `s${'1'.repeat(64)}`, count: 9, firstAt: new Date(first + 1000).toISOString(), lastAt: new Date(first + 9000).toISOString() };
  const accepted = mind.receive(qq, summary);
  expect(accepted).toEqual({ accepted: true, eventId: summary.eventId });
  expect(mind.receive(qq, summary)).toEqual(accepted);
  expect(mind.receive(qq, { ...summary, count: 8 })).toMatchObject({ error: { message: 'conflict' } });
  expect(mind.view().observedFailures).toEqual([{ moduleId: qq.moduleId, hash: qq.hash, pointId: 'qq.execution_failed', count: 10, contradicted: 0,
    firstAt: new Date(first).toISOString(), lastAt: new Date(first + 9000).toISOString() }]);
}));

test('each exact version enforces its declared lastAt field and keeps the payload bounded', fixture(({ mind, advance }) => {
  const point = inventory.points[0]!;
  const timestamp = new Date(first).toISOString();
  const initial = { pointId: point.id, eventId: `f${'a'.repeat(64)}`, count: 1, firstAt: timestamp };
  const upgraded = { ...qq, hash: 'version-b' };

  mind.register(qq.moduleId, qq.hash, inventory);
  expect(mind.receive(qq, initial)).toMatchObject({ error: { message: 'invalid_fields' } });
  expect(mind.receive(qq, { ...initial, lastAt: timestamp })).toMatchObject({ accepted: true });
  expect(mind.receive(upgraded, initial)).toMatchObject({ error: { message: 'missing_inventory' } });

  advance(60_000);
  mind.register(upgraded.moduleId, upgraded.hash, { schema: 1, points: [{ ...point, fields: point.fields.filter(field => field !== 'lastAt') }] });
  const next = { ...initial, eventId: `f${'b'.repeat(64)}`, firstAt: new Date(first + 60_000).toISOString() };
  expect(mind.receive(upgraded, { ...next, lastAt: next.firstAt })).toMatchObject({ error: { message: 'invalid_fields' } });
  expect(mind.receive(upgraded, initial)).toMatchObject({ error: { message: 'conflict' } });
  const accepted = mind.receive(upgraded, next);
  expect(accepted).toEqual({ accepted: true, eventId: next.eventId });
  expect(mind.receive(upgraded, next)).toEqual(accepted);
  expect(mind.receive(upgraded, { ...next, lastAt: next.firstAt })).toMatchObject({ error: { message: 'invalid_fields' } });
  const summary = { ...next, eventId: `s${'c'.repeat(64)}`, count: 2 };
  expect(mind.receive(upgraded, summary)).toMatchObject({ error: { message: 'invalid_fields' } });
  expect(mind.receive(upgraded, { ...summary, lastAt: next.firstAt })).toMatchObject({ error: { message: 'invalid_fields' } });
  expect(mind.receive(qq, { ...initial, lastAt: timestamp })).toMatchObject({ error: { message: 'missing_inventory' } });
  expect(mind.view().observedFailures).toEqual([
    { moduleId: qq.moduleId, hash: upgraded.hash, pointId: point.id, count: 1, contradicted: 0, firstAt: next.firstAt, lastAt: next.firstAt },
    { moduleId: qq.moduleId, hash: qq.hash, pointId: point.id, count: 1, contradicted: 0, firstAt: timestamp, lastAt: timestamp },
  ]);
}));

test('legacy input is still accepted for other applications and unknown QQ versions cannot bypass validation', fixture(({ store, mind }) => {
  const legacy = { eventId: 'prior', outcome: 'failed', operation: 'legacy operation' };
  const legacyInput = JSON.stringify(legacy);
  expect(mind.receive(qq, legacyInput)).toEqual({ error: { code: 'unavailable', message: 'missing_inventory' } });
  mind.register(qq.moduleId, qq.hash, inventory);
  expect(mind.receive(qq, legacyInput)).toEqual({ error: { code: 'invalid', message: 'invalid_fields' } });
  expect(mind.receive({ ...qq, hash: 'unknown' }, legacyInput)).toEqual({ error: { code: 'unavailable', message: 'missing_inventory' } });
  expect(store.read().evidence).toEqual([]);

  const other = { ...qq, moduleId: 'other-id', module: 'other' };
  expect(mind.receive(other, legacy)).toMatchObject({ error: { message: 'invalid_fields' } });
  expect(mind.receive(other, legacyInput)).toEqual({ accepted: true, eventId: legacy.eventId });
  expect(store.read().evidence).toHaveLength(1);
  expect(mind.view().observedFailures).toEqual([]);
}));

test('rejections are bounded by module and reason; replay preserves the original receipt', fixture(({ store, mind }) => {
  const point = inventory.points[0]!;
  const timestamp = new Date(first).toISOString();
  const report = { pointId: point.id, eventId: `f${'0'.repeat(64)}`, count: 1, firstAt: timestamp, lastAt: timestamp };
  const legacy = { eventId: 'prior', outcome: 'failed', operation: 'legacy operation' };
  expect(mind.receive(qq, report)).toMatchObject({ error: { message: 'missing_inventory' } });
  mind.register(qq.moduleId, qq.hash, inventory);
  expect(mind.receive(qq, legacy)).toMatchObject({ error: { message: 'invalid_fields' } });
  expect(mind.receive(qq, { ...report, page: 'private-test-marker' })).toMatchObject({ error: { message: 'invalid_fields' } });
  expect(mind.receive(qq, JSON.stringify(report))).toMatchObject({ error: { message: 'invalid_fields' } });
  const accepted = mind.receive(qq, report);
  expect(accepted).toMatchObject({ accepted: true });
  for (let i = 1; i <= 3; i++) expect(mind.receive(qq, { ...report, eventId: `s${String(i).repeat(64)}` })).toMatchObject({ error: { message: 'capacity' } });
  for (let i = 1; i <= 3; i++) expect(mind.receive(qq, { ...report, eventId: `s${String(i).repeat(64)}`, pointId: `unknown.${i}` })).toMatchObject({ error: { message: 'unknown_point' } });
  expect(mind.receive(qq, report)).toEqual(accepted);
  expect(mind.view().rejected).toEqual([{ moduleId: qq.moduleId, missing_inventory: 1, invalid_fields: 3, capacity: 3, unknown_point: 3 }]);
  expect(store.read().evidence.filter(e => e.content?.text?.includes('Application observation intake rule'))).toHaveLength(2);
  expect(JSON.stringify(store.read())).not.toContain('private-test-marker');
  const other = { ...qq, moduleId: 'other-id', module: 'other' };
  expect(mind.receive(other, JSON.stringify({ ...legacy, detail: 'token:legacy-test-value' }))).toMatchObject({ accepted: true });
  expect(mind.view().observedFailures).toHaveLength(1);
  mind.register(other.moduleId, other.hash, inventory);
  expect(mind.receive(other, report)).toMatchObject({ accepted: true });
  const upgraded = { ...qq, hash: 'version-b' };
  expect(mind.receive(upgraded, report)).toMatchObject({ error: { message: 'missing_inventory' } });
  mind.register(qq.moduleId, upgraded.hash, { schema: 1, points: [{ ...point, maxCount: 1 }] });
  expect(mind.receive(upgraded, { ...report, eventId: `s${'f'.repeat(64)}`, count: 2 })).toMatchObject({ error: { message: 'invalid_fields' } });
}));

test('forbidden QQ data never appears in evidence, receipts or Mind diagnostics', fixture(({ store, mind }) => {
  const diagnostic = spyOn(console, 'error').mockImplementation(() => {});
  try {
    mind.register(qq.moduleId, qq.hash, inventory);
    const at = new Date(first).toISOString();
    const report = { pointId: inventory.points[0]!.id, eventId: `f${'0'.repeat(64)}`, count: 1, firstAt: at, lastAt: at };
    const markers = ['private-body-marker', 'private-token-marker', 'private-error-marker', 'private-page-marker', 'private-operation-marker', 'private-detail-marker'] as const;
    const [body, token, exception, page, operation, detail] = markers;
    const receipts = [
      mind.receive(qq, { ...report, body, credential: token, exception, page, operation, detail }),
      mind.receive(qq, JSON.stringify({ ...report, [body]: token })),
      mind.receive(qq, `{"page":"${page}`),
    ];
    expect(receipts).toEqual(Array.from({ length: 3 }, () => ({ error: { code: 'invalid', message: 'invalid_fields' } })));
    expect(diagnostic).toHaveBeenCalledWith(JSON.stringify({ component: 'mind', event: 'observation_parse_failed', reason: 'invalid_json' }));
    const evidence = store.read().evidence;
    expect(evidence).toHaveLength(1);
    expect(JSON.parse(evidence[0]!.content!.text!)).toMatchObject({ operation: 'Application observation intake rule', detail: 'invalid_fields' });
    const captured = JSON.stringify({ evidence, receipts, diagnostics: diagnostic.mock.calls });
    for (const marker of markers) expect(captured).not.toContain(marker);
  } finally { diagnostic.mockRestore(); }
}));

test('confirmed success only contradicts the same first report', fixture(({ store, mind, advance }) => {
  const service = new CoreMindService(store);
  mind.register(qq.moduleId, qq.hash, inventory);
  const eventId = `f${createHash('sha256').update('run-0').digest('hex')}`;
  const at = new Date(first).toISOString();
  const report = { pointId: 'qq.execution_failed', eventId, count: 1, firstAt: at, lastAt: at };
  expect(mind.receive(qq, report)).toMatchObject({ accepted: true });
  const evidence = { executionObservationId: eventId, execution: { state: 'finished', terminalConfirmed: true, active: false } };
  const record = (response: unknown) => recordObservationContradiction(store, service, qq, response);
  expect(record({ executionObservationId: eventId, delivery: 'platform-accepted' })).toBeUndefined();
  expect(record({ ...evidence, executionObservationId: `f${'f'.repeat(64)}` })).toBeUndefined();
  advance(60_000);
  const summaryId = `s${eventId.slice(1)}`;
  expect(mind.receive(qq, { ...report, eventId: summaryId })).toMatchObject({ accepted: true });
  expect(record({ ...evidence, executionObservationId: summaryId })).toBeUndefined();
  expect(record(evidence)).toMatchObject({ accepted: true });
  expect(record(evidence)).toMatchObject({ accepted: true });
  expect(store.read().evidence.filter(e => e.kind === 'result')).toHaveLength(1);
  expect(mind.view().observedFailures[0]).toMatchObject({ count: 2, contradicted: 1 });
}));
