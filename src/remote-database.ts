import { setTimeout as delay } from "node:timers/promises";
import { engineVersion } from "@surrealdb/node";
import { isRetryableConflict, NotAllowedError, Surreal } from "surrealdb";
import { databaseName, databaseNamespace } from "./database.ts";

export type RemoteCredentials = { username: string; password: string };
export type RemoteConnection = { url: string; credentials: RemoteCredentials; signal: AbortSignal; queryTimeoutMs: number };
export type Connect = (connection: RemoteConnection) => Promise<Surreal>;
type Options = { connect?: Connect; connectTimeoutMs?: number; queryTimeoutMs?: number };

const conflictAttempts = 5;
const backoff = { firstMs: 2_000, maxMs: 60_000 };
const connectionErrors = new Set(["CallTerminatedError", "ConnectionUnavailableError", "UnexpectedConnectionError", "ReconnectExhaustionError"]);
const major = (version: string) => /(\d+)\.\d+\.\d+/.exec(version)?.[1];

/** A failure whose message is safe to show and log: it never includes the URL or credentials. */
export class SharedDatabaseError extends Error {
  override name = "SharedDatabaseError";
}

export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * Like AbortSignal.timeout, but the timer keeps the process alive until it fires or
 * is cleared: a pending connection whose only timer is unreferenced can otherwise
 * leave a short-lived process with nothing to wake it.
 */
export function deadline(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/** Settles with the promise, or rejects with a TimeoutError after ms. */
export async function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  const limit = deadline(ms);
  try { return await abortable(promise, limit.signal); }
  finally { limit.clear(); }
}

export async function connectSurreal({ url, credentials, signal, queryTimeoutMs }: RemoteConnection): Promise<Surreal> {
  const db = new Surreal();
  const close = () => void db.close().catch(() => {});
  signal.addEventListener("abort", close, { once: true });
  try {
    // No SDK reconnect loop: the next call reconnects after a drop. Credentials go to
    // connect so the SDK can renew the session token; a one-off signin expires.
    // The database is selected separately because it may not exist before setup.
    await db.connect(url, {
      reconnect: false, requestTimeout: queryTimeoutMs,
      authentication: () => ({ namespace: databaseNamespace, username: credentials.username, password: credentials.password }),
    });
    await db.use({ namespace: databaseNamespace, database: databaseName });
    signal.throwIfAborted();
    return db;
  } catch (error) {
    close();
    throw error;
  } finally { signal.removeEventListener("abort", close); }
}

/**
 * One kept connection per process to a shared SurrealDB server.
 *
 * Nothing serializes callers across machines the way the embedded file lock does.
 * Every action must therefore make at most one non-idempotent write, as a single
 * statement or transaction with its preconditions inside it. That makes rerunning
 * the whole action after a retryable conflict safe: the failed attempt wrote nothing.
 */
export class RemoteDatabase {
  readonly #url: string;
  readonly #credentials: () => Promise<RemoteCredentials>;
  readonly #connect: Connect;
  readonly #connectTimeoutMs: number;
  readonly #queryTimeoutMs: number;
  #client?: Promise<Surreal>;
  #secrets: string[] = [];
  #failures = 0;
  #retryAt = 0;
  #problem?: SharedDatabaseError;
  #closed = false;
  readonly #closing = new AbortController();

  constructor(url: string, credentials: () => Promise<RemoteCredentials>, { connect = connectSurreal, connectTimeoutMs = 10_000, queryTimeoutMs = 30_000 }: Options = {}) {
    this.#url = url;
    this.#credentials = credentials;
    this.#connect = connect;
    this.#connectTimeoutMs = connectTimeoutMs;
    this.#queryTimeoutMs = queryTimeoutMs;
  }

  /** Installed once the session has opened or initialized a store. No caller
   * may use a replacement connection until the same store checks pass. */
  validateReconnect?: (db: Surreal) => Promise<void>;

  /** The last connection failure, until a later attempt succeeds. */
  get problem(): string | undefined { return this.#problem?.message; }

  async run<T>(action: (db: Surreal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      const db = await abortable(this.#open(), signal);
      try { return await abortable(action(db), signal); }
      catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (!isRetryableConflict(error) || attempt >= conflictAttempts) throw this.#sanitize(error, db);
      }
      await delay(attempt * 25 + Math.random() * 50, undefined, { signal });
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    // Cancels a connection attempt still in flight instead of waiting out its deadline.
    this.#closing.abort();
    const client = this.#client;
    this.#client = undefined;
    await client?.then((db) => db.close(), () => {});
  }

  #open(): Promise<Surreal> {
    if (this.#closed) return Promise.reject(new SharedDatabaseError("Smart Mem shared database connection is closed"));
    if (this.#client) return this.#client;
    const wait = this.#retryAt - Date.now();
    if (this.#problem && wait > 0) {
      return Promise.reject(new SharedDatabaseError(`${this.#problem.message}. Retrying in ${Math.ceil(wait / 1000)}s.`));
    }
    const client = this.#connectOnce();
    this.#client = client;
    client.then((db) => {
      this.#failures = 0;
      this.#problem = undefined;
      const stop = db.subscribe("disconnected", () => {
        stop();
        if (this.#client === client) this.#client = undefined;
      });
      if (this.#closed) void db.close();
    }, (error: SharedDatabaseError) => {
      if (this.#client === client) this.#client = undefined;
      this.#problem = error;
      this.#retryAt = Date.now() + Math.min(backoff.maxMs, backoff.firstMs * 2 ** this.#failures++);
    });
    return client;
  }

  async #connectOnce(): Promise<Surreal> {
    const limit = deadline(this.#connectTimeoutMs);
    try { return await this.#connectWithin(AbortSignal.any([limit.signal, this.#closing.signal])); }
    finally { limit.clear(); }
  }

  async #connectWithin(deadline: AbortSignal): Promise<Surreal> {
    let credentials: RemoteCredentials;
    try { credentials = await abortable(this.#credentials(), deadline); deadline.throwIfAborted(); }
    catch (error) {
      if (deadline.aborted) throw this.#connectionError(error, deadline);
      throw error instanceof SharedDatabaseError ? error : new SharedDatabaseError("Cannot read Smart Mem shared database credentials");
    }
    // The username is an identifier, often a common word, so it is not redacted.
    this.#secrets = [credentials.password, this.#url].filter(Boolean).sort((a, b) => b.length - a.length);
    const pending = this.#connect({ url: this.#url, credentials, signal: deadline, queryTimeoutMs: this.#queryTimeoutMs });
    let db: Surreal;
    try { db = await abortable(pending, deadline); }
    catch (error) {
      pending.then((late) => late.close(), () => {});
      throw this.#connectionError(error, deadline);
    }
    try {
      const { version } = await abortable(db.version(), deadline);
      const local = major(engineVersion());
      if (major(version) !== local) {
        throw new SharedDatabaseError(`Smart Mem shared database runs ${version.replace(/[^\w.-]/g, "")}; this Smart Mem requires SurrealDB ${local}.x`);
      }
      if (this.validateReconnect) await abortable(this.validateReconnect(db), deadline);
      return db;
    } catch (error) {
      void db.close().catch(() => {});
      throw this.#connectionError(error, deadline);
    }
  }

  #connectionError(error: unknown, deadline: AbortSignal): SharedDatabaseError {
    if (error instanceof SharedDatabaseError) return error;
    if (this.#closed) return new SharedDatabaseError("Smart Mem shared database connection is closed");
    if (deadline.aborted) return new SharedDatabaseError(`Smart Mem shared database did not respond within ${this.#connectTimeoutMs / 1000}s`);
    if (error instanceof NotAllowedError) return new SharedDatabaseError("Smart Mem shared database rejected the username or password");
    return new SharedDatabaseError("Smart Mem shared database is unreachable");
  }

  #sanitize(error: unknown, db: Surreal): Error {
    if (error instanceof SharedDatabaseError) return error;
    // Callers may wrap the SDK error, as schema migrations do.
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    // A silent socket, say after the laptop slept, would otherwise cost the full deadline on every call.
    if (cause instanceof DOMException && cause.name === "TimeoutError") {
      void this.#drop(db);
      return new SharedDatabaseError(`Smart Mem shared database query timed out after ${this.#queryTimeoutMs / 1000}s`);
    }
    if (cause instanceof Error && connectionErrors.has(cause.name)) {
      void this.#drop(db);
      return new SharedDatabaseError("Smart Mem shared database connection was lost");
    }
    // A session that lost its login, or a changed password, recovers on the next call.
    if (cause instanceof NotAllowedError) void this.#drop(db);
    // Query errors keep their message, minus anything that could identify the server or account.
    let message = error instanceof Error ? error.message : String(error);
    for (const secret of this.#secrets) message = message.replaceAll(secret, "[redacted]");
    return new Error(message);
  }

  async #drop(db: Surreal) {
    const current = await this.#client?.catch(() => undefined);
    if (current !== db) return;
    this.#client = undefined;
    await db.close().catch(() => {});
  }
}
