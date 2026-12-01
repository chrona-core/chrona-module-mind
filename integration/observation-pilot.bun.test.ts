import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { moduleManifestSchema } from "../../Chrona/packages/contracts/src/steward";
import { createStewardRuntime } from "../../Chrona/apps/server/src/steward-runtime";
import { createScriptSandbox } from "../../Chrona/packages/host/src/runtime/script-sandbox";
import { moduleSupervisor } from "../../Chrona/packages/kernel/src/modules/module-supervisor";
import { callSync, kernelOrigin } from "../../Chrona/packages/kernel/src/modules/module-calls";
import { snapshotModuleMaterial, storeVersionMaterial } from "../../Chrona/packages/kernel/src/modules/module-artifacts";
import { checkoutModule } from "../../Chrona/packages/kernel/src/modules/module-files";
import { createExecutionObservations } from "../../chrona-module-qq/observations";
import { testDb } from "../../Chrona/packages/kernel/src/__testing__/test-db";

async function fixture() {
  const db = testDb({ injectedAgent: false });
  const rows = await db.$queryRawUnsafe<{ name: string; file: string }[]>("PRAGMA database_list");
  const database = rows.find(row => row.name === "main")?.file;
  if (!database || !resolve(database).startsWith(join(resolve(tmpdir()), "chrona-steward-test-"))) throw new Error("Mind acceptance needs its own temporary SQLite database");
  const root = await mkdtemp(join(tmpdir(), "chrona-mind-runtime-"));
  const sdk = resolve(import.meta.dir, "../../Chrona/packages/app-sdk");
  const sandbox = createScriptSandbox({ executionMode: "trusted-local", dataDir: root, moduleSdk: sdk });
  const runtime = createStewardRuntime(db, { provider: null, dataDir: root, sandbox: { ...sandbox.health, startModule: sandbox.startModule } });
  async function close() {
    try { await runtime.stop(); } finally {
      await db.$disconnect();
      await rm(root, { recursive: true, force: true });
      await rm(dirname(database!), { recursive: true, force: true });
    }
  }
  try {
    await symlink(resolve(import.meta.dir, "../../Chrona/node_modules"), join(root, "node_modules"), "dir");
    const workspace = await db.workspace.create({ data: { name: "Mind production SDK acceptance" } });
    async function install(name: string, replaceId?: string) {
      const workspaceRoot = resolve(import.meta.dir, "../..");
      const folder = `chrona-module-${name}`;
      const platform = join(root, "platform");
      const files = await snapshotModuleMaterial(workspaceRoot, folder);
      if (replaceId) {
        const source = files.find(file => file.path === "observation-declarations.json")!;
        const inventory = files.find(file => file.path === "observation-points.json")!;
        const record = files.find(file => file.path === "chrona-material.json")!;
        const declaration = JSON.parse(Buffer.from(source.bytes).toString());
        declaration.points[0].fields = declaration.points[0].fields.filter((field: string) => field !== "lastAt");
        source.bytes = inventory.bytes = Buffer.from(`${JSON.stringify(declaration, null, 2)}\n`);
        const material = JSON.parse(Buffer.from(record.bytes).toString());
        material.artifacts.find((file: { path: string }) => file.path === inventory.path).sha256 = createHash("sha256").update(inventory.bytes).digest("hex");
        record.bytes = Buffer.from(`${JSON.stringify(material, null, 2)}\n`);
      }
      const hash = await storeVersionMaterial(platform, files);
      await checkoutModule(platform, `store/${hash}`, files);
      const declaration = files.find(file => file.path === "module.json")!;
      const manifest = moduleManifestSchema.parse(JSON.parse(new TextDecoder().decode(declaration.bytes)));
      const app = replaceId ? await db.module.findUniqueOrThrow({ where: { id: replaceId } })
        : await db.module.create({ data: { workspaceId: workspace.id, name, status: "active", activeHash: hash } });
      await db.moduleVersion.create({ data: { moduleId: app.id, hash, manifest, source: "user", status: "approved", intent: {}, report: {} } });
      return replaceId ? await db.module.update({ where: { id: replaceId }, data: { activeHash: hash } }) : app;
    }
    const mind = await install("mind");
    const pilot = { qq: await install("qq") };
    async function activate(module: typeof mind) {
      const now = new Date().toISOString();
      return moduleSupervisor(runtime.ports).deliver(module.id, module.activeHash!, { trigger: { kind: "activated", id: "activated", firedAt: now }, now, params: {} });
    }
    return { db, runtime, workspaceId: workspace.id, pilot, mind, activate, install, close };
  } catch (error) { await close(); throw error; }
}
let current: Awaited<ReturnType<typeof fixture>> | undefined;
afterEach(async () => { await current?.close(); current = undefined; });

test("isolated QQ sender and Mind read the approved inventory with Author offline", async () => {
  const f = current = await fixture();
  await f.activate(f.pilot.qq);
  await f.activate(f.mind);
  const qq = f.pilot.qq;
  const owner = (tool: string) => callSync(f.runtime.ports, { ...kernelOrigin(f.workspaceId), caller: { kind: "owner", via: null } },
    { moduleId: f.mind.id, tool }, {});
  const qqCall = (report: Record<string, unknown>, hash = qq.activeHash!) => callSync(f.runtime.ports,
    { ...kernelOrigin(f.workspaceId), caller: { kind: "module", module: "qq", moduleId: qq.id, hash } },
    { moduleId: f.mind.id, tool: "observe" }, { report });
  await owner("check");
  const receipts: unknown[] = [];
  let wake!: () => void;
  const sent = new Promise<void>(resolve => { wake = resolve; });
  const observations = createExecutionObservations(async report => {
    try {
      const result = await qqCall(report);
      receipts.push(JSON.parse((result.output as { json: string }).json));
    } catch (error) { receipts.push(error); }
    finally { wake(); }
  });
  const deadline = Date.now() + 12_000;
  const report = { pointId: "qq.execution_failed", eventId: `f${"d".repeat(64)}`, count: 1,
    firstAt: "2026-11-22T10:00:00.000Z", lastAt: "2026-11-22T10:00:00.000Z" };
  let receipt: { accepted?: boolean; error?: { message: string } };
  do {
    const result = await qqCall(report);
    receipt = JSON.parse((result.output as { json: string }).json);
    if (receipt.error?.message !== "missing_inventory") break;
    await Bun.sleep(50);
  } while (Date.now() < deadline);
  expect(receipt).toMatchObject({ accepted: true });
  observations.failed("isolated-qq-run");
  observations.flush();
  await sent;
  expect(receipts).toEqual([expect.objectContaining({ accepted: true })]);
  const accepted = await owner("overview");
  const result = JSON.parse((accepted.output as { json: string }).json);
  expect(result.health.applicationObservations.observedFailures).toEqual([expect.objectContaining({
    moduleId: qq.id, hash: qq.activeHash, pointId: report.pointId, count: 2,
  })]);
  const before = await f.db.moduleInvocation.count({ where: { target: "mind", tool: "observe" } });
  await expect(qqCall({ ...report, page: "private-observation-fixture" })).rejects.toMatchObject({ code: "invalid" });
  expect(await f.db.moduleInvocation.count({ where: { target: "mind", tool: "observe" } })).toBe(before);
  expect(JSON.stringify(result)).not.toContain("private-observation-fixture");

  const supervisor = moduleSupervisor(f.runtime.ports);
  await supervisor.settleModule(qq.id);
  const replacement = await f.install("qq", qq.id);
  await f.activate(replacement);
  await expect(qqCall({ ...report, eventId: `s${"b".repeat(64)}`, count: 2 })).rejects.toBeDefined();
  await supervisor.settleModule(f.mind.id);
  await f.activate(f.mind);
  const { lastAt, ...firstOnly } = { ...report, eventId: `f${"a".repeat(64)}` };
  const until = Date.now() + 8_000;
  do {
    await owner("check");
    const answer = await qqCall(firstOnly, replacement.activeHash!);
    receipt = JSON.parse((answer.output as { json: string }).json);
    if (receipt.error?.message !== "missing_inventory") break;
    await Bun.sleep(500);
  } while (Date.now() < until);
  expect(receipt).toMatchObject({ accepted: true });
  const denied = await qqCall({ ...firstOnly, lastAt }, replacement.activeHash!);
  expect(JSON.parse((denied.output as { json: string }).json)).toMatchObject({ error: { message: "invalid_fields" } });
  const after = JSON.parse(((await owner("overview")).output as { json: string }).json);
  expect(after.health.applicationObservations.observedFailures).toEqual(expect.arrayContaining([
    expect.objectContaining({ hash: qq.activeHash, count: 2 }), expect.objectContaining({ hash: replacement.activeHash, count: 1 }),
  ]));
}, 30_000);
