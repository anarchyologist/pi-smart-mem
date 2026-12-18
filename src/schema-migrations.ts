import { isRetryableConflict, NotFoundError, type Surreal } from "surrealdb";
import { databaseAccessSchema } from "./database-access.ts";

// Version zero is the initialized schema before version tracking was added.
const migrations = [
  "DEFINE FIELD IF NOT EXISTS consolidated ON memory TYPE option<bool>;",
  "DEFINE FIELD IF NOT EXISTS linkChecked ON memory TYPE option<bool>;",
  "DEFINE FIELD IF NOT EXISTS conflictChecked ON memory TYPE option<bool>;",
  databaseAccessSchema,
] as const;

const schemaTable = "smart_schema";
export const schemaRecord = `${schemaTable}:current`;
export const schemaVersion = migrations.length;
const setVersion = (version: number) => `
  DEFINE TABLE IF NOT EXISTS ${schemaTable} SCHEMAFULL;
  DEFINE FIELD IF NOT EXISTS version ON ${schemaTable} TYPE int;
  UPSERT ${schemaRecord} SET version = ${version};`;

// New databases have no existing rows to migrate. Apply the schema additions
// and stamp the latest version in the same transaction as initialization.
export const freshSchema = `${migrations.join("\n")}\n${setVersion(migrations.length)}`;

export type SchemaMigrationObserver = (stage: "start" | "applied", from: number, to: number) => void;

const concurrentChange = "Smart Mem schema changed during migration";

// Each step applies only if the stored version is still the one it read, so a
// client on a shared server never re-stamps a version another client advanced.
const guardedStep = (from: number) => `BEGIN TRANSACTION;
  DEFINE TABLE IF NOT EXISTS ${schemaTable} SCHEMAFULL;
  DEFINE FIELD IF NOT EXISTS version ON ${schemaTable} TYPE int;
  IF ((SELECT VALUE version FROM ONLY ${schemaRecord}) ?? 0) != ${from} { THROW "${concurrentChange}"; };
  ${migrations[from]}
  ${setVersion(from + 1)}
  COMMIT TRANSACTION;`;

async function storedVersion(db: Surreal): Promise<number> {
  let stored: { version: number } | undefined;
  try { [stored] = await db.query<[typeof stored]>(`SELECT version FROM ONLY ${schemaRecord}`); }
  catch (error) {
    if (!(error instanceof NotFoundError) || error.tableName !== schemaTable) throw error;
  }
  const version = stored === undefined ? 0 : stored.version;
  if (!Number.isSafeInteger(version) || version < 0) throw new Error("Invalid Smart Mem database schema version");
  if (version > migrations.length) {
    throw new Error(`Smart Mem database schema ${version} is newer than supported schema ${migrations.length}. Update Smart Mem.`);
  }
  return version;
}

// Locally the caller holds the database lock. On a shared server another client
// can migrate at the same time; a step it already applied is reread, not repeated.
export async function migrateSchema(db: Surreal, observe?: SchemaMigrationObserver, signal?: AbortSignal): Promise<void> {
  for (let from = await storedVersion(db), rereads = 0; from < migrations.length;) {
    signal?.throwIfAborted();
    const to = from + 1;
    observe?.("start", from, to);
    try {
      await db.query(guardedStep(from));
    } catch (error) {
      if ((String(error).includes(concurrentChange) || isRetryableConflict(error)) && rereads++ < migrations.length) {
        from = await storedVersion(db);
        continue;
      }
      throw new Error(`Smart Mem database migration ${from} → ${to} failed: ${String(error)}`, { cause: error });
    }
    observe?.("applied", from, to);
    from = to;
  }
}
