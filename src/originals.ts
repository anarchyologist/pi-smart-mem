import { constants } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { hash, shareable, type Note } from "./sync-files.ts";
import type { Memory } from "./memory-store.ts";

// Sender-side checks, not changes to the immutable v1 history format. Treat
// apparent values as blocked even for interactive publication. Bare terms and
// ambiguous data require a human; no classifier can certify arbitrary prose.
const secret = /(?:pass(?:word|wd|phrase)|secret|token|access[_ -]?key|api[_ -]?key|client[_ -]?secret|auth(?:orization)?|cookie|session[_ -]?id|private[_ -]?key|credential|jwt|db[_ -]?url|connection[_ -]?string|signing[_ -]?key)["'`\s]*(?:[:=]|\bis\b)\s*\S|\b(?:basic|bearer)\s+[\w+/=-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:ASIA|AIza|glpat-|npm_|sk_live_|rk_live_|xapp-|hf_|SG\.)[\w.-]{8,}|-----BEGIN [^-]*PRIVATE KEY-----/i;
const recovery = /(?:recovery|backup|emergency|one[ -]?time|2fa|mfa)[ _-]*(?:codes?|keys?|phrases?)|seed[ _-]?phrase|\botp\b/i;
// Match the value next to its label, not unrelated digits or lines elsewhere.
const recoveryValue = new RegExp(String.raw`(?:${recovery.source})["']?(?:(?:\s*[:=]|\s+(?:is|are)\b)\s*\S|[\s*-]*(?:\d{3}|[a-z\d]{4,}-[a-z\d]{4,}))`, "i");
// Both policy tiers inspect literal AND presentation-free text. Never use a
// raw-label precheck or alter what is stored, fingerprinted or transmitted.
function forms(text: string) {
  const raw = text.normalize("NFKC");
  const plain = raw.replace(/^[ \t>]*(?:#{1,6}|\d+[.)]|[-*+])?[ \t]*/gm, "")
    .replace(/^(?:`{3,}|~{3,})[\w-]*[ \t]*$/gm, "")
    .replace(/[`*_~]/g, "");
  // A word view also recognizes recovery headings and code rows in tables
  // and nested markup. Keep literal punctuation for assignments and roles.
  const words = plain.split("\n").map(line =>
    (line.replace(/[\p{Cf}\p{M}\\]/gu, "").match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? [])
      .join(" ").replace(/^\d{1,2} /, ""));
  return { variants: [raw, plain, words.join(" ")], words };
}
const pinValue = /\bpin\b["'`\s]*(?:[:=]\s*\S|(?:is\b\s*)?["'`]?\d)/i;
const chat = /\brole["']?\s*:\s*["']?(?:user|assistant|system|developer|tool|human|model|function)(?=[\s"',}\]]|$)|(?:^|\n)\s*(?:user|assistant|system|developer|human|tool)\s*:/i;
const flagged = /credential|pass(?:word|wd|phrase)|token|secret|private|confidential|customer|personal data|billing|payment|security|production|approval|permission|deploy|delete|api[ _-]?key|auth(?:orization|entication)?\b|\b(?:never|must|always|key|access code|pin|otp|jwt|2fa|mfa|cookie|session|ssn|student|patient|client data|transcript|chat log|email|phone|address|personal|sensitive|proprietary|username|account)\b|\b(?:user|assistant|system|developer|human|tool)\s*:|@|:\/\/|\b(?:\d{1,3}\.){3}\d{1,3}\b|\d(?:[ -]?\d){8,}|[\w+/-]{32,}|\b\w+\s*=\s*\S/i;

// Clear value assignments stay local. Ambiguous mentions go to review, not
// automatic publication. A bare verb such as "tests pass" is not a label.
const shortValue = /\b(?:db[_ -]pass|pwd|passcode)\b["'\s]*(?:[:=]|\bis\b)\s*\S|\blogin\b["'\s]*(?:[:=]|\bis\b)\s*\S+\s*\/\s*\S|\b(?:(?:sk|pk|rk)_(?:test|live)_|whsec_)\S+|\b(?:door|gate|unlock|wi-?fi)\s+codes?\b\D{0,24}\d{3,}/i;
const shortLabel = /\b(?:pwd|passcode|login|wi-?fi)\b|(?<!\b(?:tests?|checks?) )\bpass\b["'\s]*(?:[:=]|\b(?:is|for|to)\b)|\bcodes?\b\D{0,24}\d{4,}/i;

export function blockedText(text: string) {
  if (!shareable(text)) return true;
  const { variants, words } = forms(text);
  if (variants.some(value => secret.test(value) || shortValue.test(value) || pinValue.test(value) || recoveryValue.test(value) || chat.test(value))) return true;
  return variants.some(value => recovery.test(value)) && words.some(line => /^(?:\d{3,}|[a-z\d]{4,}-[a-z\d]{4,})$/i.test(line));
}

export function needsReview(note: Note) {
  return (note.kind !== "note" && note.kind !== "preference")
    || forms(note.text).variants.some(value => recovery.test(value) || shortLabel.test(value) || flagged.test(value));
}

// Unbound does not mean unedited. Only a settled memory_add can authorize
// its exact original; never scan local memories to initialize this ledger.
export const originalId = (id: string, note: Note) => hash(JSON.stringify([id, note.kind, note.text]));
export const ledger = (root: string, project: string, channel: string) => join(root, `originals-${hash(project)}-${channel}`);

export function originalBatch(enabledLedger: (project: string) => Promise<string | undefined>) {
  const pending = new Map<string, { file: string; ids: string[] }>();
  async function prepare(project: string, draft: Note) {
    if (blockedText(draft.text) || needsReview(draft)) return;
    const file = await enabledLedger(project).catch(() => undefined);
    if (!file) return;
    return (note: Memory) => {
      if (note.project !== project || note.text !== draft.text || note.kind !== draft.kind) return;
      const current = pending.get(project);
      const ids = current?.file === file ? current.ids : [];
      ids.push(originalId(note.id, note));
      pending.set(project, { file, ids });
    };
  }
  async function finish(aborted: boolean) {
    const batch = [...pending];
    pending.clear();
    if (aborted) return;
    for (const [project, { file, ids }] of batch) {
      try {
        if (await enabledLedger(project) !== file) continue;
        await appendFile(file, ids.join("\n") + "\n", {
          flag: constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, mode: 0o600,
        });
      } catch { /* Local saves stand; missing receipts require individual review. */ }
    }
  }
  return { prepare, finish };
}

export async function originals(root: string, project: string, channel: string) {
  const raw = await readFile(ledger(root, project, channel), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  return new Set(raw.split("\n"));
}
