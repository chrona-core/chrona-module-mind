import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fc from "fast-check";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoreActions } from "./core-actions";
import { CoreRuntime } from "./core-runtime";
import { CoreMindService } from "./core-service";
import { CoreSources, type SourceCall } from "./core-sources";
import { CoreMindStore, evidenceId } from "./core-store";
import type { CoreAccess, Evidence, SourceCheckpoint } from "./core-types";

const now = "2026-11-13T12:00:00.000Z";
const identity = { moduleId: "fixture-chat", hash: "approved-chat" };
const source = { ...identity, epoch: "chat-epoch" };
const owner: CoreAccess = { subject: "owner", role: "owner", scopes: [{}] };
const scope = (revision = 1, startCursor = "0") => ({ epoch: source.epoch, revision, startCursor, enabled: true });
const complete = { complete: true };

function event(cursor: number, options: {
  objectId?: string; revision?: number; scopeRevision?: number;
  root?: string; kind?: "message" | "operation"; objectKind?: "message" | "execution"; text?: string;
} = {}) {
  const id = `event-${cursor}`;
  const { objectId = id, revision = 1, scopeRevision = 1,
    root = "conversation", kind = "message", objectKind = "message", text = `message ${cursor}` } = options;
  return {
    id, cursor: String(cursor), object: { kind: objectKind, id: objectId, revision }, kind,
    origin: { rootId: root }, actor: kind === "message" ? "user" : "application",
    occurredAt: now, receivedAt: now, scopeRevision, content: { text, truncated: false },
  };
}

type Event = ReturnType<typeof event>;

function feed(events: Event[], nextCursor: string, hasMore = false, scopeRevision = 1) {
  return { source, events, nextCursor, hasMore, scopeRevision, capturedAt: now, coverage: complete };
}

function transport(read: (tool: string, args: Record<string, unknown>) => unknown): SourceCall {
  return async ({ moduleId, tool }, args) => {
    expect(moduleId).toBe(identity.moduleId);
    return read(tool, args);
  };
}

function observations(after: unknown, events: Event[], size = 50) {
  if (typeof after !== "string") throw new Error("Expected a string feed cursor");
  const remaining = events.filter(item => BigInt(item.cursor) > BigInt(after));
  const page = remaining.slice(0, size);
  return feed(page, page.at(-1)?.cursor ?? after, remaining.length > size);
}

function inventory(events: Event[], highWaterCursor: string, scopeRevision: number, args: Record<string, unknown>, size = 50) {
  const snapshotToken = `inventory-${scopeRevision}`;
  const start = Number(args.cursor ?? "0");
  if (start) expect(args.snapshotToken).toBe(snapshotToken);
  const objects = events.slice(start, start + size).map(item => item.object);
  const next = start + objects.length;
  return { source, objects, snapshotToken, epoch: source.epoch, scopeRevision, highWaterCursor,
    nextCursor: String(next), hasMore: next < events.length, coverage: complete };
}

function snapshot(item: Event, args: Record<string, unknown>) {
  const { object, scopeRevision } = item;
  expect(args).toMatchObject({ snapshotToken: `inventory-${scopeRevision}`, objectRef: object, expectedRevision: object.revision });
  return { source, objectRef: object, currentRevision: object.revision, retracted: false, items: [item],
    nextCursor: "", hasMore: false, scopeRevision, coverage: complete };
}

function holdResponse() {
  let entered!: () => void;
  let release!: () => void;
  const requested = new Promise<void>(resolve => { entered = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  return {
    async hold<T>(reply: T) { entered(); await released; return reply; },
    async waitForRequest(work: Promise<unknown>) {
      await Promise.race([requested, work.then(result => {
        throw new Error(`Sync finished before reaching the held response: ${JSON.stringify(result)}`);
      })]);
    },
    release,
  };
}

function openMind(directory: string) {
  const store = new CoreMindStore(directory);
  const service = new CoreMindService(store, { now: () => now });
  let actions: CoreActions | undefined;
  let runtime: CoreRuntime | undefined;
  return {
    path: store.path,
    service,
    consumer: (call: SourceCall) => new CoreSources(store, service, call, () => identity),
    context: () => service.context({ scope: {}, includeEvidence: true, limit: 30, maxBytes: 32768 }, owner),
    runtime() {
      actions ??= new CoreActions(directory, service);
      return runtime ??= new CoreRuntime(store, service, async target => {
        throw new Error(`Unexpected runtime call: ${JSON.stringify(target)}`);
      }, () => ({ moduleId: "mind", hash: "fixture" }), actions, () => now);
    },
    close() { runtime?.close(); actions?.close(); store.close(); },
  };
}

async function withMind(run: (mind: () => ReturnType<typeof openMind>, reopen: () => void, directory: string) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "mind-source-consumption-"));
  let mind = openMind(directory);
  try {
    await run(() => mind, () => { mind.close(); mind = openMind(directory); }, directory);
  } finally {
    mind.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

const eventIds = (evidence: Evidence[]) => evidence.map(e => e.eventId).sort();

function expectCheckpoint(mind: ReturnType<typeof openMind>, cursor: string, coverage: SourceCheckpoint["coverage"] = complete) {
  expect(mind.context().checkpoints).toEqual([expect.objectContaining({ sourceIdentity: identity.moduleId, cursor, coverage })]);
}

test("resumes at the committed cross-page cursor after a source failure and restart", () => withMind(async (mind, reopen) => {
  const events = [event(9), event(10), event(12), event(14), event(17)];
  const requested: unknown[] = [];
  let disconnected = true;
  const call = transport((tool, args) => {
    if (tool === "observation-scope") return scope(1, "8");
    expect(tool).toBe("observations");
    expect(args.sourceEpoch).toBe(source.epoch);
    requested.push(args.after);
    if (disconnected && args.after === "10") return { error: { code: "FORBIDDEN" } };
    return observations(args.after, events, 2);
  });
  expect(await mind().consumer(call).sync()).toMatchObject({ status: "unavailable", unknowns: ["FORBIDDEN"], ingested: 2 });
  const gap = { complete: false, gap: "FORBIDDEN" };
  expectCheckpoint(mind(), "10", gap);
  expect(mind().context().evidence).toEqual([]);

  reopen();
  expectCheckpoint(mind(), "10", gap);
  expect(mind().context().evidence).toEqual([]);
  disconnected = false;
  expect(await mind().consumer(call).sync()).toMatchObject({ status: "synced", rebuilt: false, ingested: 3, unknowns: [] });
  expect(requested).toEqual(["8", "10", "10", "14"]);
  expectCheckpoint(mind(), "17");
  const projection = mind().context().evidence;
  expect(eventIds(projection)).toEqual(events.map(item => item.id).sort());

  reopen();
  expect(await mind().consumer(call).sync()).toMatchObject({ status: "synced", ingested: 0 });
  expect(requested.at(-1)).toBe("17");
  expect(mind().context().evidence).toEqual(projection);
}));

test("competing consumers use one durable cursor and a stale page cannot regress it", () => withMind(async (mind, _reopen, directory) => {
  const events = [event(1), event(2), event(3), event(4)];
  const fastCall = transport((tool, args) => {
    if (tool === "observation-scope") return scope();
    expect(tool).toBe("observations");
    return observations(args.after, events);
  });
  expect(await mind().consumer(transport(tool => {
    if (tool === "observation-scope") return scope();
    expect(tool).toBe("observations");
    return feed([], "0");
  })).sync()).toMatchObject({ status: "synced", checkpoint: { cursor: "0" } });

  const barrier = holdResponse();
  const stale = mind().consumer(transport((tool, args) => {
    if (tool === "observation-scope") return scope();
    expect(tool).toBe("observations");
    expect(args.after).toBe("0");
    return barrier.hold(feed(events.slice(0, 2), "2", true));
  }));
  const competitor = openMind(directory);
  const pending = stale.sync();
  try {
    expect(stale.sync()).toBe(pending);
    await barrier.waitForRequest(pending);
    expect(await competitor.consumer(fastCall).sync()).toMatchObject({ status: "synced", ingested: 4, checkpoint: { cursor: "4" } });
    barrier.release();
    expect(await pending).toMatchObject({ status: "degraded", unknowns: ["CONFLICT"], ingested: 0, checkpoint: { cursor: "4" } });
    expectCheckpoint(mind(), "4");
    const projection = mind().context().evidence;
    expect(eventIds(projection)).toEqual(events.map(item => item.id));
    expect(await mind().consumer(fastCall).sync()).toMatchObject({ status: "synced", ingested: 0 });
    expect(mind().context().evidence).toEqual(projection);
  } finally {
    barrier.release();
    await pending;
    competitor.close();
  }
}));

test("drops an in-flight page at scope withdrawal and consumes only the authorized rebuild and tail", () => withMind(async mind => {
  const initial = event(1, { root: "withdrawn" });
  const late = event(2, { root: "withdrawn", text: "late old-scope message" });
  const rebuilt = event(3, { root: "allowed", scopeRevision: 2 });
  const tail = event(5, { root: "allowed", scopeRevision: 2 });
  const barrier = holdResponse();
  let withdrawn = false;
  const consumer = mind().consumer(transport((tool, args) => {
    if (tool === "observation-scope") return scope(withdrawn ? 2 : 1);
    if (tool === "observation-inventory") return inventory([rebuilt], "4", 2, args);
    if (tool === "snapshot") return snapshot(rebuilt, args);
    expect(tool).toBe("observations");
    if (args.after === "0") return feed([initial], "1");
    if (args.after === "1") return barrier.hold(feed([late], "2"));
    expect(args.after).toBe("4");
    return feed([tail], "5", false, 2);
  }));
  expect(await consumer.sync()).toMatchObject({ status: "synced", checkpoint: { cursor: "1" } });
  const [before] = mind().context().evidence;
  expect(before?.eventId).toBe(initial.id);

  const pending = consumer.sync();
  try {
    await barrier.waitForRequest(pending);
    withdrawn = true;
    barrier.release();
    expect(await pending).toMatchObject({ status: "synced", rebuilt: true, unknowns: [], checkpoint: { cursor: "5", scopeRevision: 2 } });
    expect(eventIds(mind().context().evidence)).toEqual([rebuilt.id, tail.id]);
    const withdrawnEvidence = mind().service.detail({ kind: "evidence", id: before!.id }, owner);
    expect(withdrawnEvidence.retractedAt).toBeDefined();
    expect(withdrawnEvidence.content).toBeUndefined();
  } finally {
    barrier.release();
    await pending;
  }
}));

test("forget hides an observed snippet immediately and retries the pinned SQLite checkpoint after reopening", () => withMind(async (mind, reopen) => {
  const marker = "SYNTHETIC-FORGET-CHECKPOINT-SNIPPET";
  const privateEvent = event(1, { root: "forgotten", text: marker });
  const retained = event(2, { root: "retained" });
  const events = [privateEvent, retained];
  const call = transport((tool, args) => {
    if (tool === "observation-scope") return scope();
    expect(tool).toBe("observations");
    return observations(args.after, events);
  });
  expect(await mind().consumer(call).sync()).toMatchObject({ status: "synced", checkpoint: { cursor: "2" } });
  const context = mind().context();
  const forgotten = context.evidence.find(e => e.eventId === privateEvent.id)!;
  expect(forgotten.content?.text).toBe(marker);
  const path = mind().path;
  const runtime = mind().runtime();
  let reader: Database | undefined = new Database(path, { readonly: true });
  const markerOnDisk = () => [path, `${path}-wal`].some(file => existsSync(file) && readFileSync(file).includes(Buffer.from(marker)));
  try {
    reader.exec("BEGIN");
    reader.query("SELECT name FROM sqlite_schema").all();
    const receipt = mind().service.forget({ actionKey: "forget-observed-session", expectedVisibilityRevision: context.visibilityRevision,
      target: { kind: "session", sessionId: "forgotten" } }, owner);
    expect(receipt).toMatchObject({ outcome: "applied", value: { evidence: 1, visibilityRevision: context.visibilityRevision + 1 } });
    expect(eventIds(mind().context().evidence)).toEqual([retained.id]);
    expect(runtime.cleanupWithdrawn().deferred).toBeGreaterThan(0);
    expect(markerOnDisk()).toBe(true);

    reopen();
    expectCheckpoint(mind(), "2");
    expect(eventIds(mind().context().evidence)).toEqual([retained.id]);
    expect(mind().runtime().cleanupWithdrawn().deferred).toBeGreaterThan(0);
    reader.close();
    reader = undefined;
    expect(mind().runtime().cleanupWithdrawn().deferred).toBe(0);
    expect(markerOnDisk()).toBe(false);

    events.push(event(3, { root: "forgotten", text: marker }), event(4, { root: "retained" }));
    expect(await mind().consumer(call).sync()).toMatchObject({ status: "synced", checkpoint: { cursor: "4" } });
    expect(eventIds(mind().context().evidence)).toEqual([retained.id, "event-4"]);
    expect(mind().service.detail({ kind: "evidence", id: forgotten.id }, owner).content).toBeUndefined();
    expect(markerOnDisk()).toBe(false);
  } finally {
    reader?.close();
  }
}));

test("generated stale foreground revisions never regress a confirmed terminal observation", async () => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 2, max: 50 }),
    fc.array(fc.record({ revisionOffset: fc.nat(100), pendingCommand: fc.boolean() }), { minLength: 1, maxLength: 12 }),
    async (terminalRevision, staleStates) => withMind(async mind => {
      const execution = (cursor: number, revision: number, state: Record<string, boolean>) => event(cursor, {
        kind: "operation", objectKind: "execution", objectId: "execution", revision, text: JSON.stringify(state),
      });
      const active = execution(2, 1, { foregroundActive: true });
      const terminal = execution(3, terminalRevision, { foregroundActive: false, pendingCommand: false, terminalConfirmed: true });
      const events = [event(1), active, terminal];
      const consumer = mind().consumer(transport((tool, args) => {
        if (tool === "observation-scope") return scope();
        expect(tool).toBe("observations");
        return observations(args.after, events);
      }));
      const runtime = mind().runtime();
      const detail = (item: Event) => mind().service.detail({ kind: "evidence", id: evidenceId(source.moduleId, source.epoch, item.id) }, owner);
      expect(await consumer.sync()).toMatchObject({ status: "synced", checkpoint: { cursor: "3" } });
      expect(eventIds(mind().context().evidence)).toEqual(["event-1"]);
      const confirmed = detail(terminal);
      expect(confirmed.content?.text).toBe(terminal.content.text);
      expect(confirmed.retractedAt).toBeUndefined();
      expect(detail(active).retractedAt).toBeDefined();
      expect(runtime.view().observationGaps.foreground).toEqual([]);
      for (const [index, { revisionOffset, pendingCommand }] of staleStates.entries()) {
        const cursor = index + 4;
        const stale = execution(cursor, 1 + revisionOffset % (terminalRevision - 1), { foregroundActive: false, pendingCommand, terminalConfirmed: false });
        events.push(stale);
        expect(await consumer.sync()).toMatchObject({ status: "synced", checkpoint: { cursor: String(cursor) } });
        expect(detail(terminal)).toEqual(confirmed);
        expect(() => detail(stale)).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
        expect(runtime.view().observationGaps.foreground).toEqual([]);
      }
    }),
  ), { numRuns: 24 });
});

test("generated inventory replay preserves the retained projection and never reintroduces a forgotten session", async () => {
  const text = fc.string({ minLength: 1, maxLength: 32 });
  await fc.assert(fc.asyncProperty(
    fc.array(text, { minLength: 1, maxLength: 8 }), fc.array(text, { minLength: 1, maxLength: 8 }),
    fc.integer({ min: 1, max: 4 }),
    async (retainedTexts, forgottenTexts, pageSize) => withMind(async (mind, reopen) => {
      const retained = retainedTexts.map((text, i) => event(i + 2, { root: "retained", text }));
      const original = event(1, { root: "forgotten", text: "original private snippet" });
      const tail = forgottenTexts.map((text, i) => event(retained.length + i + 2, { root: "forgotten", text }));
      const initial = [original, ...retained];
      const highWater = initial.at(-1)!.cursor;
      let replay = false;
      let late: Event[] = [];
      const call = transport((tool, args) => {
        if (tool === "observation-scope") return scope();
        if (tool === "observation-inventory") return inventory(initial, highWater, 1, args, pageSize);
        if (tool === "snapshot") {
          const item = initial.find(item => item.object.id === (args.objectRef as Event["object"]).id);
          if (!item) throw new Error("Requested object is outside the inventory");
          return snapshot(item, args);
        }
        expect(tool).toBe("observations");
        if (replay) {
          replay = false;
          expect(args.after).toBe(highWater);
          return { ...feed([], highWater), coverage: { complete: false, gap: "retention_gap" } };
        }
        return observations(args.after, [...initial, ...late], pageSize);
      });
      expect(await mind().consumer(call).sync()).toMatchObject({ status: "synced", checkpoint: { cursor: highWater } });
      const initialContext = mind().context();
      expect(eventIds(initialContext.evidence)).toEqual(initial.map(item => item.id).sort());
      expect(mind().service.forget({ actionKey: "forget-generated-session", expectedVisibilityRevision: initialContext.visibilityRevision,
        target: { kind: "session", sessionId: "forgotten" } }, owner)).toMatchObject({ outcome: "applied" });
      const expected = initialContext.evidence.filter(e => e.origin.rootId === "retained");
      expect(mind().context().evidence).toEqual(expected);
      reopen();
      replay = true;
      late = tail;
      expect(await mind().consumer(call).sync()).toMatchObject({ status: "synced", rebuilt: true, checkpoint: { cursor: tail.at(-1)!.cursor } });
      expect(mind().context().evidence).toEqual(expected);
      expect(await mind().consumer(call).sync()).toMatchObject({ status: "synced", ingested: 0 });
      expect(mind().context().evidence).toEqual(expected);
    }),
  ), { numRuns: 24 });
});
