import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Surreal } from "surrealdb";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MemoryStore, type EmbeddingSpace } from "./memory-store.ts";
import { schemaRecord, schemaVersion } from "./schema-migrations.ts";
import { RemoteDatabase, SharedDatabaseError, type RemoteCredentials } from "./remote-database.ts";
import type { SettingsFile } from "./settings.ts";

const credentialsFile = "shared-database-credentials.json";
const missing = "Smart Mem shared database credentials are missing. Set them under Shared database in /psm-settings.";
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

// Messages never echo the value: a rejected URL may contain credentials.
export function parseSharedDatabaseUrl(value: string): string {
  let url: URL;
  try { url = new URL(value.trim()); }
  catch { throw new Error("Enter a ws:// or wss:// URL, for example ws://memory-server:8000"); }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new Error("The shared database URL must start with ws:// or wss://");
  if (url.username || url.password) throw new Error("Remove the username and password from the URL. Smart Mem asks for them separately.");
  if (url.search || url.hash) throw new Error("The shared database URL cannot contain a query or fragment");
  return url.href;
}

// Unbound credentials from older builds are safe to reuse only if they were
// present at session start and have not changed. Never downgrade a bound file.
export function sessionCredentials(directory: string, url: string, file: SettingsFile): () => Promise<RemoteCredentials> {
  let first = true;
  let original: RemoteCredentials | undefined;
  return async () => {
    const initial = first;
    first = false;
    const { legacy, credentials } = await readSharedCredentials(directory, url);
    if (!legacy) original = undefined;
    else if (initial && (await file.read()).sharedDatabase === url) original = credentials;
    else if (original?.username !== credentials.username || original.password !== credentials.password) {
      throw new SharedDatabaseError("Smart Mem shared database credentials changed. Check /psm-settings and run /reload.");
    }
    return credentials;
  };
}

async function readSharedCredentials(directory: string, url: string) {
  let value: Partial<RemoteCredentials> & { url?: string; credentials?: RemoteCredentials };
  try { value = JSON.parse(await readFile(join(directory, credentialsFile), "utf8")); }
  catch (error) {
    throw new SharedDatabaseError((error as NodeJS.ErrnoException).code === "ENOENT" ? missing : "Cannot read Smart Mem shared database credentials");
  }
  // Pre-release files stored the credentials directly. New saves nest them so even
  // an older session still running cannot send a new password to its old server.
  if (!value || typeof value !== "object") throw new SharedDatabaseError(missing);
  const legacy = !("url" in value) && !("credentials" in value);
  if (!legacy && value.url !== url) throw new SharedDatabaseError("Smart Mem credentials belong to a different server. Run /reload or check /psm-settings.");
  const { username, password } = (legacy ? value : value.credentials) ?? {};
  if (typeof username !== "string" || !username || typeof password !== "string" || !password) throw new SharedDatabaseError(missing);
  return { legacy, credentials: { username, password } };
}

async function writeSharedCredentials(directory: string, url: string, credentials: RemoteCredentials): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = join(directory, `.${credentialsFile}-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify({ url, credentials }) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temp, join(directory, credentialsFile));
  } finally { await rm(temp, { force: true }); }
}

// A server can be upgraded or restored while the session is disconnected.
export async function checkSharedStore(db: Surreal, expected: EmbeddingSpace): Promise<void> {
  const [version, space] = await db.query<[number | undefined, EmbeddingSpace | undefined]>(
    `SELECT VALUE version FROM ONLY ${schemaRecord}; SELECT model, dimensions FROM ONLY mem_config:embedding;`);
  if (version !== schemaVersion) {
    throw new SharedDatabaseError(typeof version === "number" && version > schemaVersion
      ? "Smart Mem shared database schema is newer than supported. Update Smart Mem."
      : "Smart Mem shared database schema changed. Run /reload before continuing.");
  }
  if (space?.model !== expected.model || space.dimensions !== expected.dimensions) {
    throw new SharedDatabaseError("Smart Mem shared database embedding model or dimensions changed. Run /reload before continuing.");
  }
}

export async function testSharedDatabase(url: string, credentials: RemoteCredentials, options?: ConstructorParameters<typeof RemoteDatabase>[2]): Promise<string> {
  const remote = new RemoteDatabase(url, async () => credentials, options);
  try {
    const space = await new MemoryStore(undefined, remote).embeddingSpace();
    return space ? `Connected. The shared database uses ${space.model} (${space.dimensions}d).`
      : `Connected. The shared database is empty: run /psm-setup after /reload to initialize it.`;
  } finally { await remote.close(); }
}

export const sharedDatabaseLabel = (url: string | undefined) => url ? new URL(url).host : "Off";

export async function configureSharedDatabase(ctx: ExtensionContext, file: SettingsFile, directory: string, test = testSharedDatabase): Promise<void> {
  const current = (await file.read()).sharedDatabase;
  const change = current ? "Change server or credentials" : "Use a shared server";
  const local = "Use the local database";
  const action = await ctx.ui.select(`Shared database: ${sharedDatabaseLabel(current)} (changes apply after /reload)`, current ? [change, local] : [change]);
  if (action === local) {
    if (!await ctx.ui.confirm("Use the local database?", "Memories on the shared server stay there. After /reload this machine uses its local store again.")) return;
    await file.update({ sharedDatabase: undefined });
    await rm(join(directory, credentialsFile), { force: true });
    ctx.ui.notify("Shared database cleared. Run /reload to use the local database.", "info");
    return;
  }
  if (action !== change) return;
  const entered = await ctx.ui.input("Server URL: ws:// only on an encrypted private network such as Tailscale, otherwise wss://", current ?? "ws://memory-server:8000");
  if (!entered?.trim()) return;
  let url: string;
  try { url = parseSharedDatabaseUrl(entered); }
  catch (error) {
    ctx.ui.notify(errorText(error), "warning");
    return;
  }
  const username = (await ctx.ui.input("Namespace username on the server"))?.trim();
  if (!username) return;
  const password = await ctx.ui.input("Password (visible while typing; saved in a private file next to settings.json)");
  if (!password) return;
  let result: string;
  let connected = true;
  try { result = await test(url, { username, password }); }
  catch (error) {
    connected = false;
    result = errorText(error);
  }
  if (!connected && !await ctx.ui.confirm("Test connection failed", `${result}\n\nSave these settings anyway?`)) return;
  await writeSharedCredentials(directory, url, { username, password });
  await file.update({ sharedDatabase: url });
  ctx.ui.notify(`Test connection: ${result} Run /reload to switch this session to the shared database.`, connected ? "info" : "warning");
}
