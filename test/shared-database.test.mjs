import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ConnectionUnavailableError, Surreal } from "surrealdb";
import { Archive } from "../src/archive.ts";
import { queryDatabase } from "../src/database-access.ts";
import { SharedDatabaseError, withDatabase, withMutation } from "../src/database.ts";
import { retryDecision } from "../src/maintenance-batch.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { configureDatabase, openDatabase } from "../src/shared-database.ts";

async function profile(t) {
  const dir = await mkdtemp(join(tmpdir(), "psm-shared-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function configure(dir, ...inputs) {
  return configureDatabase({ ui: {
    select: async (_, choices) => inputs.length ? choices[0] : choices[1],
    input: async () => inputs.shift(), notify() {},
  } }, dir);
}

test("saving a server needs no connection; switching back keeps the installation ID but not the login", async (t) => {
  const dir = await profile(t);
  const path = join(dir, "shared-database.json");
  const config = async () => JSON.parse(await readFile(path, "utf8"));
  const open = () => openDatabase(dir, new AbortController().signal);
  await writeFile(join(dir, "settings.json"), JSON.stringify({ device: "invalid" }));
  assert.equal(await open(), join(dir, "db"));
  await assert.rejects(configure(dir, "https://example.invalid"), /server URL/);
  await assert.rejects(configure(dir, "wss://example.invalid/rpc#"), /fragment/);
  const url = "wss://example.invalid/rpc?region=one%23two";
  await configure(dir, url, "test", "fixture");
  const { installationId, server } = await config();
  assert.equal(server.url, url);
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  await configure(dir);
  assert.deepEqual(await config(), { installationId, server: null });
  assert.equal(await open(), join(dir, "db"));
  await writeFile(path, "{}");
  await assert.rejects(open(), /Invalid Smart Mem configuration/);
});

test("two installations indexing identical session paths can search, exclude and prune independently", async (t) => {
  const dir = await profile(t);
  const path = join(dir, "db");
  await new MemoryStore(undefined, path).initialize({ model: "fixture", dimensions: 2 });
  await withDatabase(path, false, async db => {
    const a = new Archive({ db, installationId: "first" });
    const b = new Archive({ db, installationId: "second" });
    const entries = text => [
      { type: "session", id: "session", version: 3, cwd: dir },
      { type: "message", id: "1", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: text } },
    ];
    const file = join(dir, "session.jsonl");
    await writeFile(file, entries("first pineapple").map(row => JSON.stringify(row)).join("\n"));
    assert.equal(await a.backfill(dir, () => {}), 1);
    await b.index(file, entries("second pineapple"));
    assert.deepEqual((await a.searchTranscripts("pineapple")).map(row => row.text), ["first pineapple"]);
    assert.deepEqual(await a.searchTranscripts("pineapple", { exclude: file }), []);
    await a.prune();
    assert.deepEqual(await a.searchTranscripts("pineapple"), []);
    assert.deepEqual((await b.searchTranscripts("pineapple")).map(row => row.text), ["second pineapple"]);
  });
});

// Exercise the SDK's WebSocket transactions and record sessions on a disposable server.
const bin = process.env.PSM_TEST_SURREAL_BIN;
test("shared clients use transactions and keep raw queries under the selected permissions", { skip: !bin }, async (t) => {
  const listener = createServer();
  await once(listener.listen(0, "127.0.0.1"), "listening");
  const address = `127.0.0.1:${listener.address().port}`;
  await new Promise(resolve => listener.close(resolve));
  const password = randomBytes(16).toString("hex");
  const child = spawn(bin, ["start", "--bind", address, "memory", "--deny-net", "--deny-scripting"], {
    stdio: "ignore", env: { ...process.env, SURREAL_USER: "root", SURREAL_PASS: password },
  });
  t.after(async () => { if (child.kill()) await once(child, "exit"); });
  const url = `ws://${address}`;
  const admin = new Surreal();
  try {
    for (let attempt = 0; ; attempt++) {
      try { await admin.connect(url, { reconnect: false }); break; }
      catch (error) { if (attempt === 50) throw error; await delay(100); }
    }
    await admin.signin({ username: "root", password });
    await admin.query(`DEFINE NAMESPACE smart_mem; USE NS smart_mem; DEFINE USER client ON NAMESPACE PASSWORD '${password}' ROLES OWNER;`);
  } finally { await admin.close(); }
  async function client() {
    const dir = await profile(t);
    await configure(dir, url, "client", password);
    const target = await openDatabase(dir, new AbortController().signal);
    t.after(() => target.db.close());
    return target;
  }
  const first = await client();
  const a = new MemoryStore(undefined, first);
  assert.equal(await a.embeddingSpace(), undefined);
  await a.initialize({ model: "fixture", dimensions: 2 });
  const second = await client();
  assert.notEqual(first.installationId, second.installationId);
  const b = new MemoryStore(undefined, second);
  const vector = { model: "fixture", values: [1, 0] };
  const note = await a.add({ scope: "global", kind: "note", text: "original" }, vector);
  assert.equal(await b.reinforce(note.id, "same"), true);
  assert.equal(await a.reinforce(note.id, "same"), false);
  assert.equal((await a.read(note.id)).weight, 1);
  let calls = 0;
  const decide = () => withMutation(first, async (tx, write) => {
    calls++;
    await tx.query("SELECT * FROM memory");
    await b.replace(note.id, "corrected", vector);
    await write("UPDATE memory SET text = 'outdated';", {});
  });
  const maintenance = { progress() {}, onFailure() {} };
  await assert.rejects(retryDecision(maintenance, "global", [note.id], "Linking", decide), /conflict|transaction/i);
  assert.equal(calls, 1);
  assert.deepEqual(await queryDatabase(first, "Read-only", "SELECT VALUE text FROM memory"), [["corrected"]]);
  await assert.rejects(queryDatabase(first, "Read-only", "DELETE memory"), /read-only/);
  await queryDatabase(second, "Read-write", "CREATE smart_pin SET text = 'shared'");
  assert.deepEqual(await new Archive(first).pins(), ["shared"]);
  await first.db.close();
  await assert.rejects(a.read(note.id), error => error instanceof SharedDatabaseError && error.cause instanceof ConnectionUnavailableError);
});
