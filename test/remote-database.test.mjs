import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { engineVersion } from "@surrealdb/node";
import { NotAllowedError, QueryError, UnexpectedConnectionError } from "surrealdb";
import { RemoteDatabase } from "../src/remote-database.ts";

const url = "ws://db.internal:8000";
const credentials = { username: "psm-user", password: "s3cret-password" };
const conflict = () => new QueryError({ kind: "Query", message: "Transaction conflict. This transaction can be retried", details: { kind: "TransactionConflict" } });

function fakeClient(version = `surrealdb-${engineVersion()}`) {
  const listeners = new Set();
  return {
    closed: false,
    version: async () => ({ version }),
    close: async function () { this.closed = true; return true; },
    subscribe(event, listener) {
      if (event !== "disconnected") return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    drop() { for (const listener of [...listeners]) listener(); },
  };
}

function harness(connect = async () => fakeClient(), options = {}) {
  const calls = [];
  const remote = new RemoteDatabase(url, async () => credentials, { ...options, connect: async (connection) => {
    calls.push(connection);
    return connect(connection);
  } });
  return { remote, calls };
}

const assertSafe = (error, pattern) => {
  assert.match(error.message, pattern);
  for (const secret of [url, credentials.password]) assert.ok(!String(error).includes(secret), `leaked ${secret}`);
  assert.equal(error.cause, undefined);
  return true;
};

test("remote connections open lazily once, are shared and reconnect only after a drop", async () => {
  const clients = [];
  const { remote, calls } = harness(async () => { const client = fakeClient(); clients.push(client); return client; });
  assert.equal(calls.length, 0);
  const seen = await Promise.all([1, 2, 3].map((n) => remote.run(async (db) => [n, db])));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].credentials, credentials);
  assert.ok(seen.every(([, db]) => db === clients[0]));
  clients[0].drop();
  assert.equal(await remote.run(async (db) => db), clients[1]);
  assert.equal(calls.length, 2);
  await remote.close();
  assert.ok(clients[1].closed);
  await assert.rejects(remote.run(async () => 1), /closed/);
});

test("remote connect has a deadline and later calls back off instead of retrying in a loop", async () => {
  let signal;
  const { remote, calls } = harness((connection) => { signal = connection.signal; return new Promise(() => {}); }, { connectTimeoutMs: 50 });
  await assert.rejects(remote.run(async () => 1), (error) => assertSafe(error, /did not respond within 0.05s/));
  assert.ok(signal.aborted);
  assert.match(remote.problem, /did not respond/);
  await assert.rejects(remote.run(async () => 1), (error) => assertSafe(error, /Retrying in \d+s/));
  assert.equal(calls.length, 1);
});

test("closing cancels a connection attempt that is still in flight", { timeout: 5_000 }, async () => {
  let signal;
  const { remote } = harness((connection) => { signal = connection.signal; return new Promise(() => {}); }, { connectTimeoutMs: 60_000 });
  const pending = remote.run(async () => 1);
  await delay(10);
  const started = Date.now();
  await remote.close();
  assert.ok(Date.now() - started < 1_000);
  assert.ok(signal.aborted);
  await assert.rejects(pending, (error) => assertSafe(error, /connection is closed/));
});

test("closing while reading credentials never starts a late connection", async () => {
  const reading = Promise.withResolvers();
  let called = false;
  const remote = new RemoteDatabase(url, () => reading.promise, { connect: async () => { called = true; return fakeClient(); } });
  const pending = remote.run(async () => 1);
  const closing = remote.close();
  reading.resolve(credentials);
  await assert.rejects(pending, /connection is closed/);
  await closing;
  assert.equal(called, false);
});

test("remote failures are sanitized: credentials, unreachable servers, versions and query errors", async (t) => {
  await t.test("rejected credentials", async () => {
    const { remote } = harness(async () => { throw new NotAllowedError({ kind: "NotAllowed", message: `bad ${credentials.password} for ${url}` }); });
    await assert.rejects(remote.run(async () => 1), (error) => assertSafe(error, /rejected the username or password/));
  });
  await t.test("unreachable", async () => {
    const { remote } = harness(async () => { throw new UnexpectedConnectionError(new Error(`connect ECONNREFUSED ${url}`)); });
    await assert.rejects(remote.run(async () => 1), (error) => assertSafe(error, /^Smart Mem shared database is unreachable$/));
  });
  await t.test("missing credentials", async () => {
    const remote = new RemoteDatabase(url, async () => { throw new Error(`ENOENT ${credentials.password}`); }, { connect: async () => fakeClient() });
    await assert.rejects(remote.run(async () => 1), (error) => assertSafe(error, /Cannot read Smart Mem shared database credentials/));
  });
  await t.test("server major version", async () => {
    const client = fakeClient("surrealdb-99.0.0");
    const { remote } = harness(async () => client);
    await assert.rejects(remote.run(async () => 1), (error) => assertSafe(error, /runs surrealdb-99\.0\.0; this Smart Mem requires SurrealDB \d+\.x/));
    assert.ok(client.closed);
  });
  await t.test("query errors keep their meaning without secrets", async () => {
    const { remote } = harness();
    await assert.rejects(remote.run(async () => { throw new Error(`Thrown: ${credentials.password} at ${url} changed for /psm-user-guide`, { cause: credentials }); }),
      (error) => assertSafe(error, /^Thrown: \[redacted\] at \[redacted\] changed for \/psm-user-guide$/));
  });
  await t.test("query deadline", async () => {
    const { remote, calls } = harness(undefined, { queryTimeoutMs: 1234 });
    await assert.rejects(remote.run(async () => { throw new DOMException("The operation timed out.", "TimeoutError"); }), (error) => assertSafe(error, /timed out after 1.234s/));
    assert.equal(calls[0].queryTimeoutMs, 1234);
  });
});

test("a lost connection fails the call and the next call reconnects", async () => {
  const clients = [];
  const { remote, calls } = harness(async () => { const client = fakeClient(); clients.push(client); return client; });
  await assert.rejects(remote.run(async () => { const error = new Error("closed"); error.name = "CallTerminatedError"; throw error; }), /connection was lost/);
  await delay(0);
  assert.ok(clients[0].closed);
  assert.equal(await remote.run(async () => "ok"), "ok");
  assert.equal(calls.length, 2);
});

test("remote actions rerun only on retryable conflicts, boundedly, and stop on abort", async () => {
  const { remote } = harness();
  let attempts = 0;
  assert.equal(await remote.run(async () => { if (++attempts < 3) throw conflict(); return "done"; }), "done");
  assert.equal(attempts, 3);
  attempts = 0;
  await assert.rejects(remote.run(async () => { attempts++; throw conflict(); }), /can be retried/);
  assert.equal(attempts, 5);
  attempts = 0;
  await assert.rejects(remote.run(async () => { attempts++; throw new Error("Unique index violated"); }), /Unique index/);
  assert.equal(attempts, 1);
  const controller = new AbortController();
  const pending = remote.run(() => new Promise(() => {}), controller.signal);
  controller.abort(new Error("stop"));
  await assert.rejects(pending, /^Error: stop$/);
});

test("timeouts, lost logins and wrapped connection errors drop the client so the next call reconnects", async () => {
  const failures = {
    timeout: () => new DOMException("The operation timed out.", "TimeoutError"),
    login: () => new NotAllowedError({ kind: "NotAllowed", message: "Anonymous access not allowed" }),
    wrapped: () => { const lost = new Error("closed"); lost.name = "CallTerminatedError"; return new Error("Smart Mem database migration 4 → 5 failed", { cause: lost }); },
  };
  for (const [name, failure] of Object.entries(failures)) {
    const clients = [];
    const { remote, calls } = harness(async () => { const client = fakeClient(); clients.push(client); return client; });
    await assert.rejects(remote.run(async () => { throw failure(); }), (error) => assertSafe(error, /./));
    await delay(0);
    assert.ok(clients[0].closed, name);
    assert.equal(await remote.run(async () => "ok"), "ok");
    assert.equal(calls.length, 2, name);
  }
});
