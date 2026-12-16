import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SyncError } from "./memory-store.ts";
import { hash } from "./sync-files.ts";
import { validRemote } from "./transport.ts";

export type Peer = {
  root: string;
  remote: string;
  channels: string[];
  projects: Map<string, string>;
  autoShare: boolean;
  recheck: () => Promise<void>;
};

const invalid = () => new SyncError("Pairing paused. Check pairing.json, its permissions and the original private Git destination.");
const missing = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; };
const fields = ["version", "private", "remote", "projects", "global", "autoShare"];

function parse(raw: string) {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object" || Object.keys(value).some(key => !fields.includes(key))
    || !("version" in value) || value.version !== 1 || !("private" in value) || value.private !== true
    || !("remote" in value) || typeof value.remote !== "string" || !validRemote(value.remote)
    || ("autoShare" in value && typeof value.autoShare !== "boolean")
    || ("global" in value && typeof value.global !== "boolean")
    || !("projects" in value) || !value.projects || typeof value.projects !== "object" || Array.isArray(value.projects)) throw invalid();
  const projects = new Map<string, string>();
  for (const [id, channel] of Object.entries(value.projects)) {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
      || typeof channel !== "string" || !/^[a-f0-9]{64}$/.test(channel)) throw invalid();
    projects.set(id, channel);
  }
  const channels = [...projects.values()];
  if ("global" in value && value.global) channels.push("global");
  if (!channels.length || new Set(channels).size !== channels.length) throw invalid();
  return { remote: value.remote, projects, channels, autoShare: "autoShare" in value && value.autoShare === true };
}

async function privateDirectory(path: string) {
  try {
    await mkdir(path, { mode: 0o700 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const dir = await lstat(path);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077) throw invalid();
  return false;
}

// Only the user's Pi profile can opt in. Never look for settings in a checkout.
async function configuration(directory: string) {
  const file = join(directory, "pairing.json");
  const info = await lstat(file).catch(missing);
  if (!info) return;
  if (!["darwin", "linux"].includes(process.platform) || !info.isFile() || info.nlink !== 1 || info.size > 65536
    || info.uid !== process.getuid?.() || info.mode & 0o077 || await realpath(file) !== file) throw invalid();
  for (let path = directory; path !== dirname(path); path = dirname(path)) {
    const dir = await lstat(path);
    if (dir.mode & 0o022 && !(dir.mode & 0o1000)) {
      throw new SyncError("Pairing paused. Check parent directory permissions: the profile and its ancestors must not be group- or world-writable.");
    }
    if (await lstat(join(path, ".git")).catch(missing)) throw invalid();
    if (dir.uid !== info.uid && (dir.uid !== 0 || path === directory)) throw invalid();
  }
  return readFile(file, "utf8");
}

export async function pairing(directory: string): Promise<Peer | undefined> {
  try {
    const raw = await configuration(directory);
    if (raw === undefined) return;
    const options = parse(raw);
    const root = join(directory, "pair");
    const fresh = await privateDirectory(root);
    // Never redirect pending approvals or reuse bindings with another repository.
    const pin = join(root, "destination");
    const expected = hash(options.remote);
    if (fresh) await writeFile(pin, expected, { flag: "wx", mode: 0o600, flush: true });
    const pinned = async () => (await lstat(pin)).isFile() && await readFile(pin, "utf8") === expected;
    if (!await pinned()) throw invalid();
    for (const name of ["files", "approved", "declined"]) await privateDirectory(join(root, name));
    return { ...options, root, recheck: async () => {
      if (await configuration(directory) !== raw || !await pinned()) throw invalid();
    } };
  } catch (error) { throw error instanceof SyncError ? error : invalid(); }
}
