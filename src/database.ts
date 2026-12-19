import { mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { NodeEngine } from "@surrealdb/node";
import { ConnectionUnavailableError, Surreal, SurrealError, type ConnectionState, type SurrealQueryable } from "surrealdb";
import { withFileLock } from "./file-lock.ts";

export const DEFAULT_DATABASE_PATH = join(homedir(), ".pi", "agent", "pi-smart-mem", "db");
export const databaseNamespace = "smart_mem";
export const databaseName = "memory";

type EngineOptions = ConstructorParameters<typeof NodeEngine>[1];

function embeddedClient(directory: string, options?: EngineOptions): Surreal {
  // The embedded native binding takes a literal path after surrealkv://. The
  // SDK's URL serialization otherwise opens a percent-encoded directory.
  const endpoint = new URL("surrealkv:///db");
  endpoint.toString = () => `surrealkv://${directory}`;
  return new Surreal({ engines: {
    surrealkv: (context) => new class extends NodeEngine {
      override open(state: ConnectionState): void { super.open({ ...state, url: endpoint }); }
    }(context, options),
  } });
}

export type DatabaseTarget = string | { db: Surreal; installationId: string };

// Maintenance can retry model decisions, but must not replay failed server operations.
export class SharedDatabaseError extends Error {}

type WriteBatch = (sql: string, bindings: Record<string, unknown>) => Promise<unknown>;

// Embedded reads are already under the file lock; only the final batch needs
// a transaction. On a server the reads and the batch must share a transaction.
export function withMutation<T>(path: DatabaseTarget, action: (db: SurrealQueryable, write: WriteBatch) => Promise<T>, signal?: AbortSignal): Promise<T> {
  return withDatabase(path, false, async (db) => {
    if (typeof path === "string") {
      return action(db, (sql, bindings) => db.query(`BEGIN TRANSACTION; ${sql} COMMIT TRANSACTION;`, bindings).collect());
    }
    const tx = await db.beginTransaction();
    try {
      const result = await action(tx, (sql, bindings) => tx.query(sql, bindings).collect());
      await tx.commit();
      return result;
    } catch (error) {
      await tx.cancel().catch(() => {});
      throw error;
    }
  }, signal);
}

export async function withDatabase<T>(
  path: DatabaseTarget,
  initialize: boolean,
  action: (db: Surreal) => Promise<T>,
  signal?: AbortSignal,
  options?: EngineOptions,
): Promise<T> {
  if (typeof path !== "string") {
    signal?.throwIfAborted();
    try {
      if (!path.db.isConnected) throw new ConnectionUnavailableError();
      return await action(path.db);
    } catch (error) {
      if (error instanceof SurrealError) throw new SharedDatabaseError(error.message, { cause: error });
      throw error;
    }
  }
  const directory = resolve(path);
  if (initialize) await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  return withFileLock(`${directory}.lock`, async () => {
    if (!initialize && !(await stat(directory)).isDirectory()) {
      throw new Error(`Smart Mem database path is not a directory: ${directory}`);
    }
    if (initialize) await mkdir(directory, { mode: 0o700, recursive: true });
    const db = embeddedClient(directory, options);
    try {
      await db.connect("surrealkv:///db");
      await db.use({ namespace: databaseNamespace, database: databaseName });
      return await action(db);
    } finally {
      await db.close();
    }
  }, signal);
}
