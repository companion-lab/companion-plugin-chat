/** Bounded format selection for compatible APIs with ambiguous Content-Type.
 * Explicit JSON/SSE stays authoritative. Sniff at most4096 bytes; replay every
 * consumed byte through one reader, without clone/tee or whole-body buffering. */
export const RESPONSE_PREFIX_BYTES = 4096;
export class ResponseFormatError extends Error {
  constructor(message: string) { super(message); this.name = "ResponseFormatError"; }
}
function classify(prefix: string): "json" | "sse" | "more" | "unknown" {
  const text = prefix.replace(/^[\s\uFEFF]+/, "");
  if (!text) return "more";
  if (/^[{["\d\-]/.test(text)) return "json";
  for (const literal of ["true","false","null"]) {
    if (text.startsWith(literal)) return "json";
    if (literal.startsWith(text)) return "more";
  }
  if (text.startsWith(":")) return "sse";
  for (const field of ["data:","event:","id:","retry:"]) {
    if (text.startsWith(field)) return "sse";
    if (field.startsWith(text)) return "more";
  }
  return "unknown";
}
export async function selectResponseFormat(response: Response, signal: AbortSignal, progress?:()=>void): Promise<{response:Response;sse:boolean}> {
  if (signal.aborted) throw new DOMException("Request aborted", "AbortError");
  const type = (response.headers?.get("content-type") ?? "").split(";",1)[0].trim().toLowerCase();
  if (type === "text/event-stream") {
    if (!response.body || typeof response.body.getReader !== "function") throw new ResponseFormatError("SSE response body is not readable");
    return {response,sse:true};
  }
  if (/(?:\/|\+)json$/.test(type)) return {response,sse:false};
  if (!response.body || typeof response.body.getReader !== "function") return {response,sse:false};
  const reader = response.body.getReader();
  const buffered: Uint8Array[] = [];
  let disposed = false;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let rejectAbort!: (error:Error)=>void;
  const aborted = new Promise<never>((_,reject)=>{rejectAbort=reject});
  void aborted.catch(()=>{});
  const release = () => { try { reader.releaseLock(); } catch { /* a pending read is cancelled first */ } };
  const dispose = (cancel = false, reason?:unknown) => {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener("abort",onAbort);
    if (cancel) void reader.cancel(reason).catch(()=>{}).finally(release);
    release();
  };
  const onAbort = () => {
    const error = new DOMException("Request aborted", "AbortError");
    rejectAbort(error);
    try { controller?.error(error); } catch { /* already closed */ }
    dispose(true,error);
  };
  signal.addEventListener("abort",onAbort,{once:true});
  try {
    const decoder = new TextDecoder();
    let prefix = "", bytes = 0, reads = 0;
    let kind: ReturnType<typeof classify> = "more";
    while (kind === "more" && bytes < RESPONSE_PREFIX_BYTES && reads < RESPONSE_PREFIX_BYTES) {
      reads++;
      const part = await Promise.race([reader.read(),aborted]);
      if (signal.aborted) throw new DOMException("Request aborted", "AbortError");
      if (part.done) { prefix += decoder.decode(); kind=classify(prefix); break; }
      if (!part.value.byteLength) continue;
      buffered.push(part.value);
      const take = Math.min(part.value.byteLength,RESPONSE_PREFIX_BYTES-bytes);
      bytes += take;
      prefix += decoder.decode(part.value.subarray(0,take),{stream:true});
      progress?.();
      if (signal.aborted) throw new DOMException("Request aborted", "AbortError");
      kind=classify(prefix);
    }
    if (kind !== "sse" && kind !== "json") throw new ResponseFormatError("Unknown or truncated response prefix within the bounded format window");
    const body = new ReadableStream<Uint8Array>({
      start(c) { controller=c; },
      async pull(c) {
        if (disposed) return;
        if (buffered.length) { c.enqueue(buffered.shift()!); return; }
        try {
          const part=await Promise.race([reader.read(),aborted]);
          if (disposed) return;
          if (part.done) { dispose(); c.close(); } else c.enqueue(part.value);
        } catch(error) { dispose(true,error); try { c.error(error); } catch { /* already aborted */ } }
      },
      cancel(reason) { dispose(true,reason); },
    });
    const replay = new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
    for (const key of ["url","redirected","type"] as const)
      Object.defineProperty(replay,key,{value:response[key]});
    return {response:replay,sse:kind==="sse"};
  } catch(error) { dispose(true,error); throw error; }
}

export function requireSseData(frames: number): void {
  if (!frames) throw new ResponseFormatError("SSE response contained no usable data frames");
}
