import { expect, it, vi } from "vitest";
import { selectResponseFormat, RESPONSE_PREFIX_BYTES } from "./response-format";
import { readSse } from "./sse";
const bytes = (text: string) => new TextEncoder().encode(text);
function chunked(text: string, type?: string, chunk = 1) {
  const data = bytes(text);
  let offset = 0;
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        if (offset === data.length) {
          c.close();
          return;
        }
        c.enqueue(data.slice(offset, offset + chunk));
        offset += chunk;
      },
      cancel,
    }),
    {
      status: 201,
      statusText: "Created",
      headers: type
        ? { "content-type": type, "x-fixture": "kept" }
        : { "x-fixture": "kept" },
    },
  );
  Object.defineProperty(response, "url", {
    value: "https://fixture.invalid/result",
  });
  return { response, cancel };
}
const ambiguousTypes: Array<{ type: string | undefined; name: string }> = [
  undefined,
  "text/plain",
  "application/octet-stream",
].map((type) => ({ type, name: String(type) }));
const ssePrefixes: string[] = [
  "data:",
  "event: reply\n\ndata:",
  "id: 1\n\ndata:",
  "retry: 100\n\ndata:",
  ": comment\n\ndata:",
];
const ssePrefixCases = ambiguousTypes.flatMap(({ type }) =>
  ssePrefixes.map((prefix) => ({
    type,
    prefix,
    name: `${prefix.split(":")[0]} under ${type}`,
  })),
);
it.each(ssePrefixCases)(
  "sniffs fragmented SSE $name",
  async ({ prefix, type }) => {
    const text = "\uFEFF \n" + prefix + ' {"text":"Привет"}\n\n';
    const { response } = chunked(text, type);
    const selected = await selectResponseFormat(
      response,
      new AbortController().signal,
    );
    expect(selected.sse).toBe(true);
    expect(selected.response.status).toBe(201);
    expect(selected.response.statusText).toBe("Created");
    expect(selected.response.headers.get("x-fixture")).toBe("kept");
    expect(selected.response.url).toBe(response.url);
    expect(await selected.response.text()).toBe(text.replace(/^\uFEFF/, ""));
    expect(response.body!.locked).toBe(false);
  },
);
it.each(ambiguousTypes)(
  "sniffs JSON with fragmented BOM/whitespace under $name",
  async ({ type }) => {
    const { response } = chunked('\uFEFF \n {"text":"Привет","n":1}', type);
    const selected = await selectResponseFormat(
      response,
      new AbortController().signal,
    );
    expect(selected.sse).toBe(false);
    expect(await selected.response.json()).toEqual({ text: "Привет", n: 1 });
    expect(response.body!.locked).toBe(false);
  },
);
it("returns before the whole body and preserves a large first chunk", async () => {
  let finish!: (value: Uint8Array) => void;
  let reads = 0;
  const text = '{"text":"' + "x".repeat(65536) + '"}';
  const data = bytes(text);
  const response = new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        reads++;
        if (reads === 1) c.enqueue(data);
        else
          return new Promise<void>((resolve) => {
            finish = () => {
              c.close();
              resolve();
            };
          });
      },
    }),
  );
  const selected = await selectResponseFormat(
    response,
    new AbortController().signal,
  );
  expect(selected.sse).toBe(false);
  expect(reads).toBeLessThanOrEqual(2);
  const json = selected.response.json();
  await vi.waitFor(() => expect(finish).toBeDefined());
  finish(data);
  expect((await json).text).toHaveLength(65536);
});
const unknownPrefixCases: Array<{ text: string; name: string }> = [
  "",
  "   ",
  "data",
  "datX:bad",
  "<html>",
  "plain text",
].map((text) => ({ text, name: JSON.stringify(text) }));
it.each(unknownPrefixCases)(
  "rejects unknown/truncated prefix $name without claiming SSE",
  async ({ text }) => {
    const { response } = chunked(text);
    await expect(
      selectResponseFormat(response, new AbortController().signal),
    ).rejects.toMatchObject({ name: "ResponseFormatError" });
    expect(response.body!.locked).toBe(false);
  },
);
it("bounds whitespace detection instead of buffering an infinite body", async () => {
  let reads = 0;
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream({
      pull(c) {
        reads++;
        c.enqueue(bytes(" ".repeat(512)));
      },
      cancel,
    }),
  );
  await expect(
    selectResponseFormat(response, new AbortController().signal),
  ).rejects.toMatchObject({ name: "ResponseFormatError" });
  expect(reads).toBeLessThanOrEqual(10);
  expect(cancel).toHaveBeenCalledOnce();
  expect(response.body!.locked).toBe(false);
});
it("also bounds empty-chunk detection", async () => {
  let reads = 0;
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream({
      pull(c) {
        reads++;
        c.enqueue(new Uint8Array());
      },
      cancel,
    }),
  );
  await expect(
    selectResponseFormat(response, new AbortController().signal),
  ).rejects.toMatchObject({ name: "ResponseFormatError" });
  expect(reads).toBeLessThanOrEqual(RESPONSE_PREFIX_BYTES + 2);
  expect(cancel).toHaveBeenCalledOnce();
});
it("abort while detecting cancels the reader and removes its listener", async () => {
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(bytes("da"));
      },
      pull() {
        return new Promise(() => {});
      },
      cancel,
    }),
  );
  const ac = new AbortController();
  const remove = vi.spyOn(ac.signal, "removeEventListener");
  const selected = selectResponseFormat(response, ac.signal);
  await Promise.resolve();
  ac.abort();
  await expect(selected).rejects.toMatchObject({ name: "AbortError" });
  expect(cancel).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledOnce();
  expect(response.body!.locked).toBe(false);
});
it("consumer cancellation after sniffing releases the source reader/listener", async () => {
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(bytes("data: {}\n\n"));
      },
      pull() {
        return new Promise(() => {});
      },
      cancel,
    }),
  );
  const ac = new AbortController();
  const remove = vi.spyOn(ac.signal, "removeEventListener");
  const selected = await selectResponseFormat(response, ac.signal);
  await selected.response.body!.cancel();
  expect(cancel).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledOnce();
  expect(response.body!.locked).toBe(false);
});
it("SSE callback failure cancels an ambiguous stream rather than leaking it", async () => {
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(bytes("data: {}\n\n"));
      },
      pull() {
        return new Promise(() => {});
      },
      cancel,
    }),
  );
  const ac = new AbortController();
  const remove = vi.spyOn(ac.signal, "removeEventListener");
  const selected = await selectResponseFormat(response, ac.signal);
  await expect(
    readSse(selected.response, ac.signal, () => {
      throw Error("fixture parser callback");
    }),
  ).rejects.toThrow("fixture parser callback");
  expect(cancel).toHaveBeenCalledOnce();
  expect(response.body!.locked).toBe(false);
  expect(remove).toHaveBeenCalledTimes(2);
});
it("supports CRLF frames without changing payload bytes", async () => {
  const { response } = chunked(
    ': comment\r\nevent: reply\r\ndata: {"n":1}\r\n\r\n',
  );
  const selected = await selectResponseFormat(
    response,
    new AbortController().signal,
  );
  const out: string[] = [];
  await readSse(selected.response, new AbortController().signal, (data) =>
    out.push(data),
  );
  expect(out).toEqual(['{"n":1}']);
});

it("replays every byte including a split BOM and multibyte payload", async () => {
  const text = '\uFEFF \n data: {"text":"Привет 🧪"}\n\n';
  const { response } = chunked(text);
  const ac = new AbortController();
  const remove = vi.spyOn(ac.signal, "removeEventListener");
  const selected = await selectResponseFormat(response, ac.signal);
  expect(new Uint8Array(await selected.response.arrayBuffer())).toEqual(
    bytes(text),
  );
  expect(response.body!.locked).toBe(false);
  expect(remove).toHaveBeenCalledOnce();
});
it("read failure during detection releases the reader/listener", async () => {
  const response = new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(bytes("da"));
      },
      pull(c) {
        c.error(Error("fixture read failed"));
      },
    }),
  );
  const ac = new AbortController();
  const remove = vi.spyOn(ac.signal, "removeEventListener");
  await expect(selectResponseFormat(response, ac.signal)).rejects.toThrow(
    "fixture read failed",
  );
  await Promise.resolve();
  expect(response.body!.locked).toBe(false);
  expect(remove).toHaveBeenCalledOnce();
});
it("abort after selection cancels a waiting replay read without emitting late bytes", async () => {
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(bytes("data: {}\n\n"));
      },
      pull() {
        return new Promise(() => {});
      },
      cancel,
    }),
  );
  const ac = new AbortController();
  const remove = vi.spyOn(ac.signal, "removeEventListener");
  const selected = await selectResponseFormat(response, ac.signal);
  const reading = selected.response.text();
  await Promise.resolve();
  ac.abort();
  await expect(reading).rejects.toMatchObject({ name: "AbortError" });
  expect(cancel).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledOnce();
  expect(response.body!.locked).toBe(false);
});
