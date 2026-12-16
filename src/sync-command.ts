import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Note } from "./sync-files.ts";
import { blockedText } from "./originals.ts";
import type { Change } from "./sync.ts";

function describe(note: Note | null): string {
  if (!note) return "deleted";
  if (blockedText(note.text)) return "private (blocked)";
  // Pi trims whitespace at soft wraps. Keep indentation and unusual spaces
  // unambiguous in the JSON string, even when they fall on a page boundary.
  const quoted = JSON.stringify(note.text).replace(/(?<=^"| |\\n|\\t) | (?= |"$|\\n|\\t)|[^\S ]|␠/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `${note.kind} ${quoted}`;
}

function snippet(note: Note | null, width = 54) {
  return stripTerminalSequences(truncateToWidth(describe(note), width));
}

// A CJK break and a word break can look identical. Reserve a column to
// show a space removed by the wrapper. Literal ␠ in a note is JSON-escaped.
function reviewLines(body: string, width: number) {
  return body.split("\n").flatMap((line) => {
    let offset = 0;
    return wrapTextWithAnsi(line, Math.max(1, width - 1)).map((part) => {
      offset += part.length;
      if (line[offset] !== " ") return part;
      offset++;
      const quote = line.indexOf('"');
      return quote >= 0 && offset > quote && offset < line.length ? `${part}␠` : part;
    });
  });
}

// A native select can push the focused row or the start of a long note off
// screen. Page by terminal rows and only offer actions on the final page.
async function ask(ctx: ExtensionContext, title: string, options: string[], body = "", help = ""): Promise<number> {
  return ctx.ui.custom<number>((tui, theme, keys, done) => {
    let selected = 0, page = 0, last = 0, size = 1, layout = "";
    return {
      render(width) {
        const rows = tui.terminal.rows;
        if (layout !== `${width}:${rows}`) { page = selected = 0; layout = `${width}:${rows}`; }
        const heading = wrapTextWithAnsi(title, width);
        const lines = body ? reviewLines(body, width) : [];
        if (help) lines.push(...wrapTextWithAnsi(help, width).map(line => theme.fg("muted", line)));
        const available = Math.max(2, rows - heading.length - 7);
        size = Math.min(8, options.length, Math.ceil(available / 2));
        const height = available - size;
        last = Math.max(0, Math.ceil(lines.length / height) - 1);
        const start = Math.max(0, selected - size + 1);
        const visible = page === last ? options.slice(start, start + size) : [];
        const hint = `${page < last ? "↑↓ pages · Enter next" : "↑↓ move · Enter select"} · Esc exit`;
        let position = last ? `${page + 1}/${last + 1} ` : "";
        if (visible.length && size < options.length) position += `${selected + 1}/${options.length} `;
        return [theme.fg("accent", "─".repeat(width)), ...heading.map((line) => theme.fg("accent", line)),
          ...lines.slice(page * height, (page + 1) * height), "",
          ...visible.map((label, i) => {
            const active = start + i === selected;
            const color = /^\d+\. /.test(label) ? "text" : "muted";
            return theme.fg(active ? "accent" : color, truncateToWidth(`${active ? "→" : " "} ${label}`, width));
          }), theme.fg("muted", truncateToWidth(position + hint, width))];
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

function safeChoices(change: Change) {
  return change.choices.map((choice, index) => ({ choice, index }))
    .filter(({ choice }) => !choice.note || !blockedText(choice.note.text));
}

export type InboxDecision = { kind: "approve"; change: Change; index: number }
  | { kind: "decline" | "skip"; change: Change };

// Skip is always the focused first option, so Enter alone never approves.
// Esc ends the inbox and returns no decision.
const skip = "Skip";
const finish = "Finish";
const decline = "Decline this version";
const declineHelp = "Skip keeps it pending. Decline dismisses only this version.";
const historyWarning = "Published changes become part of permanent private Git history. Never share secrets, transcripts or customer data.";

function inboxAction(change: Change) {
  const label = { Export: "Send", Import: "Receive", Link: "Match", Share: "Share", Conflict: "Resolve conflict" }[change.action];
  return change.choices[0]?.note === null ? `${label} deletion` : label;
}

async function reviewIndividual(ctx: ExtensionContext, scope: string, change: Change, shared: (id: string) => boolean): Promise<InboxDecision | undefined> {
  const title = `${scope} · ${inboxAction(change)}`;
  const unmatched = change.action === "Conflict" ? "No unique local match." : "No match on this device.";
  const lines = [change.local || change.localId ? `This device: ${describe(change.local)}` : unmatched];
  const queued = change.heads.some(id => !shared(id));
  if (!change.files.length) lines.push("No shared version in the last sync.");
  change.files.forEach((note, i) => {
    const source = shared(change.heads[i]) ? `Shared version ${i + 1}` : `Version ${i + 1} (upload not confirmed)`;
    lines.push(`${source}: ${describe(note)}`);
  });
  if (change.previous) lines.push(`Before deletion: ${describe(change.previous)}`);
  if (!change.choices.length) lines.push("Blocked: check for duplicates, unsafe text or too many versions.");
  const choices = safeChoices(change);
  const selected = await ask(ctx, title, [skip, ...choices.map(({ choice }) => choice.label), decline], lines.join("\n"), declineHelp);
  if (selected === 0) return { kind: "skip", change };
  if (selected === choices.length + 1) return { kind: "decline", change };
  const entry = choices[selected - 1];
  if (!entry) return;

  const { choice, index } = entry;
  const effects = [choice.label];
  if (choice.mutate) effects.push(choice.note
    ? "This device will use the reviewed shared version. Pi can recall it locally."
    : "This device will delete its local memory.");
  if (!choice.note) {
    if (choice.publish) effects.push("Send deletion to the private repository.");
    effects.push("Deletion is permanent. History is kept.");
  } else if (choice.publish) effects.push("This will publish a revision to the private repository.", historyWarning);
  if (queued && choice.publish) {
    effects.push("Also uploads earlier text permanently.");
  }
  effects.push(`Memory: ${snippet(choice.note ?? summaryNote(change), 76)}`);
  const confirmed = await ask(ctx, `${title} · Confirm?`, [skip, "Confirm this change"], effects.join("\n"));
  if (confirmed === 1) return { kind: "approve", change, index };
  if (confirmed === 0) return { kind: "skip", change };
}

export async function inbox(ctx: ExtensionContext, scope: string, changes: Change[], shared: (id: string) => boolean, browse: boolean) {
  if (!ctx.hasUI || ctx.mode !== "tui" || !changes.length) return;
  if (!browse) return reviewIndividual(ctx, `${scope} · ${changes.length} to review`, changes[0], shared);

  const items = changes.map((change, i) => `${i + 1}. ${snippet(change.local)}`);
  const selected = await ask(ctx, `${scope} · Private memories (${items.length})`, [finish, ...items]);
  if (selected > 0) return reviewIndividual(ctx, scope, changes[selected - 1], shared);
}
