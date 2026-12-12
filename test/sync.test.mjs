import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { withDatabase } from "../src/database.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { resolveProject } from "../src/project.ts";
import { apply, preview } from "../src/sync.ts";
import { history, revisionId, shareable, syncFolder, withWriter } from "../src/sync-files.ts";

const exec = promisify(execFile);
const git = (cwd, ...args) => exec("git", args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" } });
const global = { scope: "global" };
const vector = { model: "local", values: [1, 0] };
const embed = async () => vector;

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "psm-sync-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = await syncFolder(await mkdtemp(join(root, "files-")));
  async function device(origin, alias) {
    const cwd = await mkdtemp(join(root, "device-"));
    const path = join(cwd, "db");
    if (origin) {
      await git(cwd, "init", "-q");
      await git(cwd, "remote", "add", "origin", origin);
    }
    await new MemoryStore(undefined, path).initialize({ model: vector.model, dimensions: 2 });
    const store = new MemoryStore(await resolveProject(cwd, path), path);
    const target = origin || alias ? { scope: "project", cwd, alias } : global;
    return {
      store, target, path, cwd,
      add: (text) => store.add({ text, kind: "note", scope: target.scope }, vector),
      list: () => store.list(target.scope),
      preview: (dir = folder) => preview(store, target, dir),
      async accept(action, dir = folder, index = 0, generate = embed) {
        const { changes, channel } = await preview(store, target, dir);
        const change = changes.find((item) => item.action === action);
        assert.ok(change, `Expected ${action}, found ${JSON.stringify(changes)}`);
        await apply(store, target, dir, channel, change, index, generate);
      },
    };
  }
  return { root, folder, device };
}

test("same Git project round trips approved text and kind only, with local identity, weights and vectors", async (t) => {
  const { device, folder } = await fixture(t);
  const a = await device("https://user:fixture@EXAMPLE.test/team/one.git");
  const b = await device("git@example.test:team/one");
  const note = await a.add("Use small fixtures");
  await a.store.reinforce(note.id, "local incident");
  await a.store.add({ scope: "global", kind: "guideline", text: "Global only" }, vector);
  await a.add("Never export /home/fixture/private");
  const first = await a.preview();
  assert.equal(first.changes.length, 1);
  assert.deepEqual(await readdir(folder.path), []);
  await a.accept("Share");
  assert.deepEqual((await a.preview()).changes, []);
  const [name] = await readdir(folder.path);
  const raw = await readFile(join(folder.path, name), "utf8");
  assert.doesNotMatch(raw, /weight|embedding|fixture@|example|\/home|Global|team|incident|revisedAt/);
  assert.ok(!raw.includes(note.id) && !raw.includes(a.store.project));
  await b.accept("Import", folder, 0, async (text) => {
    assert.equal(text, note.text);
    return { model: "local", values: [0, 1] };
  });
  const [copy] = await b.list();
  assert.notEqual(copy.id, note.id);
  assert.equal(copy.weight, 0);
  assert.deepEqual((await b.preview()).changes, []);
  await b.store.replace(copy.id, "Use compact fixtures", vector);
  await b.store.reclassify([{ note: await b.store.read(copy.id), kind: "guideline" }]);
  await b.accept("Export");
  await a.accept("Import");
  const updated = await a.store.read(note.id);
  assert.deepEqual(updated, { ...note, text: "Use compact fixtures", kind: "guideline", weight: 1, revisedAt: updated.revisedAt });
  assert.deepEqual((await a.preview()).changes, []);
  assert.deepEqual((await b.preview()).changes, []);
  assert.deepEqual((await preview(b.store, global, folder)).changes, []);
  assert.deepEqual((await (await device("https://example.test/team/two")).preview()).changes, []);
});

test("explicit project mapping is one-to-one and unavailable for an unknown or changed project", async (t) => {
  const { device, folder, root } = await fixture(t);
  const a = await device(undefined, "sample");
  await a.add("Local project");
  await assert.rejects(preview(a.store, { scope: "project", cwd: a.cwd }, folder));
  await a.accept("Share");
  await assert.rejects(preview(a.store, { ...a.target, alias: "different" }, folder));
  const cwd = await mkdtemp(join(root, "other-"));
  const other = new MemoryStore(await resolveProject(cwd, a.path), a.path);
  await assert.rejects(preview(other, { ...a.target, cwd }, folder));
  const b = await device(undefined, "sample");
  await b.accept("Import");
  await writeFile(join(b.cwd, ".pi", "smart-mem-id"), a.store.project);
  await assert.rejects(b.preview());
  const file = await device("../local.git");
  await assert.rejects(file.preview());
  const repo = await device("https://example.test/one");
  await git(repo.cwd, "remote", "set-url", "origin", "https://example.test/two");
  await assert.rejects(repo.preview());
});

test("consolidation and deletions survive reopen and cannot be undone by stale files", async (t) => {
  const { device, folder, root } = await fixture(t);
  const a = await device();
  const b = await device();
  const keep = await a.add("Keep");
  const discard = await a.add("Discard");
  await a.accept("Share");
  await a.accept("Share");
  await b.accept("Import");
  await b.accept("Import");
  const stale = join(root, "stale");
  await cp(folder.path, stale, { recursive: true });
  await a.store.merge(keep, [discard], "Combined", vector);
  assert.deepEqual((await a.preview()).changes.map((c) => c.action), ["Export", "Export"]);
  await a.accept("Export");
  await a.accept("Export");
  await b.accept("Import");
  await b.accept("Import");
  assert.deepEqual((await b.list()).map((n) => n.text), ["Combined"]);
  await assert.rejects(b.preview(await syncFolder(stale)), /history/);
  await a.store.remove(keep.id);
  await a.accept("Export");
  await b.accept("Import");
  assert.deepEqual((await b.list()), []);
  assert.deepEqual((await b.preview()).changes, []);
  assert.deepEqual((await (await device()).preview()).changes, []);
  const files = await history(folder, "global");
  const head = files.heads[0];
  const revived = { ...files.revisions.get(head), parents: [head], note: { kind: "note", text: "Revived" } };
  await writeFile(join(folder.path, `psm-global-${revisionId(revived)}.json`), JSON.stringify(revived));
  await assert.rejects(a.preview(), /history/);
});

test("divergent offline edits preserve both heads and require explicit resolution", async (t) => {
  const { device, folder, root } = await fixture(t);
  const a = await device();
  const b = await device();
  const note = await a.add("Base");
  await a.accept("Share");
  await b.accept("Import");
  const other = join(root, "copy");
  await cp(folder.path, other, { recursive: true });
  await a.store.replace(note.id, "First edit", vector);
  await b.store.replace((await b.list())[0].id, "Second edit", vector);
  await a.accept("Export");
  await b.accept("Export", await syncFolder(other));
  await cp(other, folder.path, { recursive: true });
  const { changes: [conflict] } = await a.preview();
  assert.equal(conflict.action, "Conflict");
  assert.deepEqual(conflict.files.map((file) => file.text).sort(), ["First edit", "Second edit"]);
  await a.accept("Conflict");
  await b.accept("Import");
  assert.equal((await b.list())[0].text, "First edit");
  await b.store.remove((await b.list())[0].id);
  await a.store.replace(note.id, "Third edit", vector);
  await a.accept("Export");
  assert.equal((await b.preview()).changes[0].action, "Conflict");
  await b.accept("Conflict");
  await a.accept("Import");
  assert.deepEqual(await a.list(), []);
});

test("duplicate matches require explicit linking and ambiguous duplicates fail closed", async (t) => {
  const { device } = await fixture(t);
  const a = await device();
  const b = await device();
  await a.add("Common");
  await a.accept("Share");
  const match = await b.add("Common");
  const extra = await b.add("Common");
  assert.deepEqual((await b.preview()).changes[0].choices, []);
  await b.store.remove(extra.id);
  await b.accept("Link");
  assert.deepEqual(await b.list(), [match]);
  assert.deepEqual((await b.preview()).changes, []);
});

test("stale local and folder previews, writer races and failed embeddings never overwrite", async (t) => {
  const { device, folder } = await fixture(t);
  const a = await device();
  const b = await device();
  const note = await a.add("First");
  const { changes, channel } = await a.preview();
  await a.store.replace(note.id, "Second", vector);
  await assert.rejects(apply(a.store, global, folder, channel, changes[0], 0, embed), /preview changed/);
  assert.deepEqual(await readdir(folder.path), []);
  await a.accept("Share");
  await assert.rejects(b.accept("Import", folder, 0, async () => { throw new Error("offline"); }), /offline/);
  await assert.rejects(b.accept("Import", folder, 0, async () => ({ ...vector, values: [0, 0] })), /nonzero/);
  await assert.rejects(b.accept("Import", folder, 0, async () => {
    await a.store.replace(note.id, "Third", vector);
    await a.accept("Export");
    return vector;
  }), /preview changed/);
  assert.deepEqual(await b.list(), []);
  await withWriter(folder, () => assert.rejects(b.accept("Import"), /lock/));
  await b.accept("Import");
  assert.equal((await b.list())[0].text, "Third");
  assert.deepEqual((await b.preview()).changes, []);
});

test("a failed checkpoint after publication does not resurrect a removed memory", async (t) => {
  const { device, folder } = await fixture(t);
  const a = await device();
  const note = await a.add("Interrupted");
  const { changes, channel } = await a.preview();
  const interrupted = { withSync: (target, run) => a.store.withSync(target, (snapshot, save) => run(snapshot, async (binding) => {
    if (binding.base) throw new Error("interrupted");
    await save(binding);
  })) };
  await assert.rejects(apply(interrupted, global, folder, channel, changes[0], 0, embed), /interrupted/);
  await a.store.remove(note.id);
  await a.accept("Conflict");
  assert.deepEqual((await a.preview()).changes, []);
});

test("rejects unsafe prose, malformed or linked revisions, wrong channels and swapped folders", async (t) => {
  for (const value of ["api_key=fixture", "Bearer fixture", "C:\\Users\\test", "~/private/data", "https://name@example.test", "a\x1b[2J", "a\u202eb", "a".repeat(8193)]) assert.equal(shareable(value), false);
  const { device, folder, root } = await fixture(t);
  const a = await device();
  await a.add("Example");
  await a.accept("Share");
  const [name] = await readdir(folder.path);
  const path = join(folder.path, name);
  const original = await readFile(path, "utf8");
  for (const raw of ["{", original.replace("Example", "Edited"), "x".repeat(65537), original.replace("global", "project")]) {
    await writeFile(path, raw);
    await assert.rejects(a.preview());
  }
  await writeFile(path, original);
  const revision = { ...JSON.parse(original), extra: "untrusted" };
  const extra = join(folder.path, `psm-global-${revisionId(revision)}.json`);
  await writeFile(extra, JSON.stringify(revision));
  await assert.rejects(history(folder, "global"));
  await rm(extra);
  await link(path, join(root, "linked"));
  await assert.rejects(a.preview());
  if (process.platform !== "win32") {
    await rm(path);
    await symlink(join(root, "linked"), path);
    await assert.rejects(a.preview());
  }
  await rename(folder.path, join(root, "moved"));
  await mkdir(folder.path);
  await assert.rejects(a.preview());
  const [stored] = await withDatabase(a.path, false, (db) => db.query("SELECT * FROM smart_sync").collect());
  assert.equal(stored.length, 1);
});
