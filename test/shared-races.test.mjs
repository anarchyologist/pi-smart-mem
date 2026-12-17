// Shared-server races, reproduced deterministically: one action pauses before a
// matching query while another runs to completion. Nothing serializes them, as
// with two machines on one server. An embedded in-memory engine stands in for it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createNodeEngines } from "@surrealdb/node";
import { RecordId, Surreal } from "surrealdb";
import { MemoryStore } from "../src/memory-store.ts";
import { resolveProject } from "../src/project.ts";
import { RemoteDatabase } from "../src/remote-database.ts";

const exec = promisify(execFile);
const space = { model: "fixture", dimensions: 3 };
const vector = (...values) => ({ model: space.model, values });
const embedding = vector(1, 0, 0);

async function shared(t) {
  const db = new Surreal({ engines: createNodeEngines() });
  await db.connect("mem://");
  await db.use({ namespace: "smart_mem", database: "memory" });
  let gate;
  const client = new Proxy(db, { get(target, key) {
    if (key !== "query") {
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    }
    return (sql, bindings) => {
      const paused = gate?.pattern.test(sql) ? gate : undefined;
      if (!paused) return target.query(sql, bindings);
      gate = undefined;
      paused.reach();
      const result = paused.released.then(() => target.query(sql, bindings).collect());
      return { then: (resolve, reject) => result.then(resolve, reject), collect: () => result };
    };
  } });
  const remote = new RemoteDatabase("ws://fixture", async () => ({ username: "fixture-user", password: "fixture-password" }), { connect: async () => client });
  t.after(() => remote.close());
  const raw = (sql, bindings) => db.query(sql, bindings).collect();
  // Runs `first` until it issues a query matching `pattern`, runs `meanwhile`, then lets `first` finish.
  async function interleave(pattern, first, meanwhile) {
    let reach, release;
    const reached = new Promise((resolve) => { reach = resolve; });
    gate = { pattern, reach, released: new Promise((resolve) => { release = resolve; }) };
    const outcome = first().then((value) => ({ value }), (error) => ({ error }));
    await Promise.race([reached, outcome]);
    assert.equal(gate, undefined, `no query matched ${pattern}`);
    await meanwhile();
    release();
    const { value, error } = await outcome;
    if (error) throw error;
    return value;
  }
  return { remote, raw, interleave };
}

async function storeFixture(t) {
  const { remote, raw, interleave } = await shared(t);
  const store = new MemoryStore("/repo/a", remote);
  await store.initialize(space);
  return { remote, raw, interleave, store };
}

const weight = async (raw, id) => (await raw("SELECT VALUE weight FROM ONLY $id", { id: new RecordId("memory", id) }))[0];

test("shared reinforcement counts one incident once and never reinforces a removed memory", async (t) => {
  const { store, raw, interleave } = await storeFixture(t);
  const note = await store.add({ scope: "project", kind: "note", text: "Retry flaky uploads" }, embedding);
  assert.equal(await interleave(/weight \+= 1/, () => store.reinforce(note.id, "incident-a"),
    async () => assert.equal(await store.reinforce(note.id, "incident-a"), true)), false);
  assert.equal(await weight(raw, note.id), 1);
  assert.equal(await interleave(/weight \+= 1/, () => store.reinforce(note.id, "incident-b"),
    async () => assert.equal(await store.remove(note.id), true)), false);
  assert.deepEqual(await raw("SELECT VALUE id FROM memory_incident:`incident-b`"), [[]]);
});

test("shared merge keeps concurrent reinforcement and links, and abandons a revised participant", async (t) => {
  const { store, interleave } = await storeFixture(t);
  const add = (text) => store.add({ scope: "project", kind: "note", text }, embedding);
  const [keep, drop, third] = [await add("Use pnpm"), await add("Prefer pnpm"), await add("Lockfile lives at the root")];
  const merged = await interleave(/DELETE \$discard/, () => store.merge(keep, [drop], "Use pnpm", embedding), async () => {
    assert.equal(await store.reinforce(drop.id, "incident"), true);
    assert.equal(await store.saveLinks([third, drop], [{ from: third.id, to: drop.id }], []), 1);
  });
  assert.equal(merged, true);
  assert.equal((await store.read(keep.id)).weight, 1);
  assert.deepEqual((await store.related(third.id)).map(({ id }) => id), [keep.id]);

  const other = await add("Prefer pnpm workspaces");
  const current = await store.read(keep.id);
  assert.equal(await interleave(/DELETE \$discard/, () => store.merge(current, [other], "Use pnpm workspaces", embedding),
    () => store.replace(other.id, "Prefer pnpm workspaces for monorepos", embedding)), false);
  assert.equal((await store.read(other.id)).text, "Prefer pnpm workspaces for monorepos");
  assert.equal((await store.read(keep.id)).text, "Use pnpm");
});

test("shared reclassification and guidance cleanup skip memories revised in the meantime", async (t) => {
  const { store, interleave } = await storeFixture(t);
  const note = await store.add({ scope: "project", kind: "note", text: "Always run lint" }, embedding);
  const revise = (text) => () => store.replace(note.id, text, embedding);
  assert.equal(await interleave(/SET kind/, () => store.reclassify([{ note, kind: "guideline" }]), revise("Run lint before commits")), 0);
  assert.equal((await store.read(note.id)).kind, "note");
  const revised = await store.read(note.id);
  assert.equal(await interleave(/BEGIN TRANSACTION/, () => store.cleanGuidance([{ note: revised, replacement: null }]), revise("Run lint and tests before commits")), 0);
  assert.equal((await store.read(note.id)).text, "Run lint and tests before commits");
});

test("shared linking refuses a source revised while the model judged it", async (t) => {
  const { store, raw, interleave } = await storeFixture(t);
  const add = (text) => store.add({ scope: "project", kind: "note", text }, embedding);
  const [source, target] = [await add("Deploy with blue-green"), await add("Health checks gate traffic")];
  await assert.rejects(interleave(/RELATE/, () => store.saveLinks([source, target], [{ from: source.id, to: target.id }], [source.id]),
    () => store.replace(source.id, "Deploy with canaries", embedding)), /changed during linking/);
  assert.deepEqual(await raw("SELECT VALUE id FROM memory_link"), [[]]);
  assert.deepEqual((await store.linkingSnapshot("project")).sources.map(({ id }) => id).sort(), [source.id, target.id].sort());
});

test("a shared Hermes import refuses a store that gained data after its check", async (t) => {
  const { store, interleave } = await storeFixture(t);
  const data = { memories: [{ text: "Imported", kind: "note", embedding }], skills: [], pins: [], unmatchedProjects: [] };
  let added;
  await assert.rejects(interleave(/BEGIN TRANSACTION/, () => store.replaceImportedData(data, false), async () => {
    added = await store.add({ scope: "project", kind: "note", text: "Written by another machine" }, embedding);
  }), /already contains data/);
  assert.equal((await store.read(added.id)).text, "Written by another machine");
});

test("two clients initializing an empty shared store at once both succeed", async (t) => {
  const { remote, interleave } = await shared(t);
  const [first, second] = [new MemoryStore(undefined, remote), new MemoryStore(undefined, remote)];
  await interleave(/BEGIN TRANSACTION/, () => first.initialize(space), () => second.initialize(space));
  assert.deepEqual(await first.embeddingSpace(), space);
  await assert.rejects(new MemoryStore(undefined, remote).initialize({ model: "other", dimensions: 3 }), /different embedding model/);
});

test("a shared schema upgrade never downgrades a version stamped by a newer client", async (t) => {
  const { store, raw, interleave } = await storeFixture(t);
  await raw("UPDATE smart_schema:current SET version = 3");
  await assert.rejects(interleave(/BEGIN TRANSACTION/, () => store.embeddingSpace({ observe: () => {} }),
    () => raw("UPDATE smart_schema:current SET version = 99")), /schema 99 is newer than supported/);
  assert.deepEqual(await raw("SELECT VALUE version FROM ONLY smart_schema:current"), [99]);
});

test("concurrent project registration on a shared store resolves to one identity", async (t) => {
  const { remote, interleave } = await shared(t);
  await new MemoryStore(undefined, remote).initialize(space);
  const root = await mkdtemp(join(tmpdir(), "smart-mem-shared-project-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = async (name, origin = "https://example.test/team/repo.git") => {
    const path = join(root, name);
    await mkdir(path);
    await exec("git", ["init", "--quiet"], { cwd: path });
    await exec("git", ["remote", "add", "origin", origin], { cwd: path });
    return path;
  };
  const laptop = await repo("laptop");
  // Same checkout: two Pi processes on one machine.
  let second;
  const first = await interleave(/BEGIN TRANSACTION/, () => resolveProject(laptop, remote), async () => { second = await resolveProject(laptop, remote); });
  assert.equal(first, second);
  // Different checkouts of the same origin: two machines.
  const [fresh, server] = [await repo("fresh", "git@example.test:team/other"), await repo("server", "https://example.test/team/other")];
  let other;
  const mine = await interleave(/BEGIN TRANSACTION/, () => resolveProject(fresh, remote), async () => { other = await resolveProject(server, remote); });
  assert.equal(mine, other);
  assert.notEqual(mine, first);
});

test("a shared store refuses whole-store replacement", async (t) => {
  const { store } = await storeFixture(t);
  await store.add({ scope: "project", kind: "note", text: "Keep me" }, embedding);
  await assert.rejects(store.rebuild({ model: "other", dimensions: 3 }, async () => vector(0, 1, 0)), /Changing the embedding model is not available with a shared database/);
  const data = { memories: [], skills: [], pins: [], unmatchedProjects: [] };
  await assert.rejects(store.replaceImportedData(data, true), /Forced Hermes import is not available with a shared database/);
  assert.equal((await store.list("project")).length, 1);
});
