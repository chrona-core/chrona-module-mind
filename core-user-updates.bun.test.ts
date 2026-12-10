import { expect, test } from "bun:test";
import * as fc from "fast-check";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CoreCall } from "./core-execution";
import { CoreNotifications } from "./core-notifications";
import { CoreMindService } from "./core-service";
import { CoreMindStore, evidenceId } from "./core-store";
import type { CoreAccess, IngestBatch, PursueInput, Pursuit } from "./core-types";

const owner: CoreAccess = { subject: "owner", role: "owner", scopes: [{}] };
const runtime: CoreAccess = { subject: "runtime", role: "runtime", scopes: [{}] };
const chat: CoreAccess = { subject: "module:chat:version", role: "application", scopes: [{}] };
const source = { epoch: "chat-epoch", scopeRevision: 7 };
const at = "2026-11-13T12:00:00.000Z";
const nextDay = "2026-11-14T12:00:00.000Z";
const notifyTarget = { moduleId: "local-notify", tool: "send" };

type SourceEvent = IngestBatch["events"][number];
function message(id: string, root = "conversation"): SourceEvent {
  return {
    id, eventId: id, cursor: id, object: { kind: "message", id, revision: 1 }, kind: "message",
    sourceKind: "chat", scope: {}, actor: "user", origin: { rootId: root }, occurredAt: at, receivedAt: at,
    scopeRevision: source.scopeRevision, content: { text: `Unprojected source text for ${id}`, truncated: false },
  };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "mind-user-updates-"));
  let sequence = 0;
  const now = () => new Date(Date.parse(at) + sequence++).toISOString();
  const calls: Array<{ target: unknown; args: Record<string, unknown>; key?: string }> = [];
  const accepted = new Map<string, string>();
  let beforeReply: (() => Promise<void>) | undefined;
  const call: CoreCall = async (target, args, options) => {
    if (typeof target === "object" && target.tool === "receipt-status") return { id: accepted.get(String(args.key)), status: "queued" };
    calls.push({ target, args, key: options?.key });
    if (typeof args.key !== "string") throw new Error("Local Notify requires a request key");
    const prior = accepted.get(args.key);
    const id = prior ?? `local-receipt-${accepted.size + 1}`;
    accepted.set(args.key, id);
    const hold = beforeReply;
    beforeReply = undefined;
    await hold?.();
    return { id, status: "queued", duplicate: prior !== undefined };
  };
  let store = new CoreMindStore(dir);
  let service = new CoreMindService(store, { now });
  let notify = new CoreNotifications(store, call, () => notifyTarget.moduleId);
  const overview = () => service.overview({}, owner);
  const mutation = (actionKey: string) => ({ actionKey, expectedVisibilityRevision: overview().visibilityRevision });
  return {
    get service() { return service; },
    get notify() { return notify; },
    calls, accepted, overview, mutation,
    ingest(events: SourceEvent[], options: { sourceIdentity?: string; coverage?: IngestBatch["coverage"]; expectedCheckpointRevision?: number } = {}) {
      return service.ingest({ sourceIdentity: "chat", ...source, expectedCheckpointRevision: 0, coverage: { complete: true },
        nextCursor: `cursor-${sequence}`, capturedAt: at, events, ...options }, runtime);
    },
    goalInput(id: string, options: Partial<PursueInput> = {}): PursueInput {
      return { ...mutation(`goal-${id}`), expectedRevision: 0, semanticKey: id, goal: `Check ${id}`,
        completionCriteria: ["Inspect original result"], scope: {}, reason: "explicit-goal",
        evidenceRefs: [evidenceId("chat", source.epoch, id)], ...options };
    },
    verified(p: Pursuit, options: { nextStep?: string; waitReason?: string; artifactRefs?: string[] } = {}) {
      const access = { ...runtime, execution: { actor: "mind", runRef: `run-${p.semanticKey}` } };
      const change = (operation: string, expectedRevision: number) => ({ ...mutation(`${operation}-${p.semanticKey}`), pursuitId: p.id, expectedRevision });
      const claimed = service.claim(change("claim", p.revision), access).value!;
      const candidate = service.progress({ ...change("progress", claimed.revision), summary: "Inspected the result",
        originalReceiptRef: `verified-effect-${p.semanticKey}`, evidenceRefs: p.evidenceRefs, desiredStatus: "done",
        artifactRefs: [`artifact:${p.semanticKey}`], ...options }, access).value!;
      const applied = service.applyProgress({ ...change("apply", claimed.revision), candidateId: candidate.id,
        verified: { candidateReceipt: candidate.receipt, runRef: candidate.runRef, originalReceiptRef: candidate.originalReceiptRef,
          artifactRefs: candidate.artifactRefs, method: "Checked local test artifact", criteriaSatisfied: true, executionTerminal: true } }, runtime).value!;
      expect(applied.applied).toBe(true);
      return service.release({ ...change("release", applied.pursuit.revision), runRef: candidate.runRef, executionStopped: true, effectsReconciled: true }, runtime).value!;
    },
    control(p: Pursuit, operation: "pause" | "resume") {
      return service.control({ ...mutation(`${operation}-${p.id}`), kind: "pursuit", id: p.id, operation, expectedRevision: p.revision }, owner).value as Pursuit;
    },
    enable() {
      service.settings({ ...mutation("enable-notify"), expectedRevision: overview().settings.revision, patch: { notifyEnabled: true } }, owner);
    },
    updates(root = "conversation", snapshot: { epoch: unknown; scopeRevision: unknown } = source, access = chat, sourceIdentity = "chat") {
      return service.conversationUpdates(sourceIdentity, root, access, snapshot);
    },
    holdReply() {
      const entered = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      beforeReply = () => { entered.resolve(); return reply.promise; };
      return { entered: entered.promise, release: () => reply.resolve() };
    },
    async reopen() {
      await notify.close();
      store.close();
      store = new CoreMindStore(dir);
      service = new CoreMindService(store, { now });
      notify = new CoreNotifications(store, call, () => notifyTarget.moduleId);
    },
    async close() {
      await notify.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function notificationKey(call: { key?: string } | undefined) {
  const key = call?.key;
  assert(typeof key === "string", "Expected a Notify request key");
  expect(key).toMatch(/^mind-notification:[a-f0-9]{64}$/);
  return key;
}

function expectedSend(p: Pursuit, key: string) {
  return { target: notifyTarget, key, args: { key, level: "now", title: "Mind 有新的进展",
    body: `${p.goal}\n已核对完成\n成果：${p.artifactRefs[0]}`, format: "text", responds: false, urgent: false } };
}

test("conversation updates require current source coverage and readable supporting and opposing evidence", async () => {
  const f = fixture();
  try {
    f.ingest([message("result"), message("support"), message("other", "other-conversation")]);
    f.ingest([message("opposition", "private")], { sourceIdentity: "second-chat" });
    const supporting = evidenceId("chat", source.epoch, "support");
    const opposing = evidenceId("second-chat", source.epoch, "opposition");
    const u = f.service.remember({ ...f.mutation("understanding"), expectedRevision: 0, kind: "constraint", value: "Original context",
      scope: {}, explicitness: "explicit", supportingRefs: [supporting], opposingRefs: [opposing] }, owner).value!;
    const p = f.verified(f.service.pursue(f.goalInput("result", { understandingRefs: [u.id] }), owner).value!);
    const other = f.service.pursue(f.goalInput("other"), owner).value!;
    const beforeRead = f.overview();
    expect(f.updates()).toEqual({ items: [{ id: p.id, revision: p.revision, status: "done", goal: p.goal,
      waitFor: undefined, waitReason: undefined, nextStep: undefined, artifactRefs: p.artifactRefs, updatedAt: p.updatedAt }] });
    expect(f.overview()).toEqual(beforeRead);
    expect(f.updates("unrelated")).toEqual({ items: [] });
    expect(f.updates("conversation", { ...source, epoch: "stale" })).toEqual({ items: [] });
    expect(f.updates("conversation", { ...source, scopeRevision: 6 })).toEqual({ items: [] });
    expect(f.updates("conversation", source, chat, "unbound-chat")).toEqual({ items: [] });
    for (const scopeRevision of [-1, 1.5, "7", Number.NaN]) {
      expect(() => f.updates("conversation", { ...source, scopeRevision })).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    }
    f.ingest([], { expectedCheckpointRevision: 1, coverage: { complete: false, gap: "rebuilding" } });
    expect(f.updates()).toEqual({ items: [] });
    f.ingest([], { expectedCheckpointRevision: 2 });
    expect(f.updates().items.map(item => item.id)).toEqual([p.id]);
    f.service.setRestoreBlocked(true, runtime);
    expect(() => f.updates()).toThrow(expect.objectContaining({ code: "RESTORE_BLOCKED" }));
    f.service.setRestoreBlocked(false, runtime);
    expect(f.updates().items.map(item => item.id)).toEqual([p.id]);
    f.ingest([], { sourceIdentity: "second-chat", expectedCheckpointRevision: 1, coverage: { complete: false, gap: "rebuilding" } });
    expect(f.updates()).toEqual({ items: [] });
    f.ingest([], { sourceIdentity: "second-chat", expectedCheckpointRevision: 2 });
    expect(f.updates().items.map(item => item.id)).toEqual([p.id]);
    f.service.forget({ ...f.mutation("forget-support"), target: { kind: "evidence", id: supporting } }, owner);
    const redacted = f.updates().items;
    expect(redacted).toHaveLength(1);
    expect(redacted[0]).toEqual({ id: p.id, revision: p.revision + 1, status: "paused", goal: "", artifactRefs: [],
      waitFor: undefined, nextStep: undefined, waitReason: "source withdrawn; requires new evidence", updatedAt: expect.any(String) });
    expect(f.updates("other-conversation").items.map(item => item.id)).toEqual([other.id]);
    expect(f.calls).toEqual([]);
  } finally {
    await f.close();
  }
});

test("conversation updates cap the newest projected items and UTF-8 bytes without consuming source text", async () => {
  const f = fixture();
  try {
    f.ingest([{ ...message("shared"), content: { text: "原".repeat(5000), truncated: false } }]);
    const ids = Array.from({ length: 10 }, (_, index) => `result-${index}`);
    const pursuits = ids.map(id => f.verified(f.service.pursue(f.goalInput(id, { evidenceRefs: [evidenceId("chat", source.epoch, "shared")] }), owner).value!));
    const top = pursuits.slice(-8).reverse();
    expect(f.updates().items.map(item => item.id)).toEqual(top.map(p => p.id));
    const details = { nextStep: "步".repeat(500), waitReason: "因".repeat(500), artifactRefs: ["a", "b", "c", "d"] };
    const long = ids.map(id => f.verified(f.service.pursue(f.goalInput(`long-${id}`, {
      goal: `${id} ${"目".repeat(400)}`, evidenceRefs: [evidenceId("chat", source.epoch, "shared")],
    }), owner).value!, details));
    const result = f.updates();
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items.length).toBeLessThan(8);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(16 * 1024);
    const newest = long.slice().reverse();
    const expected = newest.map(p => ({ id: p.id, revision: p.revision, status: "done", goal: p.goal.slice(0, 300),
      waitFor: undefined, nextStep: details.nextStep, waitReason: details.waitReason, artifactRefs: ["a", "b", "c"], updatedAt: p.updatedAt }));
    expect(result.items).toEqual(expected.slice(0, result.items.length));
    expect(Buffer.byteLength(JSON.stringify({ items: expected.slice(0, result.items.length + 1) }))).toBeGreaterThan(16 * 1024);
  } finally {
    await f.close();
  }
});

test.each(["pause", "retract"] as const)("%s during Notify acceptance leaves only the original receipt and permits an unrelated result", async operation => {
  const f = fixture();
  const reply = f.holdReply();
  let pending: ReturnType<typeof f.notify.sync> | undefined;
  try {
    f.ingest([message("first"), message("unchanged", "other-conversation")]);
    const first = f.verified(f.service.pursue(f.goalInput("first"), owner).value!);
    expect(f.updates().items.map(item => item.status)).toEqual(["done"]);
    expect(await f.notify.sync(at)).toMatchObject({ enabled: false, pending: 0, unresolved: 0, receipts: [] });
    expect(f.calls).toEqual([]);
    f.enable();
    pending = f.notify.sync(at);
    await Promise.race([reply.entered, pending]);
    const key = notificationKey(f.calls[0]);
    expect(f.calls).toEqual([expectedSend(first, key)]);
    expect(f.notify.view(at)).toMatchObject({ unresolved: 1, receipts: [], held: [] });

    if (operation === "pause") {
      f.control(first, "pause");
      expect(f.updates().items).toMatchObject([{ id: first.id, status: "paused", waitReason: "paused by user" }]);
    } else {
      const original = message("first");
      f.ingest([{ ...original, id: "retract-first", eventId: "retract-first", cursor: "retract-first", kind: "retract",
        object: { ...original.object, revision: 2 }, content: undefined }], { expectedCheckpointRevision: 1 });
      expect(f.updates()).toEqual({ items: [] });
    }
    const afterControl = f.updates();
    const unchanged = f.verified(f.service.pursue(f.goalInput("unchanged"), owner).value!);
    expect(f.notify.view(at)).toMatchObject({ unresolved: 1, receipts: [], held: [key] });
    reply.release();
    const firstReceipt = { key, receiptId: "local-receipt-1", notifyStatus: "queued", delivery: "unknown" as const };
    expect(await pending).toMatchObject({ unresolved: 0, receipts: [firstReceipt], held: [] });
    expect(f.updates()).toEqual(afterControl);
    expect(f.calls).toEqual([expectedSend(first, key)]);

    await f.reopen();
    const recovered = await f.notify.sync(nextDay);
    const secondKey = notificationKey(f.calls[1]);
    expect(secondKey).not.toBe(key);
    expect(f.calls).toEqual([expectedSend(first, key), expectedSend(unchanged, secondKey)]);
    expect([...f.accepted.entries()]).toEqual([[key, "local-receipt-1"], [secondKey, "local-receipt-2"]]);
    expect(recovered.receipts).toEqual([firstReceipt, { ...firstReceipt, key: secondKey, receiptId: "local-receipt-2" }]);
    expect(f.updates()).toEqual(afterControl);
    expect(f.updates("other-conversation").items).toMatchObject([{ id: unchanged.id, status: "done" }]);
  } finally {
    reply.release();
    await pending;
    await f.close();
  }
});

test("[MIND-031] resuming a paused pursuit after restart does not notify an already accepted result again", async () => {
  const f = fixture();
  try {
    f.ingest([message("resumed")]);
    const p = f.verified(f.service.pursue(f.goalInput("resumed"), owner).value!);
    f.enable();
    const initial = await f.notify.sync(at);
    const key = notificationKey(f.calls[0]);
    expect(f.calls).toEqual([expectedSend(p, key)]);
    const paused = f.control(p, "pause");
    expect((await f.notify.sync(at)).suppressed).toEqual([{ pursuitId: p.id, reason: "paused-or-withdrawn" }]);
    await f.reopen();
    f.control(paused, "resume");
    const resumed = f.updates();
    expect(resumed.items).toMatchObject([{ id: p.id, status: "waiting", waitReason: "ready to continue" }]);
    const recovered = await f.notify.sync(nextDay);
    expect(f.calls).toEqual([expectedSend(p, key)]);
    expect([...f.accepted.keys()]).toEqual([key]);
    expect(recovered.receipts).toEqual(initial.receipts);
    expect(f.updates()).toEqual(resumed);
  } finally {
    await f.close();
  }
});

test("duplicate goal inputs and repeated notification sync preserve the same projection and a single effect", async () => {
  await fc.assert(fc.asyncProperty(
    fc.stringOf(fc.constantFrom("本", "地", "🙂", "a"), { minLength: 1, maxLength: 24 }),
    fc.array(fc.constantFrom("duplicate", "conflict", "sync", "reopen"), { minLength: 1, maxLength: 12 }),
    async (goal, operations) => {
      const f = fixture();
      try {
        f.ingest([message("original")]);
        const input = f.goalInput("original", { goal });
        const receipt = f.service.pursue(input, owner);
        const p = f.verified(receipt.value!);
        f.enable();
        const projected = f.updates();
        const { items, visibilityRevision } = f.overview();
        expect(projected.items).toMatchObject([{ id: p.id, goal, status: "done" }]);
        for (const operation of [...operations, "duplicate", "conflict", "sync"]) {
          if (operation === "duplicate") expect(f.service.pursue(structuredClone(input), owner)).toEqual(receipt);
          if (operation === "conflict") expect(() => f.service.pursue({ ...input, goal: `${goal}!` }, owner)).toThrow(expect.objectContaining({ code: "CONFLICT" }));
          if (operation === "sync") await f.notify.sync(at);
          if (operation === "reopen") await f.reopen();
          expect(f.updates()).toEqual(projected);
          expect(f.overview()).toMatchObject({ items, visibilityRevision });
        }
        const key = notificationKey(f.calls[0]);
        expect(f.calls).toEqual([expectedSend(p, key)]);
        expect([...f.accepted.entries()]).toEqual([[key, "local-receipt-1"]]);
        expect(f.notify.view(at).receipts).toEqual([{ key, receiptId: "local-receipt-1", notifyStatus: "queued", delivery: "unknown" }]);
      } finally {
        await f.close();
      }
    },
  ), { numRuns: 25 });
});
