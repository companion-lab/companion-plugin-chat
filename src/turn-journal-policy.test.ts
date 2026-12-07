import { expect, it, vi } from "vitest";
import { sanitize, stripAttachmentsForPersist } from "./chat-history";
import { boundedText, sanitizeTurnRecord } from "./turn-journal";
import { historyContextNote } from "./net/protocol";
import { buildWire } from "./context";
const ipc = vi.hoisted(() => vi.fn());
vi.mock("./tauri", () => ({ tauriInvoke: ipc }));
import { execMcpCall } from "./net/tools";
it("omits all tool payloads including legacy credential/media content from persistence and context", () => {
  const raw = {
    tools: [
      {
        id: 1,
        tool: "SECRET_NAME",
        args: { token: "SECRET_TOKEN", image: "MEDIA_BYTES" },
        result: "PRIVATE_RESULT",
        resultReceived: true,
      },
    ],
    request: "LEGACY_DUPLICATE",
    clarifications: ["LEGACY_SECRET"],
  };
  const loaded = sanitize([
    {
      role: "assistant",
      text: "",
      completion: "interrupted",
      turnId: "t",
      turnRecord: raw,
    },
  ]);
  for (const value of [
    loaded,
    stripAttachmentsForPersist(loaded),
    buildWire(loaded),
  ]) {
    const text = JSON.stringify(value);
    for (const secret of [
      "SECRET_NAME",
      "SECRET_TOKEN",
      "MEDIA_BYTES",
      "PRIVATE_RESULT",
      "LEGACY_DUPLICATE",
      "LEGACY_SECRET",
    ])
      expect(text).not.toContain(secret);
  }
  expect(loaded[0].turnRecord).toEqual({
    tools: [{ id: 1, resultReceived: true }],
    toolContentRetained: false,
  });
});
it("bounds receipts, escaped pending partial and aggregated historical context", () => {
  const tools = Array.from({ length: 500 }, (_, id) => ({
    id: id + 1,
    resultReceived: false,
    args: "x".repeat(20000),
  }));
  expect(sanitizeTurnRecord({ tools })?.tools).toHaveLength(16);
  expect(sanitizeTurnRecord({ tools })?.observationsOmitted).toBe(true);
  const text = "😀\u0000".repeat(10000);
  const partial = stripAttachmentsForPersist([
    { role: "assistant", text, pending: true },
  ])[0];
  expect(
    new TextEncoder().encode(JSON.stringify(partial.text)).length,
  ).toBeLessThanOrEqual(4096);
  expect(partial.pendingTruncated).toBe(true);
  expect(partial.text).toBe(boundedText(text, 4096));
  const note = historyContextNote(
    Array.from({ length: 100 }, () => ({
      role: "user" as const,
      content: text,
      historyContext: true,
    })),
  );
  expect(new TextEncoder().encode(note).length).toBeLessThanOrEqual(8192);
  expect(note).toContain('"omitted":true');
});
it("fails closed before dispatch on journal error without leaking storage error", async () => {
  ipc.mockReset().mockResolvedValue("payload");
  await expect(
    execMcpCall("fixture__read", {}, undefined, undefined, () => {
      throw Error("PRIVATE_PATH");
    }),
  ).rejects.toMatchObject({ name: "JournalPersistenceError" });
  expect(ipc).not.toHaveBeenCalled();
});
it("after-result persistence failure stops once and is not converted into a tool error or retried", async () => {
  ipc.mockReset().mockResolvedValue("PRIVATE_RESULT");
  const observed: any[] = [];
  await expect(
    execMcpCall(
      "fixture__read",
      { token: "PRIVATE_TOKEN" },
      undefined,
      undefined,
      (e) => {
        observed.push(e);
        if (e.resultReceived) throw Error("PRIVATE_PATH");
      },
    ),
  ).rejects.toMatchObject({
    name: "JournalPersistenceError",
    message: expect.not.stringContaining("PRIVATE_PATH"),
  });
  expect(ipc).toHaveBeenCalledOnce();
  expect(observed.map((e) => e.resultReceived)).toEqual([false, true]);
  expect(JSON.stringify(observed)).not.toContain("PRIVATE");
});
it("cancellation while waiting for the durable intent cannot dispatch", async () => {
  ipc.mockReset();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const abort = new AbortController();
  const task = execMcpCall(
    "fixture__read",
    {},
    abort.signal,
    undefined,
    () => gate,
  );
  abort.abort();
  release();
  await expect(task).rejects.toMatchObject({ name: "AbortError" });
  expect(ipc).not.toHaveBeenCalled();
});
it("legacy String and IPC error semantics remain and rejection is not receipt", async () => {
  ipc
    .mockReset()
    .mockResolvedValueOnce("legacy value")
    .mockRejectedValueOnce(Error("synthetic transport"));
  const observe = vi.fn();
  expect(
    await execMcpCall("fixture__read", {}, undefined, undefined, observe),
  ).toBe("legacy value");
  expect(observe.mock.calls.map((x) => x[0].resultReceived)).toEqual([
    false,
    true,
  ]);
  observe.mockClear();
  expect(
    await execMcpCall("fixture__read", {}, undefined, undefined, observe),
  ).toBe("error: synthetic transport");
  expect(observe.mock.calls.map((x) => x[0].resultReceived)).toEqual([false]);
});

it("bounds each complete dialogue JSON entry including role/key overhead", () => {
  const input = [
    {
      role: "user" as const,
      text: "😀\u0000".repeat(800),
      turnId: "size",
      contextOnly: true,
    },
    {
      role: "assistant" as const,
      text: "",
      completion: "interrupted" as const,
      turnId: "size",
      turnRecord: { tools: [], toolContentRetained: false as const },
    },
  ];
  const message = buildWire(input).find((x) => x.historyContext)!;
  const payload = JSON.parse(
    String(message.content).split("\n").slice(1).join("\n"),
  );
  expect(payload.dialogue).toHaveLength(1);
  expect(
    new TextEncoder().encode(JSON.stringify(payload.dialogue[0])).length,
  ).toBeLessThanOrEqual(512);
  expect(payload.dialogueMayBeIncomplete).toBe(true);
});
it("includes omission flag width in the aggregate UTF8 bound at exact-size edges", () => {
  for (let size = 7900; size <= 8200; size++) {
    const note = historyContextNote([
      { role: "user", content: "x".repeat(size), historyContext: true },
    ]);
    expect(new TextEncoder().encode(note).length).toBeLessThanOrEqual(8192);
  }
});
it("marks malformed persisted receipts as omitted rather than implying no observations", () => {
  const recovered = sanitizeTurnRecord({
    tools: [
      { id: -1, resultReceived: true },
      { id: 2, resultReceived: "unknown" },
    ],
  });
  expect(recovered).toEqual({
    tools: [],
    toolContentRetained: false,
    observationsOmitted: true,
  });
});
