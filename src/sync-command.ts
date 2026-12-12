import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { SyncError, type Embedding, type MemoryStore, type SyncScope } from "./memory-store.ts";
import { shareable, syncFolder, type Note } from "./sync-files.ts";
import { apply, preview, type Change } from "./sync.ts";

function describe(note: Note | null): string {
  if (!note) return "absent / deleted";
  if (!shareable(note.text)) return "private (blocked)";
  return `${note.kind} ${JSON.stringify(note.text)}`;
}

// A native select can push the focused row or the start of a long note off
// screen. Page by terminal rows and only offer actions on the final page.
async function pick(ctx: ExtensionContext, title: string, options: string[], body = ""): Promise<number> {
  if (ctx.mode !== "tui") {
    const pages = wrapTextWithAnsi(body, 900);
    let page = 0;
    for (;;) {
      const final = page === pages.length - 1;
      const labels = final ? [...options] : ["Next page"];
      if (page) labels.push("Previous page");
      const selected = await ctx.ui.select(`${title} · ${page + 1}/${pages.length}\n${pages[page]}`, labels);
      if (selected === "Previous page" && page) page--;
      else if (selected === "Next page" && !final) page++;
      else return selected && final ? options.indexOf(selected) : -1;
    }
  }
  return ctx.ui.custom<number>((tui, theme, keys, done) => {
    let selected = 0, page = 0, last = 0, size = 1, layout = "";
    return {
      render(width) {
        const rows = tui.terminal.rows;
        if (layout !== `${width}:${rows}`) { page = 0; layout = `${width}:${rows}`; }
        const heading = wrapTextWithAnsi(title, width);
        const lines = body ? wrapTextWithAnsi(body, width) : [];
        const available = Math.max(2, rows - heading.length - 7);
        size = Math.min(8, options.length, Math.ceil(available / 2));
        const height = available - size;
        last = Math.max(0, Math.ceil(lines.length / height) - 1);
        const start = Math.max(0, selected - size + 1);
        const visible = page === last ? options.slice(start, start + size) : [];
        const hint = page < last ? "↑↓ pages · Enter next · Esc cancel" : "↑↓ move · Enter select · Esc cancel";
        return [theme.fg("accent", "─".repeat(width)), ...heading.map((line) => theme.fg("accent", line)),
          ...lines.slice(page * height, (page + 1) * height), "",
          ...visible.map((label, i) => {
            const active = start + i === selected;
            return theme.fg(active ? "accent" : "text", truncateToWidth(`${active ? "→" : " "} ${label}`, width));
          }), theme.fg("muted", truncateToWidth(`${last ? `${page + 1}/${last + 1} ` : ""}${hint}`, width))];
      },
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel")) return done(-1);
        if (keys.matches(data, "tui.select.confirm")) {
          if (page === last) return done(selected);
          page++;
        } else if (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.pageUp")) {
          if (selected) selected = Math.max(0, selected - (keys.matches(data, "tui.select.up") ? 1 : size));
          else page = Math.max(0, page - 1);
        } else if (keys.matches(data, "tui.select.down") || keys.matches(data, "tui.select.pageDown")) {
          if (page < last) page++;
          else selected = Math.min(options.length - 1, selected + (keys.matches(data, "tui.select.down") ? 1 : size));
        } else return;
        tui.requestRender();
      },
      invalidate() {},
    };
  });
}

function summaryNote(change: Change) {
  return change.local ?? change.files.find((note) => note) ?? change.previous ?? null;
}

async function review(ctx: ExtensionContext, scope: string, change: Change, readOnly: boolean) {
  const lines = [`Local: ${describe(change.local)}`, ...change.files.map((note, i) => `File ${i + 1}: ${describe(note)}`)];
  if (change.previous) lines.push(`Before deletion: ${describe(change.previous)}`);
  if (!change.choices.length) lines.push("Blocked: check for duplicates, unsafe text or too many versions.");
  const labels = readOnly ? [] : change.choices.map(({ label, note }) => `${label} · ${truncateToWidth(describe(note ?? summaryNote(change)), 50)}`);
  const selected = await pick(ctx, `${scope} · ${change.action}`, [labels.length ? "Cancel" : "Done", ...labels], lines.join("\n"));
  return selected > 0 ? selected - 1 : undefined;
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
  for (;;) {
    const { channel, changes, privateCount, blocked } = await preview(store, target, folder);
    const pending = changes.filter((change) => change.action !== "Share");
    const conflicts = pending.filter((change) => change.action === "Conflict");
    const summary = `${scope} · ${privateCount} private${blocked ? ` (${blocked} blocked or matched)` : ""} · ${pending.length} pending · ${conflicts.length} conflicts`;
    if (mode === "status") return ui.notify(summary, "info");
    const shares = changes.filter((change) => change.action === "Share");
    const list = mode === "conflicts" ? conflicts : pending;
    const labels = list.map((change, i) => {
      const incoming = change.action === "Import" ? change.files[0] : null;
      const action = change.choices[0]?.note === null ? `${change.action} deletion` : change.action;
      return `${i + 1}. ${action} · ${truncateToWidth(describe(incoming ?? summaryNote(change)), 54)}`;
    });
    if (mode !== "conflicts" && shares.length) labels.push(`Browse private memories (${shares.length})`);
    if (!labels.length) return ui.notify(summary, "info");
    const picked = await pick(ctx, summary, labels);
    if (picked < 0) return;
    let change = list[picked];
    if (!change) {
      const options = shares.map((item, i) => `${i + 1}. ${truncateToWidth(describe(item.local), 54)}`);
      change = shares[await pick(ctx, `${scope} · Select a private memory`, options)];
    }
    if (!change) return;
    const index = await review(ctx, scope, change, mode !== "review");
    if (index === undefined) return;
    const choice = change.choices[index];
    let warning = choice.publish ? "Shared history is permanent. Exclude secrets and device details." : "Imported text can be recalled by Pi.";
    if (!choice.note) warning = "Deletion is permanent for this shared identity. Earlier versions remain in the folder.";
    const snippet = truncateToWidth(describe(choice.note ?? summaryNote(change)), 80);
    if (!await ui.confirm(`${scope} · ${choice.label}?`, `${snippet}\n${folder.path}\n${warning}`)) return;
    await apply(store, target, folder, channel, change, index, embed);
    ui.notify(`${scope} · Applied one reviewed change.`, "info");
  }
}
