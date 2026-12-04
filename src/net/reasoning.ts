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
