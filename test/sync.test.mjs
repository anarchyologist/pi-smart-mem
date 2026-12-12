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
import { syncCommand } from "../src/sync-command.ts";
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
  await repo.add("Bound");
  await repo.accept("Share");
  await git(repo.cwd, "remote", "set-url", "origin", "https://example.test/two");
  await assert.rejects(repo.preview());
  await resolveProject(repo.cwd, repo.path);
  await assert.rejects(repo.preview());
  await git(repo.cwd, "remote", "set-url", "origin", "https://example.test/one");
  assert.deepEqual((await repo.preview()).changes, []);
  const relative = await device("user@example.test:repos/service.git");
  await assert.rejects(relative.preview(), /network project/);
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
  const c = await device();
  const existing = await c.add("First edit");
  const pairing = (await c.preview()).changes[0];
  assert.equal(pairing.localId, existing.id);
  assert.equal(pairing.choices.length, 3);
  const files = await readdir(folder.path);
  const second = pairing.choices.findIndex((choice) => choice.note.text === "Second edit");
  await assert.rejects(c.accept("Conflict", folder, second, async () => ({ ...vector, model: "wrong" })), /match/);
  assert.deepEqual(await readdir(folder.path), files);
  await a.accept("Conflict");
  await b.accept("Import");
  assert.equal((await b.list())[0].text, "First edit");
  await b.store.remove((await b.list())[0].id);
  await a.store.replace(note.id, "Third edit", vector);
  await a.accept("Export");
  assert.equal((await b.preview()).changes[0].action, "Conflict");
  await b.accept("Conflict");
  await a.store.replace(note.id, "Fourth edit", vector);
  await a.accept("Conflict");
  assert.deepEqual(await a.list(), []);
  assert.deepEqual((await b.preview()).changes, []);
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

test("interrupted first publication preserves deletion and an unpublished reservation can be rebound", async (t) => {
  const { device, folder } = await fixture(t);
  const a = await device();
  const b = await device();
  const note = await a.add("Interrupted");
  const peer = await b.add(note.text);
  await b.store.reclassify([{ note: peer, kind: "guideline" }]);
  await b.accept("Share");
  // Abort the checkpoint transaction after publication, leaving only the reservation.
  await withDatabase(a.path, false, (db) => db.query(`DEFINE TABLE smart_sync SCHEMALESS PERMISSIONS NONE;
    DEFINE EVENT interrupt ON smart_sync WHEN $after.base != NULL THEN { THROW 'interrupted'; };`).collect());
  await assert.rejects(a.accept("Conflict"), /interrupted/);
  await withDatabase(a.path, false, (db) => db.query("REMOVE EVENT interrupt ON smart_sync").collect());
  await a.store.remove(note.id);
  await a.accept("Conflict");
  assert.deepEqual((await a.preview()).changes, []);
  const next = await a.add("Another");
  const { changes: [change] } = await a.preview();
  const binding = { key: change.key, local: next.id, base: null };
  await a.store.withSync(global, (_, save) => assert.rejects(save(binding, undefined, async () => { throw new Error("link failed"); }), /link failed/));
  assert.equal(await a.store.withSync(global, async (s) => s.bindings.length), 1);
  await a.store.withSync(global, (_, save) => save(binding));
  await a.store.replace(next.id, "New text", vector);
  await a.accept("Share");
  await b.add("Another");
  await b.accept("Share");
  assert.equal((await a.preview()).changes[0].action, "Import");
  await a.store.replaceImportedData({ memories: [{ text: "New text", kind: "note", embedding: vector }], pins: [], skills: [], unmatchedProjects: [] }, true);
  assert.deepEqual((await a.preview()).changes.map((c) => c.action).sort(), ["Import", "Link"]);
  assert.ok((await readdir(folder.path)).length > 0);
});

test("narrow terminal keeps focus visible and allows revisiting wide text before approval", async (t) => {
  const { device, folder } = await fixture(t);
  const a = await device();
  for (let i = 0; i < 10; i++) await a.add(`Use this example code:\n        const result = ${i}; ${"界".repeat(500)} End`);
  let dialog = 0;
  const ui = { input: () => folder.path, confirm: () => true, custom: (create) => {
    let result;
    const view = create({ terminal: { rows: 16 }, requestRender() {} }, { fg: (_, text) => text },
      { matches: (data, name) => name === `tui.select.${data}` }, (value) => { result = value; });
    const screen = () => {
      const lines = view.render(40);
      assert.ok(lines.length <= 13);
      return lines.join("\n");
    };
    const first = screen();
    if (++dialog === 2) assert.match(first, /→ 1\. note[\s\S]*1\/10/);
    if (dialog === 3) {
      assert.ok(first.replaceAll("\n", "").includes("\\u0020".repeat(8)));
      view.handleInput("down");
      assert.notEqual(screen(), first);
      view.handleInput("up");
      assert.equal(screen(), first);
      for (let i = 0; i < 30 && !screen().includes("Cancel"); i++) view.handleInput("down");
      assert.match(screen(), /End[\s\S]*→ Cancel/);
      view.handleInput("down");
    }
    if (dialog === 4) {
      assert.match(first, /Global · Share this memory\?/);
      for (let i = 0; i < 10 && !screen().includes("→ Cancel"); i++) view.handleInput("down");
      assert.match(screen(), /Global · Share this memory\?[\s\S]*→ Cancel[\s\S]*Confirm/);
    }
    view.handleInput("confirm");
    return result;
  } };
  await syncCommand("global", { mode: "tui", ui }, a.store, embed);
  assert.equal(dialog, 4);
  assert.deepEqual(await readdir(folder.path), []);
});

test("review distinguishes a space at a wide-character line break from no space", async (t) => {
  const { device, folder } = await fixture(t);
  for (const space of [" ", ""]) {
    const a = await device();
    await a.add(`${"x".repeat(28)} rg${space}测试`);
    let screen, dialog = 0;
    const ui = { input: () => folder.path, confirm: () => true, custom(create) {
      const view = create({ terminal: { rows: 16 } }, { fg: (_, text) => text });
      screen = view.render(45).join("\n");
      return ++dialog < 3 ? 0 : -1;
    } };
    await syncCommand("global", { mode: "tui", ui }, a.store, embed);
    assert.match(screen, space ? /rg␠\n测试/ : /rg\n测试/);
  }
});

test("rejects unsafe prose, malformed or linked revisions, wrong channels and swapped folders", async (t) => {
  for (const value of ["api_key=fixture", "Bearer fixture", "C:\\Users\\test", "~/private/data", "~/.widgets", "$HOME/alpha/notes", "https://name@example.test", "a\x1b[2J", "a\u202eb", "a".repeat(8193)]) assert.equal(shareable(value), false);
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
