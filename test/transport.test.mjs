import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { history, initialKey, revisionId, syncFolder } from "../src/sync-files.ts";
import { exchange, validRemote } from "../src/transport.ts";

const exec = promisify(execFile);
// Pairing supports Linux and macOS only.
const posix = (name, fn) => test(name, { skip: !["linux", "darwin"].includes(process.platform) && "Linux and macOS only" }, fn);
const branch = "refs/heads/psm-sync";
const global = ["global"];
const project = "a".repeat(64);
const env = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file" };
const git = async (repo, ...args) => (await exec("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", ...args], { env })).stdout.trimEnd();

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "psm-transport-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const remote = join(root, "central.git");
  await mkdir(remote, { mode: 0o700 });
  await git(remote, "init", "--bare", "--template=", "--object-format=sha1");
  async function host() {
    const dir = await mkdtemp(join(root, "host-"));
    const files = join(dir, "files");
    const approved = join(dir, "approved");
    await mkdir(files, { mode: 0o700 });
    await mkdir(approved, { mode: 0o700 });
    const approve = (name) => writeFile(join(approved, name), "", { flag: "wx" });
    return {
      dir, files, approved, approve,
      async revise(text, { channel = "global", previous, mark = false } = {}) {
        const revision = { version: 1, channel, key: previous?.revision.key ?? initialKey(channel, text), parents: previous ? [previous.id] : [], note: text === null ? null : { kind: "note", text } };
        const id = revisionId(revision);
        const name = `psm-${channel}-${id}.json`;
        await writeFile(join(files, name), `${JSON.stringify(revision)}\n`, { flag: "wx" });
        if (mark) await approve(name);
        return { id, name, revision };
      },
      sync: (channels = global) => exchange(dir, remote, channels),
    };
  }
  async function changeTip(tree, parent) {
    const next = await git(remote, "commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "Fixture");
    await git(remote, "update-ref", branch, next);
    return next;
  }
  async function treeWith(name, raw, mode = "100644") {
    const input = join(root, "fixture-object");
    await writeFile(input, raw);
    const blob = await git(remote, "hash-object", "-w", input);
    // Build the fixture tree in an index without checking out files.
    await git(remote, "read-tree", "--empty");
    await git(remote, "update-index", "--add", "--cacheinfo", `${mode},${blob},${name}`);
    return git(remote, "write-tree");
  }
  return { remote, host, changeTip, treeWith };
}

const sorted = (names) => [...names].sort();

posix("two devices publish only reviewed revisions, fetch additively, and return the shared filenames", async (t) => {
  const { host, remote } = await fixture(t);
  const a = await host();
  const b = await host();
  assert.deepEqual(await a.sync(), new Set());
  assert.equal(await git(remote, "for-each-ref"), "");

  const first = await a.revise("Use small fixtures", { mark: true });
  const unapproved = await a.revise("Keep this local");
  const wrongChannel = await a.revise("Different channel", { channel: project, mark: true });
  const symlinked = await a.revise("A link is not approval");
  const directory = await a.revise("A directory is not approval");
  await symlink(join(a.approved, first.name), join(a.approved, symlinked.name));
  await mkdir(join(a.approved, directory.name));
  await a.approve("stray.txt");
  await writeFile(join(a.files, "stray.txt"), "This is not a revision");

  assert.deepEqual(await a.sync(), new Set([first.name]));
  assert.deepEqual(await b.sync(), new Set([first.name]));
  assert.deepEqual(await readdir(b.files), [first.name]);
  assert.deepEqual(await readdir(b.approved), []);
  const received = await readFile(join(b.files, first.name));

  const followup = await b.revise("Use one small fixture", { previous: first, mark: true });
  assert.deepEqual(await b.sync(), new Set([first.name, followup.name]));
  assert.deepEqual(await a.sync(), new Set([first.name, followup.name]));
  assert.deepEqual(await readFile(join(a.files, first.name)), received);
  assert.deepEqual(sorted(await readdir(a.files)), sorted([first.name, followup.name, unapproved.name, wrongChannel.name, symlinked.name, directory.name, "stray.txt"]));
  assert.deepEqual((await history(await syncFolder(b.files), "global")).heads, [followup.id]);
  assert.deepEqual((await git(remote, "ls-tree", "--name-only", branch)).split("\n").sort(), sorted([first.name, followup.name]));
  assert.equal(await git(remote, "rev-list", "--count", branch), "2");
});

posix("a reviewed child cannot export an unreviewed parent", async (t) => {
  const { remote, host } = await fixture(t);
  const a = await host();
  const parent = await a.revise("Not reviewed yet");
  const child = await a.revise("Reviewed child", { previous: parent, mark: true });
  await assert.rejects(a.sync(), /history/i);
  assert.equal(await git(remote, "for-each-ref"), "");
  await a.approve(parent.name);
  assert.deepEqual(await a.sync(), new Set([parent.name, child.name]));
});

posix("concurrent independent approvals converge after retry without losing either revision", async (t) => {
  const { host } = await fixture(t);
  const a = await host();
  const b = await host();
  const one = await a.revise("First independent revision", { mark: true });
  const two = await b.revise("Second independent revision", { mark: true });
  const results = await Promise.allSettled([a.sync(), b.sync()]);
  assert.ok(results.some((result) => result.status === "fulfilled"));
  await a.sync();
  assert.deepEqual(await b.sync(), new Set([one.name, two.name]));
  assert.deepEqual(await a.sync(), new Set([one.name, two.name]));
});

posix("a disallowed channel prevents importing any files", async (t) => {
  const { host } = await fixture(t);
  const a = await host();
  const b = await host();
  const one = await a.revise("Allowed", { mark: true });
  const two = await a.revise("Outside scope", { channel: project, mark: true });
  await a.sync([...global, project]);
  await assert.rejects(b.sync(), /unenrolled channel/);
  assert.deepEqual(await readdir(b.files), []);
  assert.deepEqual(await b.sync([...global, project]), new Set([one.name, two.name]));
});

posix("rejects unexpected names, file modes, size and digest before importing or uploading", async (t) => {
  const { remote, host, treeWith, changeTip } = await fixture(t);
  const a = await host();
  const { name, revision } = await a.revise("A valid local revision", { mark: true });
  const raw = `${JSON.stringify(revision)}\n`;
  for (const [filename, body, mode] of [
    ["stray.txt", raw, "100644"],
    [`${name}\n`, raw, "100644"],
    [`nested/${name}`, raw, "100644"],
    [name, raw, "100755"],
    [name, "outside", "120000"],
    [name, raw + "x".repeat(64 * 1024), "100644"],
    [name, raw.replace("valid", "invalid"), "100644"],
  ]) {
    const tip = await changeTip(await treeWith(filename, body, mode));
    await assert.rejects(a.sync(), /history/i);
    assert.deepEqual(await readdir(a.files), [name]);
    assert.equal(await git(remote, "rev-parse", branch), tip);
  }
});

posix("rejects rollback, branch loss, and a deletion hidden by a later re-add", async (t) => {
  const { remote, host, changeTip } = await fixture(t);
  const a = await host();
  const one = await a.revise("Immutable first revision", { mark: true });
  await a.sync();
  const first = await git(remote, "rev-parse", branch);
  const two = await a.revise("Immutable next revision", { mark: true });
  await a.sync();
  const second = await git(remote, "rev-parse", branch);
  await git(remote, "update-ref", branch, first);
  await assert.rejects(a.sync(), /history/i);
  await git(remote, "update-ref", "-d", branch);
  await assert.rejects(a.sync(), /history/i);

  const original = await git(remote, "rev-parse", `${second}^{tree}`);
  const deleted = await changeTip(await git(remote, "rev-parse", `${first}^{tree}`), second);
  await changeTip(original, deleted);
  await assert.rejects(a.sync(), /history/i);
  assert.deepEqual(sorted(await readdir(a.files)), sorted([one.name, two.name]));
});

posix("ignores inherited Git URL rewriting and never invokes remote receive hooks", async (t) => {
  const { remote, host } = await fixture(t);
  const a = await host();
  const one = await a.revise("Pinned endpoint only", { mark: true });
  const hooks = join(remote, "hooks");
  await mkdir(hooks);
  await writeFile(join(hooks, "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const env = { GIT_CONFIG_COUNT: "1", [`GIT_CONFIG_KEY_0`]: `url.${join(a.dir, "other.git")}.insteadOf`, GIT_CONFIG_VALUE_0: remote };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try { assert.deepEqual(await a.sync(), new Set([one.name])); }
  finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.equal(await git(remote, "ls-tree", "--name-only", branch), one.name);
  await git(join(a.dir, "git"), "config", "--add", `url.${join(a.dir, "other.git")}.insteadOf`, remote);
  await assert.rejects(a.sync(), /exchange failed/);
});

posix("retry clears an interrupted staging link without overwriting the published file", async (t) => {
  const { host } = await fixture(t);
  const a = await host();
  const b = await host();
  const one = await a.revise("Already linked before interruption", { mark: true });
  await a.sync();
  const staging = join(b.dir, "transport-stage");
  await mkdir(staging, { mode: 0o700 });
  const raw = await readFile(join(a.files, one.name));
  await writeFile(join(staging, one.name), raw);
  await link(join(staging, one.name), join(b.files, one.name));
  assert.deepEqual(await b.sync(), new Set([one.name]));
  assert.deepEqual(await readFile(join(b.files, one.name)), raw);
  assert.deepEqual((await history(await syncFolder(b.files), "global")).heads, [one.id]);
});

posix("an absent endpoint or an unsupported protocol fails without exposing paths", async (t) => {
  const { host } = await fixture(t);
  const a = await host();
  await assert.rejects(exchange(a.dir, join(a.dir, "missing.git"), global), { message: "Private memory Git exchange failed. Check connectivity and retry." });
  await assert.rejects(exchange(a.dir, "https://example.invalid/repo", global), /exchange failed/);
  assert.deepEqual(await readdir(a.files), []);
});

posix("accepts only canonical local paths and plain SSH URLs as endpoints", () => {
  for (const remote of ["/srv/memory.git", "/srv/shared memory/notes.git", "ssh://user@host.example/srv/memory.git", "ssh://user@192.0.2.1/srv/memory.git"]) {
    assert.equal(validRemote(remote), true, remote);
  }
  for (const remote of [
    "", "/", "memory.git", "./memory.git", "~/memory.git", "/srv/memory.git/", "/srv/../memory.git", "/srv/./memory.git", "/srv//memory.git", "/srv/a:b.git",
    "/srv/memory.git\n", "ssh://host.example/srv/memory.git", "ssh://user@host.example:22/srv/memory.git", "ssh://user@-oProxyCommand=x/srv",
    "ssh://-user@host.example/srv", "ssh://user@host.example/srv/../etc", "ssh://user@host.example/srv/./memory.git", "ssh://user@host.example/",
    "ssh://user@host.example", "user@host.example:memory.git", "file:///srv/memory.git", "https://example.invalid/memory.git", "ext::sh -c id",
  ]) assert.equal(validRemote(remote), false, JSON.stringify(remote));
});

posix("a local endpoint must be the real path of a bare repository", async (t) => {
  const { remote, host } = await fixture(t);
  const a = await host();
  await a.revise("Needs a bare endpoint", { mark: true });
  const linked = join(a.dir, "linked.git");
  await symlink(remote, linked);
  const worktree = join(a.dir, "worktree");
  await mkdir(worktree);
  await git(worktree, "init", "--template=", "--object-format=sha1");
  for (const endpoint of [linked, worktree, join(worktree, ".git"), `${remote}/`, join(remote, "objects")]) {
    await assert.rejects(exchange(a.dir, endpoint, global), /exchange failed/);
  }
  assert.equal(await git(remote, "for-each-ref"), "");
});

posix("push requires the fetched tip, even when the branch disappears before publication", async (t) => {
  const { remote, host } = await fixture(t);
  const a = await host();
  await a.revise("Published first", { mark: true });
  await a.sync();
  await a.revise("Publish only over the fetched tip", { mark: true });
  const childProcess = createRequire(import.meta.url)("node:child_process");
  const { spawn } = childProcess;
  // Delete the branch between fetch and push; without a lease Git would recreate it.
  childProcess.spawn = (command, args, options) => {
    if (args.includes("push")) execFileSync("git", ["-C", remote, "update-ref", "-d", branch], { env });
    return spawn(command, args, options);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(a.sync(), /exchange failed/); }
  finally {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  }
  assert.equal(await git(remote, "for-each-ref"), "");
  await assert.rejects(a.sync(), /history/i);
});

posix("accepts the macOS default cache configuration but no other settings", async (t) => {
  const { host } = await fixture(t);
  const a = await host();
  const one = await a.revise("Shared from macOS", { mark: true });
  assert.deepEqual(await a.sync(), new Set([one.name]));
  const config = join(a.dir, "git", "config");
  const base = "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n";
  await writeFile(config, `${base}\tignorecase = true\n\tprecomposeunicode = true\n`);
  assert.deepEqual(await a.sync(), new Set([one.name]));
  await writeFile(config, `${base}\tprecomposeunicode = false\n`);
  assert.deepEqual(await a.sync(), new Set([one.name]));
  for (const extra of ["\tignorecase = false\n", "\tsshCommand = false\n", "[include]\n\tpath = /dev/null\n"]) {
    await writeFile(config, `${base}${extra}`);
    await assert.rejects(a.sync(), /exchange failed/);
  }
});
