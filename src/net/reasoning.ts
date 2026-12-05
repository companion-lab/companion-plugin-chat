// Reasoning from thinking models: replaying it to servers that demand it
// (padMissingReasoning) and keeping it out of speech when a server inlines
// it in the content (InlineReasoningSplitter).

// GLM/Z.ai-style reasoning servers reject chat requests whose assistant
// messages lack `reasoning_content` (HTTP 400 "Missing required parameter:
// 'messages[N].reasoning_content'"). Sessions stored before reasoning
// capture existed carry none, so on that specific error we pad empty strings
// in once and retry — the field being present is what the validation checks.
// Only runs after the server itself rejected the request, so servers that
// don't know the field never see it.

/** Pad `reasoning_content: ""` into every assistant message that lacks the
 *  field. Mutates the list in place and returns how many messages were
 *  padded (0 = nothing left to add — the retry loop treats that as "the
 *  padding didn't help" and gives up). */
export function padMissingReasoning(convo: any[]): number {
  let n = 0;
  for (const m of convo) {
    if (m?.role === "assistant" && typeof m.reasoning_content !== "string") {
      m.reasoning_content = "";
      n++;
    }
  }
  return n;
}

// ─── Inline reasoning ───
// Not every server lifts a thinking model's reasoning into its own field.
// Runtimes without a reasoning parser (llama.cpp, Ollama or LM Studio serving
// GLM / DeepSeek-R1 / Qwen3) stream it inline in `content`, wrapped in
// <think> tags — indistinguishable from the reply, so it would ride onToken
// straight into TTS. The splitter cuts those blocks out of the token stream:
// the inside goes to onThinking (display only), everything else is speech.

// Both spellings seen in the wild. Case-insensitive on the marker: leniency
// there can only keep more reasoning out of speech, never less.
const REASONING_TAG = /<(\/?)(think|thinking)>/gi;
const REASONING_TAGS = ["<think>", "</think>", "<thinking>", "</thinking>"];
const MAX_PARTIAL_TAG = Math.max(...REASONING_TAGS.map((t) => t.length)) - 1;

/** Length of the suffix of `s` that could still grow into a reasoning tag —
 *  a "<think>" split across two deltas ends the first one as "<thi". */
function partialReasoningTag(s: string): number {
  for (let n = Math.min(s.length, MAX_PARTIAL_TAG); n > 0; n--) {
    const tail = s.slice(-n).toLowerCase();
    if (REASONING_TAGS.some((t) => t.startsWith(tail) && tail.length < t.length))
      return n;
  }
  return 0;
}

export type ReasoningSplit = { text: string; reasoning: string };

/** Splits a token stream into reply text and inline reasoning. Feed every
 *  token through push() in order; what comes back is safe to emit right
 *  away — a tag split across deltas is held back until it resolves, so a
 *  half "<thi" is never spoken. flush() at the end of the stream releases
 *  whatever is still held. */
export class InlineReasoningSplitter {
  // Not yet classified: either a possible tag start, or (inside a block) a
  // possible closing tag.
  private pending = "";
  private inside = false;
  // Reply text emitted so far. A block that opens before any is the model's
  // leading "think first" block, and the blank line models leave after
  // </think> must not open the spoken reply.
  private started = false;
  private skipWs = false;

  push(delta: string): ReasoningSplit {
    this.pending += delta;
    const out: ReasoningSplit = { text: "", reasoning: "" };
    for (;;) {
      REASONING_TAG.lastIndex = 0;
      const m = REASONING_TAG.exec(this.pending);
      if (!m) {
        // No whole tag in sight: release all but a suffix that could still
        // become one.
        const hold = partialReasoningTag(this.pending);
        this.release(this.pending.slice(0, this.pending.length - hold), out);
        this.pending = hold ? this.pending.slice(-hold) : "";
        return out;
      }
      this.release(this.pending.slice(0, m.index), out);
      this.pending = this.pending.slice(m.index + m[0].length);
      if (m[1]) {
        // Closing tag. Outside a block it is a stray — a chat template that
        // opens <think> in the prompt leaves only the closer in the output —
        // dropped either way: a tag is never speech.
        this.inside = false;
      } else {
        this.inside = true;
        if (!this.started) this.skipWs = true;
      }
    }
  }

  /** End of stream: a held partial tag was just text ("<" as the last
   *  character); an unterminated block is reasoning to the end and stays
   *  unspoken. */
  flush(): ReasoningSplit {
    const out: ReasoningSplit = { text: "", reasoning: "" };
    const rest = this.pending;
    this.pending = "";
    this.release(rest, out);
    return out;
  }

  private release(t: string, out: ReasoningSplit) {
    if (!t) return;
    if (this.inside) {
      out.reasoning += t;
      return;
    }
    if (this.skipWs) t = t.replace(/^\s+/, "");
    if (!t) return;
    this.skipWs = false;
    this.started = true;
    out.text += t;
  }
}

/** The reply text of a complete model output with its inline reasoning
 *  removed — the same cut InlineReasoningSplitter makes on the stream, so
 *  the final text matches what was spoken. */
export function stripInlineReasoning(raw: string): string {
  const split = new InlineReasoningSplitter();
  return split.push(raw).text + split.flush().text;
}
