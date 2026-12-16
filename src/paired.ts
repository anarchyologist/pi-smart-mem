import { lstat, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { withFileLock } from "./file-lock.ts";
import { SyncError, type Embedding, type MemoryStore, type SyncScope } from "./memory-store.ts";
import { hash, initialKey, revisionId, syncFolder, type Folder } from "./sync-files.ts";
import { apply, preview, type Change } from "./sync.ts";
import { inbox, type InboxDecision } from "./sync-command.ts";
import { acceptedNames, exchange } from "./transport.ts";
import { blockedText, needsReview, originalId, originals } from "./originals.ts";
import type { Peer } from "./pairing.ts";

type Run = { store: MemoryStore; target: SyncScope; embed: (text: string) => Promise<Embedding>; afterTurn?: boolean };
const missing = (e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; return undefined; };

function enrolled(peer: Peer, run: Run, channel: string) {
  if (run.target.scope === "global") return channel === "global" && peer.channels.includes(channel);
  return !!run.store.project && peer.projects.get(run.store.project) === channel;
}

const fingerprint = (channel: string, change: Change) => hash(JSON.stringify([channel, change]));
const filename = (channel: string, digest: string) => `psm-${channel}-${digest}.json`;

// Automatic receipt is limited to an original, non-policy project note.
// A later edit must not become a fresh addition on a machine that missed v1.
export function category(channel: string, change: Change, trusted: Set<string>) {
  const choice = change.choices[0];
  // A shared conflict with no safe resolution can still be inspected or declined.
  if (!choice) return change.action === "Conflict" ? "critical" : "blocked";
  const note = choice.note;
  if (change.choices.every(c => c.note && blockedText(c.note.text))) return "blocked";
  if (channel === "global" || !note || needsReview(note)) return "critical";
  if (change.action === "Share") return "routine";
  if (change.action === "Link" || (change.action === "Import" && !change.localId)) {
    const key = initialKey(channel, note.text);
    const id = revisionId({ version: 1, channel, key, parents: [], note });
    if (change.key === key && change.heads.length === 1 && change.heads[0] === id && trusted.has(filename(channel, id))) return "receive";
  }
  return "critical";
}

async function inspect(peer: Peer, run: Run, folder: Folder, trusted: Set<string>) {
  const { channel, changes, blocked, revisionIds } = await preview(run.store, run.target, folder);
  if (!enrolled(peer, run, channel)) throw new SyncError("This project is not paired. Use /psm-sync global for global memories.");
  const declined = new Set(await readdir(join(peer.root, "declined")));
  const candidates = new Set([...revisionIds].map(id => filename(channel, id)));
  const pending = (await readdir(join(peer.root, "approved"), { withFileTypes: true }))
    .filter(entry => entry.isFile() && candidates.has(entry.name) && !trusted.has(entry.name));
  const result = { channel, routine: [] as Change[], critical: [] as Change[],
    private: [] as Change[], receive: [] as Change[], blocked, declined: 0, pending: pending.length };
  const initial = peer.autoShare && run.target.scope === "project" && run.store.project
    ? await originals(peer.root, run.store.project, channel) : undefined;
  for (const change of changes) {
    if (declined.has(fingerprint(channel, change))) { result.declined++; continue; }
    let kind: ReturnType<typeof category> = category(channel, change, trusted);
    if ((kind === "receive" && !peer.autoShare) || (kind === "routine" && (!change.original || !change.localId || !change.local || !initial?.has(originalId(change.localId, change.local))))) {
      kind = "critical";
    }
    if (kind === "blocked") result.blocked++;
    // A proposal to start sharing a local memory is optional, not outstanding work.
    else if (kind === "critical" && change.action === "Share") result.private.push(change);
    else result[kind].push(change);
  }
  return result;
}

const lock = (peer: Peer) => join(peer.root, "exchange.lock");
async function lastFailure(peer: Peer) {
  return (await lstat(join(peer.root, "offline")).catch(missing))?.mtimeMs ?? 0;
}
function backingOff(failedAt: number) {
  const age = Date.now() - failedAt;
  return age >= 0 && age < 120_000;
}
async function transfer(peer: Peer) {
  await peer.recheck();
  const retry = join(peer.root, "offline");
  const trusted = await exchange(peer.root, peer.remote, peer.channels).catch(async error => {
    await writeFile(retry, "", { mode: 0o600 });
    throw error;
  });
  await unlink(retry).catch(missing);
  return trusted;
}
const scopeName = (target: SyncScope) => target.scope === "global" ? "Global" : "Project";
type List = Awaited<ReturnType<typeof inspect>>;
function summary(run: Run, list: List) {
  return `${scopeName(run.target)}: ${list.routine.length} routine · ${list.critical.length} need individual review · ${list.private.length} private (optional) · ${list.blocked} blocked/matched · ${list.declined} declined · ${list.receive.length} to receive · ${list.pending} awaiting upload`;
}

// Called with the exchange lock held. apply re-plans under the DB lock
// before authorizing that exact revision. No approval for a stale draft.
async function publish(peer: Peer, run: Run, folder: Folder, channel: string, change: Change, index: number) {
  const choice = change.choices[index];
  if (!choice || (choice.note && blockedText(choice.note.text))) throw new SyncError("Blocked memory.");
  await apply(run.store, run.target, folder, channel, change, index, run.embed, async id => {
    await peer.recheck();
    await writeFile(join(peer.root, "approved", filename(channel, id)), "", { mode: 0o600, flush: true });
  });
}

// Never hold a lock across the prompt. Revalidate each exact decision on return.
export async function decide(peer: Peer, run: Run, channel: string, decision: InboxDecision) {
  return withFileLock(lock(peer), async () => {
    await peer.recheck();
    if (!enrolled(peer, run, channel)) throw new SyncError("Not paired.");
    const { change } = decision;
    const dismissed = join(peer.root, "declined", fingerprint(channel, change));
    if (decision.kind === "decline") {
      await writeFile(dismissed, "", { mode: 0o600 });
      return { applied: 0, declined: 1, queued: false };
    }
    if (decision.kind !== "approve" || await lstat(dismissed).catch(missing)) {
      throw new SyncError("Decision changed; review again.");
    }
    const folder = await syncFolder(join(peer.root, "files"));
    await publish(peer, run, folder, channel, change, decision.index);
    const queued = backingOff(await lastFailure(peer)) || await transfer(peer).then(() => false, () => true);
    return { applied: 1, declined: 0, queued };
  });
}

// The source is revalidated for each commit. An interruption can leave an
// approved prefix queued; the next fetch retries only those exact revisions.
async function publishOriginals(peer: Peer, run: Run, folder: Folder, list: List, signal: AbortSignal) {
  for (const change of list.routine.slice(0, 20)) {
    signal.throwIfAborted();
    await publish(peer, run, folder, list.channel, change, 0);
  }
  signal.throwIfAborted();
}

// Transport is throttled per machine; pending review reminders belong to each
// session so a background RPC child cannot acknowledge them for its parent.
export async function cycle(peer: Peer, runs: Run[], signal: AbortSignal, automatic: boolean, seen = new Map<string, string>()) {
  // Snapshot before waiting for the lock. A later turn's writes need their own check.
  const writes = new Map(runs.map(run => [run, run.afterTurn ? run.store.pendingWrite(run.target.scope) : undefined]));
  return withFileLock(lock(peer), async () => {
    await peer.recheck();
    const folder = await syncFolder(join(peer.root, "files"));
    const reports: string[] = [];
    const eligible: {run: Run; due: boolean; marker: string}[] = [];
    for (const run of runs) {
      const global = run.target.scope === "global";
      if (global ? !peer.channels.includes("global") : !run.store.project || !peer.projects.has(run.store.project)) {
        if (!automatic) throw new SyncError("This scope is not paired.");
        continue;
      }
      const marker = join(peer.root, `checked-${global ? "global" : hash(run.store.project ?? "")}`);
      const checkedAt = (await lstat(marker).catch(missing))?.mtimeMs ?? 0;
      const age = Date.now() - checkedAt;
      // Only a completed turn can shorten the normal activity interval. The
      // machine-wide offline backoff and all publication gates still apply.
      const due = !automatic || !!writes.get(run) || age < 0 || age >= 120_000;
      if (!due && seen.get(marker) === String(checkedAt)) continue;
      if (!global) {
        try {
          const channel = await run.store.withSync(run.target, async snapshot => snapshot.channel);
          if (!enrolled(peer, run, channel)) {
            if (!automatic) throw new SyncError("Not paired.");
            continue;
          }
        } catch (e) {
          if (!(e instanceof SyncError)) throw e;
          if (!automatic) throw new SyncError("No unique paired project here. Use /psm-sync global instead.");
          continue; // Local-only, unregistered or ambiguous project.
        }
      }
      eligible.push({run, due, marker});
    }
    if (!eligible.length) return reports;
    signal.throwIfAborted();
    const failedAt = await lastFailure(peer);
    if (automatic && backingOff(failedAt)) return reports;
    let trusted: Set<string>;
    if (eligible.some(item => item.due)) {
      try { trusted = await transfer(peer); }
      catch (error) {
        if (automatic && failedAt) return reports;
        throw error;
      }
      // A receipt/embedding failure must not trigger another immediate exchange.
      if (automatic) {
        for (const { run, due, marker } of eligible) {
          if (!due) continue;
          await writeFile(marker, "", { mode: 0o600 });
          writes.get(run)?.();
        }
      }
    } else trusted = await acceptedNames(peer.root);
    for (const {run, due, marker} of eligible) {
      signal.throwIfAborted();
      let list = await inspect(peer, run, folder, trusted);
      if (due && peer.autoShare && run.target.scope === "project" && list.routine.length) {
        await publishOriginals(peer, run, folder, list, signal);
        trusted = await transfer(peer);
        list = await inspect(peer, run, folder, trusted);
      }
      const batch = due ? list.receive.slice(0, 20) : [];
      for (const change of batch) {
        signal.throwIfAborted();
        await peer.recheck();
        await apply(run.store, run.target, folder, list.channel, change, 0, run.embed);
      }
      list.receive.splice(0, batch.length);
      if (batch.length && !(automatic && peer.autoShare)) reports.push(`${scopeName(run.target)}: ${batch.length} received · ${list.receive.length} queued`);
      if (!automatic) { reports.push(summary(run, list)); continue; }
      const attention = list.critical;
      const state = hash(JSON.stringify(attention));
      const count = attention.length;
      if (count && seen.get(list.channel) !== state) {
        reports.push(`${scopeName(run.target)}: ${count} shared ${count === 1 ? "change needs" : "changes need"} individual review`);
      }
      seen.set(list.channel, state);
      seen.set(marker, String((await lstat(marker)).mtimeMs));
    }
    return reports;
  }, signal);
}

// Keep focus while a confirmed decision is saved. Esc must not interrupt a
// commit or Git exchange, but it can stop the next prompt from opening.
async function applying(ctx: ExtensionContext, work: () => Promise<void>) {
  let exit = false;
  let pending: Promise<void>;
  await ctx.ui.custom<void>((tui, _theme, keys, done) => {
    pending = work();
    void pending.then(() => done(), () => done());
    return {
      render: width => [(exit ? "Finishing and exiting..." : "Applying... Esc exit after save").slice(0, width)],
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel")) { exit = true; tui.requestRender(); }
      },
      invalidate() {},
    };
  });
  await pending!;
  return exit;
}

export async function pairedCommand(peer: Peer, args: string, ctx: ExtensionContext, store: MemoryStore, embed: Run["embed"]) {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const global = parts.at(-1) === "global";
  if (global) parts.pop();
  const mode = parts[0] ?? "review";
  if (parts.length > 1 || !["status", "review", "now", "private"].includes(mode)) throw new SyncError("Use /psm-sync [status|now|review|private] [global].");
  const run: Run = { store, embed, target: global ? { scope: "global" } : { scope: "project", cwd: ctx.cwd } };
  if (mode === "now") {
    const reports = await cycle(peer, [run], new AbortController().signal, false);
    return ctx.ui.notify(reports.join("\n") || "No paired project here. Use /psm-sync now global.", "info");
  }
  const snapshot = () => withFileLock(lock(peer), async () => {
    await peer.recheck();
    const trusted = await acceptedNames(peer.root);
    const list = await inspect(peer, run, await syncFolder(join(peer.root, "files")), trusted);
    return { list, trusted };
  });
  const { list, trusted } = await snapshot();
  if (mode === "status") return ctx.ui.notify(summary(run, list), "info");
  const browse = mode === "private";
  const suffix = global ? " global" : "";
  if (ctx.mode !== "tui") return ctx.ui.notify(`Review in terminal Pi with /psm-sync${browse ? " private" : ""}${suffix}.`, "info");
  const hint = !browse && list.private.length ? `\nOptional: /psm-sync private${suffix}` : "";
  const pending = (current: List) => browse ? current.private : current.critical;
  let changes = pending(list);
  if (!changes.length) return ctx.ui.notify(summary(run, list) + hint, "info");

  // One finite pass. A transfer can bring in newer revisions; defer changed
  // proposals instead of substituting them for the version just displayed.
  let applied = 0, declined = 0, skipped = 0, changed = 0, queued = false;
  let accepted = trusted;
  const shared = (id: string) => accepted.has(filename(list.channel, id));
  const progress = () => `${applied} applied · ${declined} declined · ${skipped} skipped · ${changes.length} not reviewed`
    + (changed ? ` · ${changed} changed; review again` : "")
    + (queued ? ` · Exchange pending; retry with /psm-sync now${suffix}` : "");
  while (changes.length) {
    const decision = await inbox(ctx, scopeName(run.target), changes, shared, browse);
    if (!decision) break;
    const remaining = changes.filter(change => change !== decision.change);
    if (decision.kind === "skip") { skipped++; changes = remaining; continue; }
    try {
      const exit = await applying(ctx, async () => {
        const result = await decide(peer, run, list.channel, decision);
        changes = remaining;
        applied += result.applied;
        declined += result.declined;
        if (!result.applied) return;
        queued = result.queued;
        if (!changes.length) return;
        const fresh = await snapshot();
        accepted = fresh.trusted;
        const ids = new Set(pending(fresh.list).map(c => fingerprint(fresh.list.channel, c)));
        changes = changes.filter(c => ids.has(fingerprint(list.channel, c)));
        changed += remaining.length - changes.length;
      });
      if (exit) break;
    } catch (error) {
      ctx.ui.notify(`Completed so far: ${progress()}`, "warning");
      throw error;
    }
  }
  ctx.ui.notify(progress() + hint, queued || changed ? "warning" : "info");
}
