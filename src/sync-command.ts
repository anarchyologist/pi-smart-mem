import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Embedding, MemoryStore, SyncScope } from "./memory-store.ts";
import { shareable, SyncError, syncFolder, type Note } from "./sync-files.ts";
import { apply, preview, type Change } from "./sync.ts";

function describe(note: Note | null): string {
  if (!note) return "absent / deleted";
  if (!shareable(note.text)) return "private (blocked)";
  return `${note.kind} ${JSON.stringify(note.text)}`;
}

// Native dialogs work in both the terminal and RPC. Keep long, untrusted text
// out of notification logs and show every page before offering a decision.
async function review({ ui }: ExtensionContext, scope: string, change: Change, readOnly: boolean) {
  const lines = [`Local: ${describe(change.local)}`, ...change.files.map((note, i) => `File ${i + 1}: ${describe(note)}`)];
  if (!change.choices.length) lines.push("Blocked: check for duplicates, unsafe text or too many versions.");
  const pages = lines.join("\n").match(/[\s\S]{1,180}/gu) ?? [];
  for (const [i, page] of pages.entries()) {
    if (!await ui.confirm(`${scope} · ${change.action} · ${i + 1}/${pages.length} · Continue review?`, page)) return;
  }
  if (readOnly || !change.choices.length) return;
  const labels = change.choices.map(({ label }) => label);
  const choice = await ui.select(`${scope} · Apply this change?`, ["Cancel", ...labels]);
  const index = choice ? labels.indexOf(choice) : -1;
  return index < 0 ? undefined : index;
}

export async function syncCommand(args: string, ctx: ExtensionContext, store: MemoryStore, embed: (text: string) => Promise<Embedding>) {
  const { ui, cwd } = ctx;
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const option = ["global", "map"].includes(parts.at(-1) ?? "") ? parts.pop() : undefined;
  const mode = parts[0] ?? "review";
  if (parts.length > 1 || !["status", "preview", "conflicts", "review"].includes(mode)) {
    throw new SyncError("Use /psm-sync [status|preview|conflicts|review] [global|map].");
  }
  let target: SyncScope = { scope: "project", cwd };
  let scope = "Project";
  if (option === "global") {
    if (!await ui.confirm("Open global sync?", "Global memories apply across all projects.")) return;
    target = { scope: "global" };
    scope = "Global";
  } else if (option === "map") {
    const alias = await ui.input("Shared project alias (3–64 lowercase letters, digits, _ or -; start with a letter or digit)");
    if (!alias) return;
    if (!/^[a-z0-9][a-z0-9_-]{2,63}$/.test(alias)) throw new SyncError("Invalid project alias.");
    if (!await ui.confirm(`Map this project to ${alias}?`, "Use the same unique alias on each device. The first applied change binds it locally.")) return;
    target.alias = alias;
    scope = `Project · ${alias}`;
  }
  const path = await ui.input("Private sync folder · existing absolute path");
  if (!path) return;
  const folder = await syncFolder(path);
  const { channel, changes, privateCount } = await preview(store, target, folder);
  const conflicts = changes.filter((change) => change.action === "Conflict");
  const pending = changes.filter((change) => change.action !== "Share");
  const summary = `${scope} · ${privateCount} private · ${pending.length} pending (${conflicts.length} conflicts)`;
  if (mode === "status") return ui.notify(summary, "info");
  const shares = changes.filter((change) => change.action === "Share");
  const list = mode === "conflicts" ? conflicts : pending;
  const showPrivate = mode !== "conflicts" && shares.length ? [`Browse ${shares.length} shareable private memories`] : [];
  if (!list.length && !showPrivate.length) return ui.notify(summary, "info");
  const label = (change: Change, i: number) => `${i + 1}. ${change.action} · ${describe(change.local ?? change.files[0]).slice(0, 54)}`;
  const labels = list.map(label);
  const picked = await ui.select(summary, [...labels, ...showPrivate]);
  if (!picked) return;
  let change = list[labels.indexOf(picked)];
  if (picked === showPrivate[0]) {
    const options = shares.map(label);
    const selection = await ui.select(`${scope} · Select a private memory to review`, options);
    if (!selection) return;
    change = shares[options.indexOf(selection)];
  }
  if (!change) return;
  const index = await review(ctx, scope, change, mode !== "review");
  if (index === undefined) return;
  const choice = change.choices[index];
  let warning = choice.publish ? "Shared history is permanent. Exclude secrets and device details." : "Imported text can be recalled by Pi.";
  if (!choice.note) warning = "Deletion is permanent for this shared identity. Earlier versions remain in the folder.";
  if (!await ui.confirm(`${scope} · ${choice.label}?`, `${folder.path}\n${warning}`)) return;
  await apply(store, target, folder, channel, change, index, embed);
  ui.notify(`${scope} · Applied one reviewed change. Run /psm-sync again to review more.`, "info");
}
