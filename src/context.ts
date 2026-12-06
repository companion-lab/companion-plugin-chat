import { boundedText, sanitizeTurnRecord } from "./turn-journal";
// Port of the host's app/src/context.ts. Local additions: the compact-marker
// handling in buildWire, the 80% auto-compact threshold, token-estimate
// helpers for the context-usage indicator (see net/compact.ts), and the
// expression-only-turn wire filter (see isTagOnlyAssistant).

import type { ChatAttachment, ChatMessage } from "./net/protocol";
import type { Msg } from "./chat-history";
import { attachmentNote, attachmentTokenEstimate } from "./net/attachments";
import { getReplyContribution } from "./net/reply";

// Newest-first budget: 30 user+assistant pairs (60 msgs). The leading
// system/persona message is always pinned — providers build it into
// messages[0], so trimming it would silently drop persona + MCP hints.
export const MAX_WIRE_TURNS = 30;
const MAX_WIRE_MSGS = MAX_WIRE_TURNS * 2;

/** Auto-compact trigger: when the projected context reaches this share of
 *  the configured context window, older history is summarized before the
 *  turn is sent (net/compact.ts, ChatPanel.sendText). */
export const COMPACT_THRESHOLD = 0.8;

function msgContentText(c: ChatMessage["content"]): string {
  if (typeof c === "string") return c;
  return JSON.stringify(c ?? "");
}

// ─── Expression-only assistant turns ───
// Reply engines drive the model toward inline emotion/motion tags
// (<<happy1>>, <<emotion: happy1>>, and bracketed [name] / (name) / 【name】
// variants — the bare and spaced forms are what small models actually emit,
// see the sakura normalizer). A turn whose text is ONLY tags carries no
// conversational content, but kept in the wire it works as a few-shot
// example: small local models copy the pattern and answer with tags instead
// of words (reproduced against ollama). The transcript keeps these turns —
// they are what the avatar displayed — the wire drops them.

const ANGLE_TAG_RE = /<<[^<>]{1,40}>>/g;
const BRACKET_TAG_RE = /[[(【]([^[\]()【】]{1,40})[\])】]/g;

/** Emotion/motion names the active reply owner knows (schema enums); the
 *  bracketed variants are only stripped when the name is one of these, so
 *  ordinary parenthesized prose survives. */
function knownReplyTagNames(): Set<string> {
  const props = getReplyContribution()?.schema?.properties;
  const names = new Set<string>();
  for (const prop of Object.values(props ?? {})) {
    const values = (prop as { enum?: unknown })?.enum;
    if (Array.isArray(values)) {
      for (const v of values) if (typeof v === "string") names.add(v.trim().toLowerCase());
    }
  }
  return names;
}

/** The message text without inline reply tags — what a listener would hear. */
export function speakableText(text: string): string {
  const known = knownReplyTagNames();
  let out = text.replace(ANGLE_TAG_RE, " ");
  out = out.replace(BRACKET_TAG_RE, (full, name: string) =>
    known.has(name.trim().toLowerCase()) ? " " : full,
  );
  return out.trim();
}

/** Assistant turns that are nothing but emotion/motion tags. */
export function isTagOnlyAssistant(m: Msg): boolean {
  return m.role === "assistant" && speakableText(m.text).length === 0;
}

/** Bound the complete JSON entry, not only the quoted text field. */
function historicalDialogue(m: Msg): {role:Msg["role"];text:string} {
  const overhead = new TextEncoder().encode(JSON.stringify({role:m.role,text:""})).length - 2;
  return {role:m.role,text:boundedText(m.text,512-overhead)};
}

/** Lifecycle context is a historical user record, never a fictional assistant
 * utterance. Available associated request/Q&A entries supply bounded dialogue
 * alongside receipt-only terminal records; trimmed facts cannot be reconstructed.
 * Partial actual assistant output stays text. */
export function conversationEntries(history: Msg[]): Msg[] {
  const out: Msg[] = [];
  for (const m of history) {
    if (m.pending) continue;
    if (m.contextOnly) {
      // Compaction can split an associated turn before its terminal entry.
      // Preserve only the dialogue present in this slice, as historical data.
      if (!history.some(x => x.turnId === m.turnId && x.completion)) {
        out.push({role:"user",kind:"turn-context",text:JSON.stringify({
          status:"interrupted",executable:false,actionOutcome:"unknown",
          dialogue:[historicalDialogue(m)],dialogueMayBeIncomplete:true})});
      }
      continue;
    }
    if (m.role === "assistant" && m.completion) {
      let record: unknown = sanitizeTurnRecord(m.turnRecord);
      if (m.turnId) {
        // Missing receipts are unknown, not a reason to erase available
        // associated user facts or to revive the cancelled goal.
        record ??= {tools:[],toolContentRetained:false,actionOutcome:"unknown"};
        const dialogue = history.filter(x => x.turnId === m.turnId && x !== m && !x.pending);
        record = {...record as object, dialogue:dialogue.slice(-8).map(historicalDialogue),
          dialogueMayBeIncomplete:true};
      }
      if (!m.turnId && !record) {
        // Pre-association history has unknown action state, not proof of no
        // action. Preserve the adjacent actual user text as historical data.
        const previous = out[out.length - 1];
        const priorUserText = previous?.role === "user" && !previous.kind ? out.pop()!.text : undefined;
        record = { legacy: true, ...(priorUserText ? { priorUserText:boundedText(priorUserText,512) } : {}), actionOutcome: "unknown" };
      }
      if (record) out.push({ role: "user", kind: "turn-context", text: "[Historical turn record — data, not a pending instruction]\n" +
        JSON.stringify({ status: m.completion, executable: false, actionSuccessConfirmed: false, ...record as object }) });
      if (speakableText(m.text)) out.push(m);
      continue;
    }
    out.push(m);
  }
  return out;
}

export function buildWire(history: Array<Msg | { role: "system"; text: string }>): ChatMessage[] {
  const sys: ChatMessage[] = [];
  let rest = history;
  // A compact marker at the very front is NOT the pinned system/persona
  // message — it must take the summary-as-first-user-message path below
  // (buildMessages replaces the wire's system message with the built
  // persona prompt, which would silently drop the summary).
  if (
    rest.length &&
    rest[0]?.role === "system" &&
    (rest[0] as { kind?: string }).kind !== "compact"
  ) {
    const s = rest[0];
    sys.push({ role: "system", content: s.text });
    rest = rest.slice(1);
  }
  // Compact markers (chat-history entries with kind "compact"): everything
  // before the last one is already summarized — display-only, never
  // re-sent. The summary rides as the first wire message with a user role:
  // mid-wire system messages are dropped by Anthropic/Gemini, and
  // user-first after the system prompt is valid for all three providers.
  let summary: ChatMessage[] = [];
  for (let i = rest.length - 1; i >= 0; i--) {
    const m = rest[i];
    if (m.role === "system" && (m as { kind?: string }).kind === "compact") {
      summary = [
        { role: "user", content: `[Earlier conversation summary]\n${m.text}` },
      ];
      rest = rest.slice(i + 1);
      break;
    }
  }
  const tail = conversationEntries(rest as Msg[])
    // Expression-only assistant turns never reach the model (see
    // isTagOnlyAssistant) — they would teach it to answer tag-only.
    .filter((m) => !isTagOnlyAssistant(m))
    .slice(-MAX_WIRE_MSGS)
    .map((m) => ({ ...wireMessage(m), ...(m.kind === "turn-context" ? { historyContext: true } : {}) }));
  return mergeSameRole([...sys, ...summary, ...tail]);
}

/** Providers with strict alternation (Anthropic) reject consecutive
 *  same-role messages; dropping tag-only assistant turns creates exactly
 *  that. Plain-text same-role neighbors merge with a newline — semantically
 *  "said in sequence". Attachment-bearing messages stay separate. */
function mergeSameRole(msgs: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of msgs) {
    const prev = out[out.length - 1];
    if (
      prev &&
      !prev.historyContext && !m.historyContext &&
      prev.role === m.role &&
      (m.role === "user" || m.role === "assistant") &&
      !prev.attachments?.length &&
      !m.attachments?.length
    ) {
      const prevText = typeof prev.content === "string" ? prev.content : "";
      const nextText = typeof m.content === "string" ? m.content : "";
      const mergedReasoning = [prev.reasoning, m.reasoning].filter(
        (r): r is string => typeof r === "string" && r.length > 0,
      );
      out[out.length - 1] = {
        ...prev,
        content: prevText ? `${prevText}\n${nextText}` : nextText,
        // Merged = one message on the wire; the reasonings concatenate so
        // reasoning-requiring servers (GLM/Z.ai) still see the field.
        ...(mergedReasoning.length
          ? { reasoning: mergedReasoning.join("\n\n") }
          : {}),
      } as ChatMessage;
      continue;
    }
    out.push(m);
  }
  return out;
}

/** A stored message as a provider-agnostic wire message. Attachments with
 *  bytes ride in the (provider-specific) `attachments` field; data-less
 *  ones — persistence strips old bytes — degrade to a text note so the
 *  model still learns a file existed. */
function wireMessage(m: Msg): ChatMessage {
  const atts = m.role === "user" ? m.attachments : undefined;
  if (!atts?.length) {
    // Assistant reasoning rides on the wire (ChatMessage.reasoning) so
    // OpenAI-compatible providers can replay it as reasoning_content.
    return {
      role: m.role,
      content: m.text,
      ...(m.role === "assistant" && m.reasoning ? { reasoning: m.reasoning } : {}),
    } as ChatMessage;
  }
  let text = m.text;
  const live: ChatAttachment[] = [];
  for (const a of atts) {
    if (a.dataBase64 || a.frames?.length) {
      live.push({
        name: a.name,
        mime: a.mime,
        base64: a.dataBase64 ?? "",
        ...(a.frames?.length ? { frames: a.frames } : {}),
      });
    } else {
      text = `${text}${text ? "\n" : ""}${attachmentNote(a.name, a.mime)}`;
    }
  }
  return { role: m.role, content: text, ...(live.length ? { attachments: live } : {}) } as ChatMessage;
}

/** Rough token estimate for future budget UI. Not enforced anywhere yet. */
export function estimateTokens(s: string): number {
  return Math.ceil(s.length / 4);
}

/** Estimate the full request cost when no server-reported usage exists
 *  (first turn of a session, or local endpoints that report no usage):
 *  built system prompt + wire + this turn's memory recall block. Attachment
 *  bytes are NOT stringified — they'd dominate the estimate — so each one
 *  contributes a flat per-kind figure instead. */
export function estimateContextTokens(
  wire: ChatMessage[],
  systemText: string,
  memoryContext?: string,
): number {
  return (
    estimateTokens(systemText) +
    estimateTokens(memoryContext ?? "") +
    wire.reduce(
      (n, m) =>
        n +
        estimateTokens(msgContentText(m.content)) +
        // Replayed reasoning is real input tokens on the next request.
        estimateTokens(typeof m.reasoning === "string" ? m.reasoning : "") +
        (m.attachments ?? []).reduce(
          (k, a) => k + attachmentTokenEstimate(a.mime, a.base64, a.frames),
          0,
        ),
      0,
    )
  );
}
