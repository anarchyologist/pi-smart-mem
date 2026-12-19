import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Surreal } from "surrealdb";
import { databaseName, databaseNamespace, type DatabaseTarget } from "./database.ts";
import { withFileLock } from "./file-lock.ts";

// Keep the endpoint and its login in one private file. The installation ID
// survives changes of server and switching back to embedded storage.
type Server = { url: string; username: string; password: string };
type Config = { installationId: string; server: Server | null };
const configFile = "shared-database.json";

function endpoint(value: string) {
  const url = URL.parse(value);
  if (!url || !["ws:", "wss:"].includes(url.protocol) || url.username || url.password || url.href.includes("#")) {
    throw new Error("Use a ws:// or wss:// server URL without login details or a fragment");
  }
  return url;
}

async function readConfig(directory: string): Promise<Config | undefined> {
  const raw = await readFile(join(directory, configFile), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (raw === undefined) return;
  try {
    const config: Config = JSON.parse(raw);
    const { installationId, server } = config;
    if (typeof installationId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(installationId)) throw new Error();
    if (server !== null) {
      const { url, username, password } = server;
      if (typeof url !== "string" || typeof username !== "string" || !username.trim() || typeof password !== "string" || !password) throw new Error();
      endpoint(url);
    }
    return config;
  } catch { throw new Error(`Invalid Smart Mem configuration in ${configFile}`); }
}

async function saveServer(directory: string, server: Server | null) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, configFile);
  await withFileLock(`${path}.lock`, async () => {
    const installationId = (await readConfig(directory))?.installationId ?? randomUUID();
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify({ installationId, server }) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temp, path);
    } finally { await rm(temp, { force: true }); }
  });
}

export async function configureDatabase(ctx: ExtensionContext, directory: string) {
  const current = (await readConfig(directory))?.server;
  const change = "Change server or login";
  const local = "Use the local database";
  const action = current ? await ctx.ui.select(`Shared database: ${endpoint(current.url).host}`, [change, local]) : change;
  if (action === local) {
    await saveServer(directory, null);
  } else if (action === change) {
    const input = await ctx.ui.input("Server URL (wss:// or ws:// on an encrypted network). Indexed messages go to this server.");
    if (!input?.trim()) return;
    const url = endpoint(input).href;
    const username = (await ctx.ui.input("Namespace username"))?.trim();
    if (!username) return;
    const password = await ctx.ui.input("Password (visible while typing; saved in a private file)");
    if (!password) return;
    await saveServer(directory, { url, username, password });
  } else return;
  ctx.ui.notify("Run /reload to switch databases. Existing data stays where it is.", "info");
}

export async function openDatabase(directory: string, signal: AbortSignal, onRetry?: () => void): Promise<DatabaseTarget> {
  const config = await readConfig(directory);
  signal.throwIfAborted();
  if (!config?.server) return join(directory, "db");
  const { url, username, password } = config.server;
  const db = new Surreal();
  const unsubscribe = db.subscribe("reconnecting", () => {
    unsubscribe();
    if (!signal.aborted) onRetry?.();
  });
  const close = () => void db.close().catch(() => {});
  signal.addEventListener("abort", close, { once: true });
  try {
    await db.connect(url, { authentication: () => ({ namespace: databaseNamespace, username, password }) });
    await db.use({ namespace: databaseNamespace, database: databaseName });
    return { db, installationId: config.installationId };
  } catch {
    await db.close();
    throw new Error("Cannot open the shared database. Check the server and login in /psm-settings.");
  } finally {
    unsubscribe();
    signal.removeEventListener("abort", close);
  }
}
