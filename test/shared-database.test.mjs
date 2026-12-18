import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SharedDatabaseError } from "../src/remote-database.ts";
import { configureSharedDatabase, parseSharedDatabaseUrl, sessionCredentials } from "../src/shared-database.ts";
import { SettingsFile } from "../src/settings.ts";

const password = "correct-horse-battery";

async function fixture(t, answers, tester = async () => "Connected. The shared database uses fixture (3d).") {
  const directory = await mkdtemp(join(tmpdir(), "smart-mem-shared-settings-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = new SettingsFile(directory);
  const notices = [];
  const tested = [];
  const queue = [...answers];
  const ctx = { ui: {
    select: async (title, options) => { const answer = queue.shift(); assert.ok(options.includes(answer), `${title}: ${answer}`); return answer; },
    input: async () => queue.shift(),
    confirm: async () => queue.shift(),
    notify: (message, level) => notices.push([message, level]),
  } };
  const run = () => configureSharedDatabase(ctx, file, directory, async (...args) => { tested.push(args); return tester(...args); });
  return { directory, file, notices, tested, run };
}

test("shared database URLs must be ws or wss without credentials, and errors never echo them", () => {
  assert.equal(parseSharedDatabaseUrl(" ws://memory-server:8000 "), "ws://memory-server:8000/");
  assert.equal(parseSharedDatabaseUrl("wss://db.example.test/rpc"), "wss://db.example.test/rpc");
  for (const value of [`ws://psm:${password}@db:8000`, `http://db:8000`, `ws://db:8000/?token=${password}`, `not a url ${password}`]) {
    assert.throws(() => parseSharedDatabaseUrl(value), (error) => !error.message.includes(password) && !error.message.includes("db:8000"));
  }
});

test("saving a shared database tests the connection, stores credentials privately and asks for /reload", async (t) => {
  const { directory, file, notices, tested, run } = await fixture(t, ["Use a shared server", "ws://memory-server:8000", "psm", password]);
  await run();
  assert.deepEqual(tested, [["ws://memory-server:8000/", { username: "psm", password }]]);
  assert.equal((await file.read()).sharedDatabase, "ws://memory-server:8000/");
  assert.deepEqual(await sessionCredentials(directory, "ws://memory-server:8000/", file)(), { username: "psm", password });
  if (process.platform !== "win32") assert.equal((await stat(join(directory, "shared-database-credentials.json"))).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(join(directory, "settings.json"), "utf8"), new RegExp(password));
  assert.deepEqual(notices, [["Test connection: Connected. The shared database uses fixture (3d). Run /reload to switch this session to the shared database.", "info"]]);
});

test("an old session cannot reconnect to its server with another server's saved password", async (t) => {
  const old = "wss://old.example.test/";
  const next = "wss://new.example.test/";
  const { directory, file, run } = await fixture(t, ["Use a shared server", old, "psm", "old-password",
    "Change server or credentials", next, "psm", password]);
  await run();
  const reconnect = sessionCredentials(directory, old, file);
  assert.equal((await reconnect()).password, "old-password");
  await run();
  await assert.rejects(reconnect(), /different server/);
  assert.equal((await sessionCredentials(directory, next, file)()).password, password);
  // Older builds only read top-level credentials. They must fail closed too.
  assert.equal(JSON.parse(await readFile(join(directory, "shared-database-credentials.json"), "utf8")).password, undefined);
});

test("a reconnect refuses credentials rewritten by a legacy build", async (t) => {
  const url = "wss://old.example.test/";
  const { directory, file, run } = await fixture(t, ["Change server or credentials", url, "psm", password]);
  const legacy = (password) => writeFile(join(directory, "shared-database-credentials.json"), JSON.stringify({ username: "psm", password }));
  await file.update({ sharedDatabase: url });
  await legacy("original");
  const reconnect = sessionCredentials(directory, url, file);
  assert.equal((await reconnect()).password, "original");
  assert.equal((await reconnect()).password, "original");
  await legacy("another-server");
  await assert.rejects(reconnect(), /credentials changed/);
  await run();
  assert.equal((await reconnect()).password, password);
  await legacy("original");
  await assert.rejects(reconnect(), /credentials changed/);
});

test("a failed connection test saves nothing unless confirmed; clearing removes the credentials", async (t) => {
  const failing = async () => { throw new SharedDatabaseError("Smart Mem shared database rejected the username or password"); };
  const declined = await fixture(t, ["Use a shared server", "ws://memory-server:8000", "psm", password, false], failing);
  await declined.run();
  assert.equal((await declined.file.read()).sharedDatabase, undefined);
  await assert.rejects(sessionCredentials(declined.directory, "ws://memory-server:8000/", declined.file)(), /credentials are missing/);

  const { file, notices, run } = await fixture(t, ["Use a shared server", "ws://psm@memory-server:8000"]);
  await run();
  assert.equal((await file.read()).sharedDatabase, undefined);
  assert.match(notices[0][0], /Remove the username and password/);

  const saved = await fixture(t, ["Use a shared server", "ws://memory-server:8000", "psm", password, true, "Use the local database", true], failing);
  await saved.run();
  assert.equal((await saved.file.read()).sharedDatabase, "ws://memory-server:8000/");
  assert.match(saved.notices[0][0], /rejected the username or password/);
  await saved.run();
  assert.equal((await saved.file.read()).sharedDatabase, undefined);
  await assert.rejects(sessionCredentials(saved.directory, "ws://memory-server:8000/", saved.file)(), /credentials are missing/);
});

test("settings reject a hand-edited shared database URL with credentials", async (t) => {
  const { directory, file } = await fixture(t, []);
  await writeFile(join(directory, "settings.json"), JSON.stringify({ sharedDatabase: `ws://psm:${password}@db:8000` }));
  await assert.rejects(file.read(), (error) => error.message === "Invalid Smart Mem setting: sharedDatabase");
  await writeFile(join(directory, "shared-database-credentials.json"), `{"username": "psm", "password": "${password}"`);
  await assert.rejects(sessionCredentials(directory, "ws://db:8000/", file)(), (error) => !error.message.includes(password));
});
