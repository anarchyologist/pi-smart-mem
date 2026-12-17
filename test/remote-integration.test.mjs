// Opt-in tests against a real SurrealDB server. Either:
// - PSM_TEST_SURREAL_BIN=/path/to/surreal starts throwaway loopback servers with
//   in-memory storage (all tests), or
// - PSM_TEST_SURREAL_URL, PSM_TEST_SURREAL_USER and PSM_TEST_SURREAL_PASS use an
//   existing server with a namespace OWNER user (all but the server-stop test).
// Each test uses its own database in the smart_mem namespace and removes it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Surreal } from "surrealdb";
import { Archive, initializeTranscripts } from "../src/archive.ts";
import { withDatabase } from "../src/database.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { resolveProject } from "../src/project.ts";
import { connectSurreal, RemoteDatabase } from "../src/remote-database.ts";

const { PSM_TEST_SURREAL_BIN: bin, PSM_TEST_SURREAL_URL, PSM_TEST_SURREAL_USER, PSM_TEST_SURREAL_PASS } = process.env;
const external = PSM_TEST_SURREAL_URL && PSM_TEST_SURREAL_USER && PSM_TEST_SURREAL_PASS;
const skip = bin || external ? false : "set PSM_TEST_SURREAL_BIN, or PSM_TEST_SURREAL_URL with _USER and _PASS";
const space = { model: "fixture", dimensions: 3 };
const embedding = { model: space.model, values: [1, 0, 0] };

async function freePort() {
  const server = createServer();
  await once(server.listen(0, "127.0.0.1"), "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startServer(port, credentials = { username: "psm_test", password: randomBytes(12).toString("hex") }) {
  const root = randomBytes(12).toString("hex");
  const child = spawn(bin, ["start", "--bind", `127.0.0.1:${port}`, "--log", "warn", "memory"], {
    stdio: "ignore", env: { ...process.env, SURREAL_USER: "root", SURREAL_PASS: root },
  });
  const url = `ws://127.0.0.1:${port}`;
  for (let attempt = 0; ; attempt++) {
    const db = new Surreal();
    try {
      await db.connect(url, { reconnect: false });
    } catch (error) {
      await db.close().catch(() => {});
      if (attempt > 100) { child.kill(); throw error; }
      await delay(100);
      continue;
    }
    try {
      await db.signin({ username: "root", password: root });
      await db.query(`DEFINE NAMESPACE IF NOT EXISTS smart_mem; USE NS smart_mem;
        DEFINE USER OVERWRITE ${credentials.username} ON NAMESPACE PASSWORD '${credentials.password}' ROLES OWNER;`);
      break;
    } finally { await db.close().catch(() => {}); }
  }
  return { url, credentials, stop: async () => { child.kill(); await once(child, "exit").catch(() => {}); } };
}

let shared;
async function server() {
  if (!shared) {
    shared = external ? { url: PSM_TEST_SURREAL_URL, credentials: { username: PSM_TEST_SURREAL_USER, password: PSM_TEST_SURREAL_PASS } }
      : await startServer(await freePort());
  }
  return shared;
}
test.after(() => shared?.stop?.());

// A client of a fresh database: the real connector, pointed at a per-test database.
async function clients(t, count, target, database = `test_${randomUUID().replaceAll("-", "")}`) {
  const { url, credentials } = target ?? await server();
  const remotes = Array.from({ length: count }, () => new RemoteDatabase(url, async () => credentials, { connect: async (connection) => {
    const db = await connectSurreal(connection);
    await db.use({ namespace: "smart_mem", database });
    return db;
  } }));
  t.after(async () => {
    await remotes[0].run((db) => db.query(`REMOVE DATABASE IF EXISTS ${database}`)).catch(() => {});
    await Promise.all(remotes.map((remote) => remote.close()));
  });
  return remotes;
}

test("credentials are checked and failures are reported without secrets", { skip }, async (t) => {
  const { url, credentials } = await server();
  const [remote] = await clients(t, 1, { url, credentials: { ...credentials, password: "wrong-password-value" } });
  await assert.rejects(new MemoryStore(undefined, remote).embeddingSpace(), (error) => {
    assert.equal(error.message, "Smart Mem shared database rejected the username or password");
    return true;
  });
  const [good] = await clients(t, 1);
  assert.equal(await new MemoryStore(undefined, good).embeddingSpace(), undefined);
});

test("two clients initialize at once, then share memories, links, merges, skills and pins", { skip }, async (t) => {
  const [laptop, homeServer] = await clients(t, 2);
  await Promise.all([new MemoryStore(undefined, laptop).initialize(space), new MemoryStore(undefined, homeServer).initialize(space)]);
  const [a, b] = [new MemoryStore("project-x", laptop), new MemoryStore("project-x", homeServer)];
  assert.deepEqual(await b.embeddingSpace(), space);

  const note = await a.add({ scope: "project", kind: "note", text: "Deploy from the release branch" }, embedding);
  assert.deepEqual((await b.search({ text: "release branch", embedding, limit: 5 })).map(({ id }) => id), [note.id]);
  const replaced = await b.replace(note.id, "Deploy from the release branch after CI", embedding);
  assert.equal((await a.read(note.id)).text, replaced.text);
  const other = await b.add({ scope: "project", kind: "note", text: "Release CI runs smoke tests" }, embedding);
  const third = await a.add({ scope: "project", kind: "note", text: "Smoke tests need staging data" }, embedding);
  assert.equal(await a.saveLinks([replaced, third], [{ from: third.id, to: replaced.id }], [third.id]), 1);
  assert.equal(await b.merge(replaced, [other], "Deploy from the release branch after CI and smoke tests", embedding), true);
  assert.deepEqual((await a.related(third.id)).map(({ id }) => id), [note.id]);
  assert.equal(await a.read(other.id), undefined);
  assert.equal(await b.remove(third.id), true);
  assert.equal(await a.read(third.id), undefined);

  const root = await mkdtemp(join(tmpdir(), "smart-mem-remote-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [left, right] = [new Archive(laptop, "project-x", join(root, "left")), new Archive(homeServer, "project-x", join(root, "right"))];
  const skill = await left.saveSkill({ name: "Release", description: "Ship a release", text: "Tag, then push", scope: "project" });
  assert.equal((await right.saveSkill({ name: "Release", description: "Ship a release", text: "Tag, test, then push", scope: "project" }, skill.id)).text, "Tag, test, then push");
  assert.equal((await left.readSkill(skill.id)).text, "Tag, test, then push");
  await right.pin("global", "Ask before deploying");
  assert.deepEqual(await left.pins(), ["Ask before deploying"]);
});

test("concurrent reinforcements with distinct incidents from two clients all count", { skip }, async (t) => {
  const [first, second] = await clients(t, 2);
  await new MemoryStore(undefined, first).initialize(space);
  const stores = [new MemoryStore(undefined, first), new MemoryStore(undefined, second)];
  const note = await stores[0].add({ scope: "global", kind: "preference", text: "Prefer small commits" }, embedding);
  const count = 12;
  const outcomes = await Promise.all(Array.from({ length: count }, (_, i) => stores[i % 2].reinforce(note.id, `incident-${i}`)));
  assert.deepEqual(outcomes, Array(count).fill(true));
  assert.deepEqual(await Promise.all([0, 1].map((i) => stores[i].reinforce(note.id, "incident-0"))), [false, false]);
  assert.equal((await stores[1].read(note.id)).weight, count);
});

test("project resolution agrees across clients, and transcripts stay in each local store", { skip }, async (t) => {
  const [laptop, homeServer] = await clients(t, 2);
  await new MemoryStore(undefined, laptop).initialize(space);
  const root = await mkdtemp(join(tmpdir(), "smart-mem-remote-project-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { execFile } = await import("node:child_process");
  const git = (cwd, ...args) => new Promise((resolve, reject) => execFile("git", args, { cwd }, (error) => error ? reject(error) : resolve()));
  const checkouts = [join(root, "laptop"), join(root, "server")];
  for (const [i, path] of checkouts.entries()) {
    await mkdir(path);
    await git(path, "init", "--quiet");
    await git(path, "remote", "add", "origin", i ? "git@example.test:team/app.git" : "https://example.test/team/app");
  }
  const ids = await Promise.all([resolveProject(checkouts[0], laptop), resolveProject(checkouts[1], homeServer)]);
  assert.equal(ids[0], ids[1]);

  const local = join(root, "local-db");
  await initializeTranscripts(local);
  const archive = new Archive(laptop, ids[0], local);
  const entries = [{ type: "session", id: "s1", cwd: checkouts[0], timestamp: new Date().toISOString(), version: 3 },
    { type: "message", id: "m1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "remember the transcript beacon", timestamp: Date.now() } }];
  assert.equal(await archive.index(join(root, "session.jsonl"), entries), 1);
  assert.equal((await archive.searchTranscripts("beacon")).length, 1);
  assert.equal((await withDatabase(local, false, (db) => db.query("SELECT VALUE id FROM smart_transcript").collect()))[0].length, 1);
  assert.deepEqual(await laptop.run((db) => db.query("SELECT VALUE id FROM smart_transcript").collect()), [[]]);
});

test("a server stopped mid-session fails calls clearly, backs off, and reconnects when it returns", { skip: bin ? false : "needs PSM_TEST_SURREAL_BIN" }, async (t) => {
  const port = await freePort();
  let instance = await startServer(port);
  t.after(() => instance.stop());
  const [remote] = await clients(t, 1, instance, "memory");
  const store = new MemoryStore(undefined, remote);
  await store.initialize(space);
  await store.add({ scope: "global", kind: "note", text: "Survives until the server stops" }, embedding);
  await instance.stop();
  await assert.rejects(store.list("global"), /Smart Mem shared database (connection was lost|is unreachable)/);
  await assert.rejects(store.list("global"), /Smart Mem shared database is unreachable(\. Retrying in \d+s\.)?$/);
  await assert.rejects(store.list("global"), /Retrying in \d+s/);
  assert.match(remote.problem, /unreachable/);
  instance = await startServer(port, instance.credentials);
  // In-memory storage restarts empty; reconnecting is what matters.
  await delay(2_100);
  assert.equal(await store.embeddingSpace(), undefined);
  assert.equal(remote.problem, undefined);
});
