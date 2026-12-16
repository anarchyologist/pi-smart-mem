import { spawn } from "node:child_process";
import { link, lstat, mkdir, opendir, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { SyncError } from "./memory-store.ts";
import { history, syncFolder, type Folder, type History } from "./sync-files.ts";

const branch = "refs/heads/psm-sync";
const accepted = "refs/psm/accepted";
const stageName = "transport-stage";
const oid = /^[0-9a-f]{40}$/;
const revisionName = /^psm-(global|[0-9a-f]{64})-([0-9a-f]{64})\.json$/;
const controls = /[\p{C}\u2028\u2029]/u;
// Pairing relies on POSIX process groups, permissions and hard links.
const supported = process.platform === "linux" || process.platform === "darwin";
// No port, alias or scp form: OpenSSH settings stay fixed and the endpoint stays canonical.
const sshRemote = /^ssh:\/\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*(?:\/(?!\.\.?(?:\/|$))[a-zA-Z0-9_.-]+)+$/;
// git init writes these lines; macOS adds case and Unicode probes on its default file systems.
const initConfig = /^\[core\]\n\trepositoryformatversion = 0\n\tfilemode = (?:true|false)\n\tbare = true\n(?:\tignorecase = true\n)?(?:\tprecomposeunicode = (?:true|false)\n)?$/;
// The history validator also enforces limits per channel; bound the entire Git tree.
const maxBytes = 64 * 1024;
const maxEntries = 10_000;
const maxTreeBytes = 32 * 1024 * 1024;
const timeoutMs = 20_000;
const invalid = () => new SyncError("Invalid or rewritten shared memory history. Restore the original shared history before retrying.");
const failed = () => new SyncError("Private memory Git exchange failed. Check connectivity and retry.");

function runner(root: string, repo: string) {
  const deadline = performance.now() + timeoutMs;
  const env = {
    PATH: "/usr/bin:/bin",
    LC_ALL: "C",
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_ALLOW_PROTOCOL: "file:ssh",
    GIT_SSH_VARIANT: "ssh",
    // Git parses this fixed command; never interpolate the endpoint or local paths.
    GIT_SSH_COMMAND: "ssh -F /dev/null -oBatchMode=yes -oStrictHostKeyChecking=yes -oUpdateHostKeys=no -oConnectTimeout=5 -oServerAliveInterval=3 -oServerAliveCountMax=1",
  };
  return (args: string[], input?: string, limit = 2 * 1024 * 1024): Promise<Buffer> => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return Promise.reject(failed());
    return new Promise((resolve, reject) => {
      const child = spawn("git", [
        `--git-dir=${repo}`, "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0",
        "-c", "maintenance.auto=false", "-c", "fetch.fsckObjects=true", ...args,
      ], { cwd: root, env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
      const chunks: Buffer[] = [];
      let size = 0;
      let stopped = false;
      const stop = () => {
        stopped = true;
        // Kill Git and any upload-pack, index-pack or SSH child before releasing the caller's lock.
        if (child.pid) {
          try { process.kill(-child.pid, "SIGKILL"); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL"); }
        }
      };
      const timer = setTimeout(stop, remaining);
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) stop();
        else chunks.push(chunk);
      });
      child.on("error", stop);
      child.stdin.on("error", stop);
      child.stdin.end(input);
      child.on("close", (code) => {
        clearTimeout(timer);
        if (stopped || code !== 0) reject(failed());
        else resolve(Buffer.concat(chunks, size));
      });
    });
  };
}

type Git = ReturnType<typeof runner>;
type Entry = { object: string; size: number };

async function checkChain(git: Git, tip: string, previous: string) {
  if (tip === previous) return;
  const raw = await git(["rev-list", `--max-count=${maxEntries + 1}`, "--reverse", "--parents", tip, ...(previous ? [`^${previous}`] : [])]);
  const commits = raw.toString().trimEnd().split("\n");
  if (commits.length > maxEntries) throw invalid();
  let parent = previous;
  const ids = commits.map((line) => {
    const [id] = line.split(" ");
    if (!oid.test(id) || line !== (parent ? `${id} ${parent}` : id)) throw invalid();
    parent = id;
    return id;
  });
  if (parent !== tip) throw invalid();
  // Check all unseen commits, not just endpoint trees: a deletion followed by a re-add is invalid.
  const changed = await git(["diff-tree", "--stdin", "--root", "--no-commit-id", "--no-renames", "--name-only", "--diff-filter=DMTUXB", "-z"], `${ids.join("\n")}\n`);
  if (changed.length) throw invalid();
}

async function stageTip(git: Git, tip: string, staging: string, channels: ReadonlySet<string>) {
  const entries = new Map<string, Entry>();
  let total = 0;
  if (!tip) return { entries, total };
  const listing = await git(["ls-tree", "--full-tree", "-l", "-z", tip]);
  const rows = listing.toString().split("\0");
  if (rows.pop() !== "" || rows.length > maxEntries) throw invalid();
  for (const row of rows) {
    const match = /^100644 blob ([0-9a-f]{40}) +([1-9][0-9]{0,4})\t([^\n]+)$/.exec(row);
    if (!match || match[0] !== row) throw invalid();
    const [, object, count, name] = match;
    const revision = revisionName.exec(name);
    const size = Number(count);
    total += size;
    if (!revision || entries.has(name) || size > maxBytes || total > maxTreeBytes) throw invalid();
    if (!channels.has(revision[1])) throw new SyncError("Pairing paused. The repository contains an unenrolled channel. Check the channel list in pairing.json on both devices.");
    entries.set(name, { object, size });
  }
  if (!entries.size) return { entries, total };
  const data = await git(["cat-file", "--batch"], [...entries.values()].map(({ object }) => `${object}\n`).join(""), total + 64 * entries.size);
  let offset = 0;
  for (const [name, { object, size }] of entries) {
    const header = Buffer.from(`${object} blob ${size}\n`);
    if (!header.equals(data.subarray(offset, offset + header.length))) throw invalid();
    offset += header.length;
    if (data[offset + size] !== 10) throw invalid();
    await writeFile(join(staging, name), data.subarray(offset, offset + size), { mode: 0o600, flag: "wx", flush: true });
    offset += size + 1;
  }
  if (offset !== data.length) throw invalid();
  return { entries, total };
}

function statIfPresent(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

async function loadHistories(folder: Folder, channels: ReadonlySet<string>) {
  const result = new Map<string, History>();
  for (const channel of channels) result.set(channel, await history(folder, channel));
  return result;
}

async function openRepository(root: string): Promise<Git> {
  const repo = join(root, "git");
  const git = runner(root, repo);
  const repoStat = await statIfPresent(repo);
  if (repoStat && !repoStat.isDirectory()) throw failed();
  if (!repoStat) {
    await mkdir(repo, { mode: 0o700 });
    await git(["init", "--bare", "--template=", "--object-format=sha1"]);
  }
  await checkBareConfig(repo);
  return git;
}

// Only a freshly initialized bare config, without aliases, includes or URL rewrites.
async function checkBareConfig(repo: string) {
  const config = join(repo, "config");
  const configStat = await lstat(config);
  if (!configStat.isFile() || configStat.nlink !== 1 || configStat.size > 256) throw failed();
  if (!initConfig.test(await readFile(config, "utf8"))) throw failed();
}

async function acceptedTip(git: Git) {
  const saved = await git(["for-each-ref", "--format=%(objectname)", accepted]);
  const previous = saved.toString().trimEnd();
  if (previous && !oid.test(previous)) throw invalid();
  return previous;
}

// Read the last validated snapshot without contacting the other host.
export async function acceptedNames(root: string) {
  if (!supported) throw failed();
  if (!await statIfPresent(join(root, "git"))) return new Set<string>();
  const git = await openRepository(root);
  const tip = await acceptedTip(git);
  if (!tip) return new Set<string>();
  const names = await git(["ls-tree", "--name-only", "-z", tip]);
  return new Set(names.toString().split("\0").filter(Boolean));
}

async function fetchTip(git: Git, remote: string) {
  const previous = await acceptedTip(git);
  const refs = await git(["ls-remote", "--refs", "--", remote, branch]);
  const listed = refs.toString();
  const tip = listed.slice(0, 40);
  if (listed) {
    if (!oid.test(tip) || listed !== `${tip}\t${branch}\n`) throw invalid();
    if (tip !== previous) await git(["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", remote, tip]);
    await checkChain(git, tip, previous);
  } else if (previous) throw invalid();
  return { tip, previous };
}

// A killed receiver must leave a valid prefix, never an orphaned child
// that would make the next run reject its own local history.
function publicationOrder({ revisions }: History) {
  const ready: string[] = [];
  const remaining = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const [id, revision] of revisions) {
    if (!revision.parents.length) ready.push(id);
    remaining.set(id, revision.parents.length);
    for (const parent of revision.parents) {
      const list = children.get(parent) ?? [];
      list.push(id);
      children.set(parent, list);
    }
  }
  for (const parent of ready) {
    for (const id of children.get(parent) ?? []) {
      const n = (remaining.get(id) ?? 0) - 1;
      remaining.set(id, n);
      if (!n) ready.push(id);
    }
  }
  if (ready.length !== revisions.size) throw invalid();
  return ready;
}

function findIncoming(remote: Map<string, History>, local: Map<string, History>, entries: ReadonlyMap<string, Entry>) {
  const incoming: string[] = [];
  for (const [channel, received] of remote) {
    const present = local.get(channel);
    if (!present) throw invalid();
    let { bytes } = present;
    let count = present.revisions.size;
    for (const id of publicationOrder(received)) {
      if (present.revisions.has(id)) continue;
      const name = `psm-${channel}-${id}.json`;
      const entry = entries.get(name);
      if (!entry) throw invalid();
      incoming.push(name);
      count++;
      bytes += entry.size;
    }
    if (count > maxEntries || bytes > maxTreeBytes) throw invalid();
  }
  return incoming;
}

type Snapshot = Awaited<ReturnType<typeof stageTip>>;
async function stageApproved(approved: string, staging: string, local: Map<string, History>, { total, entries }: Snapshot) {
  const pending: { name: string; size: number }[] = [];
  const markerDir = await statIfPresent(approved);
  if (!markerDir) return pending;
  if (!markerDir.isDirectory()) throw invalid();
  for await (const marker of await opendir(approved)) {
    const match = revisionName.exec(marker.name);
    if (!marker.isFile() || !match || match[0] !== marker.name || entries.has(marker.name)) continue;
    const revision = local.get(match[1])?.revisions.get(match[2]);
    if (!revision) continue;
    const raw = `${JSON.stringify(revision)}\n`;
    const size = Buffer.byteLength(raw);
    total += size;
    if (size > maxBytes || total > maxTreeBytes || entries.size + pending.length >= maxEntries) throw invalid();
    await writeFile(join(staging, marker.name), raw, { mode: 0o600, flag: "wx" });
    pending.push({ name: marker.name, size });
  }
  return pending;
}

async function pushTip(git: Git, remote: string, tip: string, entries: Map<string, Entry>, pending: { name: string; size: number }[]) {
  const paths = pending.map(({ name }) => `${stageName}/${name}\n`).join("");
  const hashed = await git(["hash-object", "-w", "--no-filters", "--stdin-paths"], paths);
  const ids = hashed.toString().trimEnd().split("\n");
  if (ids.length !== pending.length || !ids.every((id) => oid.test(id))) throw failed();
  pending.forEach(({ name, size }, i) => { entries.set(name, { object: ids[i], size }); });
  const rows = [...entries].map(([name, { object }]) => `100644 blob ${object}\t${name}\0`).join("");
  const treeData = await git(["mktree", "-z"], rows);
  const tree = treeData.toString().trimEnd();
  if (!oid.test(tree)) throw failed();
  const commitData = await git(["-c", "user.name=PSM Share", "-c", "user.email=psm-share@local.invalid", "commit-tree", tree, ...(tip ? ["-p", tip] : []), "-m", "Share reviewed memory revisions"]);
  const commit = commitData.toString().trimEnd();
  if (!oid.test(commit)) throw failed();
  // The new commit always descends from the fetched tip. The exact lease also refuses a
  // branch deleted or replaced since the fetch; an empty lease requires it to stay absent.
  await git(["push", "--no-verify", "--recurse-submodules=no", `--force-with-lease=${branch}:${tip}`, "--receive-pack=git -c core.hooksPath=/dev/null receive-pack", "--", remote, `${commit}:${branch}`]);
  await git(["update-ref", accepted, commit, tip || "0".repeat(40)]);
}

async function exchangeLocked(directory: string, remote: string, channels: string[]): Promise<Set<string>> {
  const scopes = new Set(channels);
  if (channels.some((channel) => controls.test(channel) || !/^(?:global|[0-9a-f]{64})$/.test(channel))) throw invalid();
  if (!supported || !validRemote(remote)) throw failed();
  if (!sshRemote.test(remote)) await checkLocalRemote(remote);
  const { path: root } = await syncFolder(directory);
  const { mode } = await lstat(root);
  if (mode & 0o077) throw failed();
  const files = await syncFolder(join(root, "files"));
  const git = await openRepository(root);
  const { tip, previous } = await fetchTip(git, remote);

  // Clear a stage left by interruption, including any links into files/.
  const staging = join(root, stageName);
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { mode: 0o700 });
  try {
    const staged = await syncFolder(staging);
    const snapshot = await stageTip(git, tip, staging, scopes);
    const remoteHistories = await loadHistories(staged, scopes);
    const localHistories = await loadHistories(files, scopes);
    const incoming = findIncoming(remoteHistories, localHistories, snapshot.entries);
    // Pin an accepted remote tip even if a concurrent publisher wins the next push.
    if (tip && tip !== previous) await git(["update-ref", accepted, tip, previous || "0".repeat(40)]);
    const pending = await stageApproved(join(root, "approved"), staging, localHistories, snapshot);
    if (pending.length) {
      // Recheck the outgoing union independently of local unapproved revisions.
      await loadHistories(staged, scopes);
      await pushTip(git, remote, tip, snapshot.entries, pending);
    }
    // Publish only missing files, with no overwrite even if another writer broke the lock contract.
    for (const name of incoming) {
      const source = join(staging, name);
      await link(source, join(files.path, name));
      await unlink(source);
    }
    return new Set(snapshot.entries.keys());
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function localRemote(remote: string) {
  return isAbsolute(remote) && remote === resolve(remote) && remote !== "/" && !remote.includes(":");
}

// Accept only an SSH URL or a canonical absolute path; no other Git transports.
export function validRemote(remote: string): boolean {
  return !controls.test(remote) && (sshRemote.test(remote) || localRemote(remote));
}

// A local endpoint must be the real path of a bare repository, not a link or work tree.
async function checkLocalRemote(remote: string) {
  if (await realpath(remote) !== remote) throw failed();
  await checkBareConfig(remote);
  const [dir, head, objects, refs] = await Promise.all([remote, join(remote, "HEAD"), join(remote, "objects"), join(remote, "refs")].map((path) => lstat(path)));
  if (!dir.isDirectory() || !head.isFile() || !objects.isDirectory() || !refs.isDirectory()) throw failed();
}

// The caller exclusively locks the private state directory and pins the endpoint.
// Linux and macOS only; other platforms fail before running Git.
export async function exchange(root: string, remote: string, channels: string[]): Promise<Set<string>> {
  try { return await exchangeLocked(root, remote, channels); }
  catch (error) { throw error instanceof SyncError ? error : failed(); }
}
