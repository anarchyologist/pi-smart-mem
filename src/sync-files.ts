import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, opendir, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { memoryKinds, SyncError, type MemoryKind } from "./memory-store.ts";

export type Note = { kind: MemoryKind; text: string };
export type Revision = { version: 1; channel: string; key: string; parents: string[]; note: Note | null };
export type History = { revisions: Map<string, Revision>; heads: string[]; bytes: number };
export type Folder = { path: string; device: number; inode: number };
const digest = /^[a-f0-9]{64}$/;
const maxBytes = 64 * 1024;
const maxRevisions = 10000;
const maxHistory = 32 * 1024 * 1024;
export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const initialKey = (channel: string, text: string) => hash(JSON.stringify([channel, text]));
export const revisionId = (revision: Revision) => hash(JSON.stringify(revision));

// A backstop for common mistakes, not a way to certify arbitrary prose as safe.
export function shareable(text: string): boolean {
  return !!text.trim() && Buffer.byteLength(text) <= 8192 && !/[\p{Cf}\p{Cs}\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/u.test(text)
    && !/(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)[\\/]|(?:^|[\s"'`(=:])(?:[a-z]:[\\/]|\\\\|~?\/[\w.-]+\/)|file:\/\/|:\/\/[^\s/]*@/i.test(text)
    && !/(?:password|passwd|secret|token|api[_ -]?key|authorization)["']?\s*(?:[:=]|\bis\b)|\bbearer\s+|-----BEGIN .*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-|AKIA|xox[baprs]-)[\w-]{8,}/i.test(text);
}

const invalid = () => new SyncError("Invalid, incomplete or unsafe sync history. Restore the original revision files before retrying.");
function parseRevision(raw: string, channel: string, id: string): Revision {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw invalid(); }
  if (!value || typeof value !== "object" || !("key" in value) || typeof value.key !== "string" || !digest.test(value.key)
    || !("parents" in value) || !Array.isArray(value.parents) || value.parents.length > 32
    || !value.parents.every((p: unknown) => typeof p === "string" && digest.test(p))
    || !("note" in value)) throw invalid();
  let note: Note | null = null;
  if (value.note !== null) {
    const n = value.note;
    if (!n || typeof n !== "object" || !("text" in n) || typeof n.text !== "string" || !shareable(n.text) || !("kind" in n)) throw invalid();
    const kind = memoryKinds.find((k) => k === n.kind);
    if (!kind) throw invalid();
    note = { kind, text: n.text };
  }
  const revision: Revision = { version: 1, channel, key: value.key, parents: [...new Set<string>(value.parents)].sort(), note };
  // Require the canonical representation, including field order. Reject duplicate
  // keys, unknown fields, wrong scope, Git conflict markers and modified content.
  if (JSON.stringify(revision) !== raw || revisionId(revision) !== id
    || (!revision.parents.length && (!note || initialKey(channel, note.text) !== revision.key))) throw invalid();
  return revision;
}

export async function syncFolder(path: string): Promise<Folder> {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || /[\p{C}\u2028\u2029]/u.test(path)) throw new SyncError("Choose an absolute local folder path.");
  const dir = resolve(path);
  const stat = await lstat(dir).catch(() => { throw new SyncError("Folder not found or inaccessible. Check the absolute path."); });
  if (!stat.isDirectory() || await realpath(dir) !== dir) throw new SyncError("Use the real folder path, not a symlink.");
  return { path: dir, device: stat.dev, inode: stat.ino };
}

async function checkFolder(folder: Folder) {
  const current = await syncFolder(folder.path);
  if (folder.device !== current.device || folder.inode !== current.inode) throw invalid();
}

export async function history(folder: Folder, channel: string): Promise<History> {
  await checkFolder(folder);
  const prefix = `psm-${channel}-`;
  const revisions = new Map<string, Revision>();
  const parents = new Set<string>();
  let total = 0;
  for await (const entry of await opendir(folder.path)) {
    if (!entry.name.toLowerCase().startsWith(prefix)) continue;
    const id = entry.name.slice(prefix.length, -5);
    if (entry.name !== `${prefix}${id}.json` || !digest.test(id) || revisions.size >= maxRevisions) throw invalid();
    const path = join(folder.path, entry.name);
    const info = await lstat(path);
    total += info.size;
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes || total > maxHistory) throw invalid();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.dev !== info.dev || stat.ino !== info.ino || stat.size !== info.size) throw invalid();
      const bytes = Buffer.alloc(info.size + 1);
      if ((await file.read(bytes)).bytesRead !== info.size) throw invalid();
      const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, info.size));
      const revision = parseRevision(raw.replace(/\r?\n$/, ""), channel, id);
      revisions.set(id, revision);
      for (const parent of revision.parents) parents.add(parent);
    } finally { await file.close(); }
  }
  for (const revision of revisions.values()) {
    for (const parent of revision.parents) {
      const previous = revisions.get(parent);
      if (previous?.key !== revision.key || (!previous.note && revision.note)) throw invalid();
    }
  }
  const heads = [...revisions.keys()].filter((id) => !parents.has(id)).sort();
  return { revisions, heads, bytes: total };
}

// Serialize cooperating writers across databases. A crash leaves a visible
// recovery step, not a timeout that could steal a live writer's lock.
export async function withWriter<T>(folder: Folder, action: (stage: (revision: Revision, files: History) => Promise<() => Promise<void>>) => Promise<T>): Promise<T> {
  await checkFolder(folder);
  const lock = join(folder.path, ".psm-writing");
  try { await mkdir(lock, { mode: 0o700 }); }
  catch { throw new SyncError("Cannot lock folder. Check permissions or an interrupted .psm-writing directory."); }
  const temp = join(lock, randomUUID());
  try {
    return await action(async (revision, files) => {
      await checkFolder(folder);
      const id = revisionId(revision);
      const raw = JSON.stringify(revision);
      if (files.revisions.size >= maxRevisions || files.bytes + Buffer.byteLength(raw) + 2 > maxHistory) {
        throw new SyncError("Sync history limit reached. No revision published.");
      }
      parseRevision(raw, revision.channel, id);
      await writeFile(temp, raw + "\n", { mode: 0o600, flag: "wx", flush: true });
      // Only a failed link counts as a failed publication, not cleanup errors.
      return async () => {
        await checkFolder(folder);
        await link(temp, join(folder.path, `psm-${revision.channel}-${id}.json`));
      };
    });
  } finally {
    await unlink(temp).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    await rmdir(lock);
  }
}
