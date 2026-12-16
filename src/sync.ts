import { randomUUID } from "node:crypto";
import { SyncError, type Embedding, type MemoryStore, type SyncScope, type SyncSnapshot } from "./memory-store.ts";
import { history, initialKey, revisionId, shareable, withWriter, type Folder, type History, type Note, type Revision } from "./sync-files.ts";

type Choice = { label: string; note: Note | null; publish: boolean; mutate: boolean };
export type Change = {
  key: string; localId?: string; local: Note | null; heads: string[]; files: (Note | null)[];
  previous?: Note; original?: boolean;
  action: "Share" | "Export" | "Import" | "Link" | "Conflict"; choices: Choice[];
};
const same = (a: Note | null, b: Note | null) => a?.text === b?.text && a?.kind === b?.kind;

function decide(change: Omit<Change, "action" | "choices">, changedHere: boolean, conflict: boolean, duplicate: boolean, canExport: boolean): Change {
  const { local, localId, files, heads } = change;
  const file = files[0];
  const result = (action: Change["action"], ...choices: Choice[]): Change => ({ ...change, action: choices.length ? action : "Conflict", choices });
  if (heads.length > 32 || (local && !shareable(local.text))) return result("Conflict");
  if (conflict) {
    // Deletion is terminal. A concurrent edit can be preserved privately by
    // skipping the resolution, but must never bring back a removed identity.
    if (files.includes(null) || (localId && !local)) {
      const publish = heads.length > 1 || file !== null;
      let label = local ? "Delete local memory and publish deletion" : "Publish deletion";
      if (!publish) label = "Delete local memory";
      return result("Conflict", { label, note: null, publish, mutate: !!local });
    }
    const choices: Choice[] = [];
    if (local && canExport) choices.push({ label: "Publish local version", note: local, publish: true, mutate: false });
    if (!duplicate) {
      for (const [i, value] of files.entries()) choices.push({
        label: `Use version ${i + 1}${heads.length > 1 ? " and publish" : " locally"}`,
        note: value, publish: heads.length > 1, mutate: !same(local, value),
      });
    }
    return result("Conflict", ...choices);
  }
  if (same(file, local)) return duplicate ? result("Conflict")
    : result("Link", { label: "Record match locally", note: local, publish: false, mutate: false });
  if (changedHere) return canExport
    ? result("Export", { label: local ? "Publish local edit" : "Publish deletion", note: local, publish: true, mutate: false })
    : result("Conflict");
  const receive = local ? "Replace local memory" : "Add local memory";
  return duplicate ? result("Conflict")
    : result("Import", { label: file ? receive : "Delete local memory", note: file, publish: false, mutate: true });
}

function plan({ channel, notes, bindings, originals }: SyncSnapshot, { revisions, heads }: History) {
  const groups = new Map<string, string[]>();
  const local = new Map(notes.map((note) => [note.id, note]));
  const tracked = new Map(bindings.map((row) => [row.key, row]));
  const claimed = new Set<string>();
  const byText = new Map<string, string[]>();
  const owners = new Map<string, Set<string>>();
  for (const note of notes) {
    const ids = byText.get(note.text) ?? [];
    ids.push(note.id);
    byText.set(note.text, ids);
  }
  for (const head of heads) {
    const { key, note } = revisions.get(head)!;
    const tips = groups.get(key) ?? [];
    tips.push(head);
    groups.set(key, tips);
    if (note) {
      const keys = owners.get(note.text) ?? new Set();
      keys.add(key);
      owners.set(note.text, keys);
    }
  }
  for (const { key, local, base } of bindings) {
    if (base === null && !groups.has(key)) continue; // interrupted initial publication
    if ((base && revisions.get(base)?.key !== key) || claimed.has(local)) {
      throw new SyncError("Missing or ambiguous sync history. Check the local cache and restore all committed revisions.");
    }
    claimed.add(local);
  }

  const changes: Change[] = [];
  for (const [key, tips] of groups) {
    const binding = tracked.get(key);
    const files = tips.map((id) => revisions.get(id)!.note);
    if (!binding && files.length === 1 && !files[0]) continue;
    const matches = new Set(files.flatMap((note) => note ? byText.get(note.text) ?? [] : []));
    // Pair only a unique, unclaimed exact match, and only with approval.
    const [match] = matches;
    const localId = binding?.local ?? (!files.includes(null) && matches.size === 1 && !claimed.has(match) ? match : undefined);
    const row = localId && local.get(localId);
    const note = row ? { kind: row.kind, text: row.text } : null;
    const base = binding?.base ? revisions.get(binding.base)!.note : null;
    const file = files[0];
    if (tips.length === 1 && binding?.base === tips[0] && same(note, file)) continue;
    const changedHere = !!binding && (!binding.base || !same(note, base));
    const changedThere = binding?.base !== tips[0];
    const conflict = tips.length > 1 || (!same(note, file) && (changedHere && changedThere || !binding && !!note));
    const duplicate = [...matches].some((id) => id !== localId) || files.some((n) => n && owners.get(n.text)!.size > 1);
    const canExport = !note || (byText.get(note.text)!.length === 1 && ![...owners.get(note.text) ?? []].some((owner) => owner !== key));
    let previous: Note | undefined;
    if (!note && files.every((n) => !n)) {
      let ancestor = revisions.get(tips[0])!;
      while (!ancestor.note) ancestor = revisions.get(ancestor.parents[0])!;
      previous = ancestor.note;
    }
    changes.push(decide({ key, heads: tips, files, localId, local: note, previous }, changedHere, conflict, duplicate, canExport));
  }
  let blocked = 0;
  for (const { id, kind, text } of notes) {
    if (claimed.has(id)) continue;
    const key = initialKey(channel, text);
    if (!shareable(text) || groups.has(key) || owners.has(text) || byText.get(text)!.length > 1) { blocked++; continue; }
    const note = { kind, text };
    changes.push({ key, heads: [], files: [], localId: id, local: note, action: "Share", original: originals.has(id),
      choices: [{ label: "Share this memory", note, publish: true, mutate: false }] });
  }
  return { channel, changes, blocked };
}

export async function preview(store: MemoryStore, target: SyncScope, folder: Folder) {
  return store.withSync(target, async (snapshot) => {
    const files = await history(folder, snapshot.channel);
    return { ...plan(snapshot, files), revisionIds: new Set(files.revisions.keys()) };
  });
}

// One reviewed change per commit. Never hold a lock across user interaction or
// embedding work (the local worker itself reads the active model under lock).
export async function apply(store: MemoryStore, target: SyncScope, folder: Folder, channel: string,
  reviewed: Change, index: number, embed: (text: string) => Promise<Embedding>, beforePublish?: (id: string) => Promise<void>) {
  const choice = reviewed.choices[index];
  if (!choice) throw new SyncError("No such sync choice.");
  const embedding = choice.mutate && choice.note ? await embed(choice.note.text) : undefined;
  if (choice.mutate && choice.note && !embedding) throw new SyncError("Missing local embedding.");
  await withWriter(folder, (stage) => store.withSync(target, async (snapshot, save) => {
    if (channel !== snapshot.channel) throw new SyncError("Sync scope changed. Review again.");
    const files = await history(folder, channel);
    const current = plan(snapshot, files).changes.find((entry) => entry.key === reviewed.key);
    if (JSON.stringify(current) !== JSON.stringify(reviewed)) {
      throw new SyncError("Sync preview changed. Review again.");
    }
    const { key, heads } = reviewed;
    const local = reviewed.localId ?? randomUUID();
    let base = heads[0];
    let publish: (() => Promise<void>) | undefined;
    if (choice.publish) {
      const revision: Revision = { version: 1, channel, key, parents: heads, note: choice.note };
      base = revisionId(revision);
      const commit = await stage(revision, files);
      publish = async () => {
        await beforePublish?.(base);
        await commit();
      };
    }
    const replacement = choice.note && embedding ? { ...choice.note, embedding } : null;
    await save({ key, local, base }, choice.mutate ? replacement : undefined, publish);
  }));
}
