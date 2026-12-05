/** Journal carries receipts only. Tool names, arguments, results and media
 * remain transient: none are a new persistent or historical-context store. */
export type ToolObservation = { id: number; resultReceived: boolean };
export type TurnRecord = {
  tools: ToolObservation[];
  toolContentRetained: false;
  observationsOmitted?: true;
};
export function sanitizeTurnRecord(raw: unknown): TurnRecord | undefined {
  if (
    !raw ||
    typeof raw !== "object" ||
    !Array.isArray((raw as TurnRecord).tools)
  )
    return;
  const tools: ToolObservation[] = [];
  const source = (raw as TurnRecord).tools;
  let malformed = false;
  for (const t of source) {
    if (
      !t ||
      !Number.isSafeInteger(t.id) ||
      t.id < 1 ||
      typeof t.resultReceived !== "boolean"
    ) {
      malformed = true;
      continue;
    }
    const prior = tools.findIndex((x) => x.id === t.id);
    const receipt = { id: t.id, resultReceived: t.resultReceived };
    if (prior >= 0) tools[prior] = receipt;
    else if (tools.length < 16) tools.push(receipt);
  }
  return {
    tools,
    toolContentRetained: false,
    ...(malformed ||
    source.length > 16 ||
    (raw as TurnRecord).observationsOmitted
      ? { observationsOmitted: true as const }
      : {}),
  };
}
/** Limit encoded JSON bytes too: control characters may expand sixfold. */
export function boundedText(text: string, bytes: number): string {
  const chars = Array.from(text);
  let lo = 0,
    hi = chars.length;
  const encoder = new TextEncoder();
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (
      encoder.encode(JSON.stringify(chars.slice(0, mid).join(""))).length <=
      bytes
    )
      lo = mid;
    else hi = mid - 1;
  }
  return chars.slice(0, lo).join("");
}
