import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pairing } from "../src/pairing.ts";

const skip = !["linux", "darwin"].includes(process.platform);
async function profile(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "psm-profile-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "pairing.json");
  const config = { version: 1, private: true, remote: join(dir, "notes.git"), projects: { [randomUUID()]: "a".repeat(64) } };
  const configure = overrides => writeFile(file, JSON.stringify({ ...config, ...overrides }), { mode: 0o600 });
  return { dir, file, config, configure };
}

test("local by default; only the private profile can enroll channels and authorize automatic sharing", { skip }, async t => {
  const { dir, file, config, configure } = await profile(t);
  assert.equal(await pairing(dir), undefined);
  for (const override of [
    { version: 2 }, { private: false }, { private: undefined }, { autoShare: "true" }, { enabled: true },
    { projects: {} }, { projects: { name: "a".repeat(64) } }, { projects: { [randomUUID()]: "global" } },
    { projects: { ...config.projects, [randomUUID()]: "a".repeat(64) } }, { remote: "../shared" },
  ]) {
    await configure(override);
    await assert.rejects(pairing(dir), /Pairing paused/);
  }
  await configure();
  await chmod(file, 0o644);
  await assert.rejects(pairing(dir), /Pairing paused/);
  await chmod(file, 0o600);
  await mkdir(join(dir, ".git"));
  await assert.rejects(pairing(dir), /Pairing paused/);
  await rm(join(dir, ".git"), { recursive: true });
  await assert.rejects(lstat(join(dir, "pair")), { code: "ENOENT" });
  const first = await pairing(dir);
  assert.equal(first.autoShare, false);
  assert.deepEqual(first.channels, Object.values(config.projects));
  await configure({ global: true, autoShare: true });
  await assert.rejects(first.recheck(), /Pairing paused/);
  const second = await pairing(dir);
  assert.equal(second.autoShare, true);
  assert.deepEqual(second.channels, [...first.channels, "global"]);
  await unlink(file);
  await assert.rejects(second.recheck(), /Pairing paused/);
  assert.equal(await pairing(dir), undefined);
});

test("pairing explains and rejects a group-writable parent even with a private file", { skip }, async t => {
  const { dir, config } = await profile(t);
  const profileDir = join(dir, "pi-smart-mem");
  await mkdir(profileDir, { mode: 0o700 });
  await writeFile(join(profileDir, "pairing.json"), JSON.stringify(config), { mode: 0o600 });
  await chmod(dir, 0o775);
  await assert.rejects(pairing(profileDir), /parent directory permissions/);
  await chmod(dir, 0o755);
  assert.ok(await pairing(profileDir));
});

test("configuration links, redirected history and a lost pin cannot redirect earlier approvals", { skip }, async t => {
  const { dir, file, configure } = await profile(t);
  const outside = await profile(t);
  await outside.configure();
  await symlink(outside.file, file);
  await assert.rejects(pairing(dir), /Pairing paused/);
  await unlink(file);
  await configure();
  const peer = await pairing(dir);
  await configure({ remote: outside.config.remote });
  await assert.rejects(peer.recheck(), /Pairing paused/);
  await assert.rejects(pairing(dir), /Pairing paused/);
  await unlink(join(peer.root, "destination"));
  await assert.rejects(pairing(dir), /Pairing paused/);
});
