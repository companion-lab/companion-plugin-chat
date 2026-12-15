// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  beforeAll,
  beforeEach,
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { ProviderKind } from "./net/types";
const m = vi.hoisted(() => ({
  input: null as any,
  fetch: vi.fn(),
  ipc: vi.fn(),
  emit: vi.fn(),
  set: vi.fn(),
  calls: 0,
  provider: "openai" as string,
  api: null as any,
  liveApi: { url: "", key: "", model: "gemini-4-live", voice: "Aoede" },
  persona: { companionName: "", userName: "", promptAppend: "" },
  frontend: vi.fn(),
}));
vi.mock("./ChatInput", () => ({
  ChatInput: (props: any) => {
    m.input = props;
    return null;
  },
}));
vi.mock("./net/fetch", async (original) => ({
  ...(await original<any>()),
  doFetch: m.fetch,
}));
vi.mock("./net/memory", () => ({ fetchMemoryContext: async () => "" }));
vi.mock("./settings", () => ({
  getApiSettings: () => m.api,
  getLiveApiSettings: () => m.liveApi,
  getPersonaSettings: () => m.persona,
  subscribeChatSettings: () => () => {},
}));
vi.mock("./tauri", () => ({
  tauriInvoke: m.ipc,
  tauriEmit: async () => {},
  tauriListen: async () => () => {},
  globalShortcutRegister: async () => {},
  globalShortcutUnregister: async () => {},
}));
vi.mock("./net/tools", async (original) => ({
  ...(await original<any>()),
  fetchMcpTools: async () => [
    {
      qualified: "fixture__read",
      name: "read",
      description: "Synthetic read",
      schema: { type: "object" },
    },
  ],
}));
import { conversationEntries } from "./context";
import { ChatPanel } from "./ChatPanel";
import {
  initChatHistory,
  getChatHistory,
  getSessions,
  getActiveSessionId,
  deleteChatSession,
  flushChatHistorySave,
  setHistorySnapshot,
} from "./chat-history";
const disk = new Map<string, any>();
const ctx: any = {
  storage: {
    get: async (key: string) => disk.get(key),
    set: m.set,
    remove: async (key: string) => {
      disk.delete(key);
    },
  },
  events: { emit: m.emit },
  log: { info: vi.fn(), warn: vi.fn() },
  avatar: { setViseme: vi.fn() },
  services: {
    tts: () => ({
      createStream: () => ({ push: vi.fn(), stop: vi.fn(), flush: vi.fn() }),
      stop: vi.fn(),
    }),
    stt: () => null,
  },
  ui: { ConfirmModal: () => null },
};
let root: Root, el: HTMLDivElement;
const persisted = () => disk.get("chatSession:" + getActiveSessionId()) ?? [];
const pendingReceipt = (value: any[]) =>
  value.find((x) => x.pending)?.turnRecord?.tools?.[0]?.resultReceived;
function response(kind: ProviderKind, tool = false): Response {
  const text = "Completed synthetic read";
  const raw =
    kind === "openai"
      ? {
          choices: [
            {
              message: tool
                ? {
                    content: "",
                    tool_calls: [
                      {
                        id: "one",
                        type: "function",
                        function: {
                          name: "fixture__read",
                          arguments: '{"item":"cube"}',
                        },
                      },
                    ],
                  }
                : { content: text, reasoning_content: "Synthetic reasoning" },
            },
          ],
        }
      : kind === "anthropic"
        ? {
            content: tool
              ? [
                  {
                    type: "tool_use",
                    id: "one",
                    name: "fixture__read",
                    input: { item: "cube" },
                  },
                ]
              : [{ type: "text", text }],
          }
        : {
            candidates: [
              {
                content: {
                  parts: tool
                    ? [
                        {
                          functionCall: {
                            name: "fixture__read",
                            args: { item: "cube" },
                          },
                        },
                      ]
                    : [{ text }],
                },
              },
            ],
          };
  return new Response(JSON.stringify(raw), {
    headers: { "content-type": "application/json" },
  });
}
async function send() {
  await act(async () => {
    m.input.onChange("Read synthetic cube");
  });
  await act(async () => {
    m.input.onSend();
  });
}
async function idle() {
  await act(async () => {});
}
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  m.set.mockImplementation(async (key, value) => {
    disk.set(key, structuredClone(value));
  });
  initChatHistory(ctx);
  await new Promise((resolve) => setTimeout(resolve, 0));
});
beforeEach(async () => {
  m.set.mockReset().mockImplementation(async (key, value) => {
    disk.set(key, structuredClone(value));
  });
  await act(async () => {
    await flushChatHistorySave();
  });
  for (const session of getSessions()) deleteChatSession(session.id);
  await act(async () => {
    await flushChatHistorySave();
  });
  disk.clear();
  m.calls = 0;
  m.provider = "openai";
  m.emit.mockClear();
  m.frontend.mockReset();
  m.fetch.mockReset().mockImplementation(async () => {
    const tool = m.calls++ === 0;
    if (!tool) expect(pendingReceipt(persisted())).toBe(true);
    return response(m.provider as ProviderKind, tool);
  });
  m.ipc.mockReset().mockImplementation(async (method: string) => {
    expect(method).toBe("plugin_call");
    expect(pendingReceipt(persisted())).toBe(false);
    return "synthetic result";
  });
  (globalThis as any).__companion_host__ = {};
  vi.stubGlobal("requestAnimationFrame", (fn: any) => setTimeout(fn, 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  await act(async () => {
    await flushChatHistorySave();
  });
  el.remove();
  delete (globalThis as any).__companion_host__;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function mount() {
  m.api = {
    provider: m.provider,
    url: "http://fixture.invalid",
    key: "",
    model: "fixture",
    contextWindow: 36864,
    autoCompact: false,
  };
  await act(async () => root.render(<ChatPanel ctx={ctx} />));
}
const providers: Array<{ kind: ProviderKind }> = [
  { kind: "openai" },
  { kind: "anthropic" },
  { kind: "gemini" },
];
describe.each(providers)("$kind mounted real dispatch", ({ kind }) => {
  it("persists intent before backend and receipt before next HTTP, preserving normal completion", async () => {
    m.provider = kind;
    await act(async () =>
      setHistorySnapshot([
        {
          role: "user",
          text: "Cancelled historical read",
          turnId: "history",
          contextOnly: true,
        },
        {
          role: "assistant",
          text: "Which item?",
          turnId: "history",
          contextOnly: true,
        },
        {
          role: "user",
          text: "blue-box",
          turnId: "history",
          contextOnly: true,
        },
        {
          role: "assistant",
          text: "",
          completion: "interrupted",
          turnId: "history",
          turnRecord: {
            tools: [{ id: 99, resultReceived: false }],
            toolContentRetained: false,
          },
        },
      ]),
    );
    const fetch = m.fetch.getMockImplementation()!;
    m.fetch.mockImplementation(async (url, request) => {
      const body = JSON.parse(request.body);
      expect(JSON.stringify(body)).toContain("blue-box");
      const active =
        kind === "openai"
          ? body.messages.filter((x: any) => x.role !== "system")
          : kind === "anthropic"
            ? body.messages
            : body.contents;
      expect(JSON.stringify(active)).not.toContain("Cancelled historical read");
      expect(JSON.stringify(active)).toContain("Read synthetic cube");
      return fetch(url, request);
    });
    await mount();
    expect(m.fetch).not.toHaveBeenCalled();
    expect(m.ipc).not.toHaveBeenCalled();
    await send();
    await idle();
    await act(async () => {
      await flushChatHistorySave();
    });
    expect(m.ipc).toHaveBeenCalledOnce();
    expect(m.fetch).toHaveBeenCalledTimes(2);
    expect(
      getChatHistory()
        .slice(-2)
        .map((x) => x.text),
    ).toEqual(["Read synthetic cube", "Completed synthetic read"]);
    expect(getChatHistory().slice(-1)[0]?.completion).toBeUndefined();
    if (kind === "openai")
      expect(getChatHistory().slice(-1)[0]?.reasoning).toBe(
        "Synthetic reasoning",
      );
    expect(
      m.emit.mock.calls.filter((x) => x[1]?.role === "assistant"),
    ).toHaveLength(1);
    expect(persisted().some((x: any) => x.pending)).toBe(false);
  });
});
it("real frontend dispatch also observes both durable barriers without backend IPC", async () => {
  m.frontend.mockImplementation(async () => {
    expect(pendingReceipt(persisted())).toBe(false);
    return { value: "synthetic" };
  });
  (globalThis as any).__companion_host__ = {
    tools: { get: () => new Map([["fixture__read", { execute: m.frontend }]]) },
  };
  await mount();
  await send();
  await idle();
  expect(m.frontend).toHaveBeenCalledOnce();
  expect(m.ipc).not.toHaveBeenCalled();
  expect(m.fetch).toHaveBeenCalledTimes(2);
});
const barrierFailures: Array<{ stage: "intent" | "receipt" }> = [
  { stage: "intent" },
  { stage: "receipt" },
];
it.each(barrierFailures)(
  "$stage persistence rejection stops without dispatch/retry or fake receipt",
  async ({ stage }) => {
    let failed = false;
    m.set.mockImplementation(async (key: string, value: any) => {
      const receipt = key.startsWith("chatSession:")
        ? pendingReceipt(value)
        : undefined;
      if (!failed && receipt === (stage === "receipt")) {
        failed = true;
        throw Error("Synthetic private storage failure");
      }
      disk.set(key, structuredClone(value));
    });
    await mount();
    await send();
    await idle();
    await act(async () => {
      await flushChatHistorySave();
    });
    expect(failed).toBe(true);
    expect(m.ipc).toHaveBeenCalledTimes(stage === "intent" ? 0 : 1);
    expect(m.fetch).toHaveBeenCalledOnce();
    expect(m.input.sending).toBe(false);
    expect(getChatHistory().slice(-1)[0]?.completion).toBe("failed");
    expect(
      getChatHistory()
        .slice(-1)[0]
        ?.turnRecord?.tools.some((x) => x.resultReceived),
    ).toBeFalsy();
    expect(
      persisted()
        .slice(-1)[0]
        ?.turnRecord?.tools.some((x: any) => x.resultReceived),
    ).toBeFalsy();
    expect(
      m.emit.mock.calls.filter((x) => x[1]?.role === "assistant"),
    ).toHaveLength(0);
    expect(el.textContent).not.toContain("Synthetic private storage failure");
  },
);
const cancellations: Array<{ stage: "intent" | "operation" | "receipt" }> = [
  { stage: "intent" },
  { stage: "operation" },
  { stage: "receipt" },
];
it.each(cancellations)(
  "Stop during $stage cannot resume execution or contaminate a later turn",
  async ({ stage }) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waiting = false;
    if (stage === "operation")
      m.ipc.mockImplementationOnce(async () => {
        waiting = true;
        await gate;
        return "late response";
      });
    else
      m.set.mockImplementation(async (key: string, value: any) => {
        if (
          !waiting &&
          key.startsWith("chatSession:") &&
          pendingReceipt(value) === (stage === "receipt")
        ) {
          waiting = true;
          await gate;
        }
        disk.set(key, structuredClone(value));
      });
    await mount();
    await send();
    await act(async () => {
      await vi.waitFor(() => expect(waiting).toBe(true));
    });
    await act(async () => m.input.onStop());
    m.fetch.mockImplementationOnce(async () => response("openai"));
    await act(async () => m.input.onChange("New genuine goal"));
    await act(async () => {
      m.input.onSend();
    });
    await idle();
    await act(async () => release());
    await idle();
    await act(async () => {
      await flushChatHistorySave();
    });
    expect(m.fetch).toHaveBeenCalledTimes(2);
    expect(m.ipc).toHaveBeenCalledTimes(stage === "intent" ? 0 : 1);
    expect(m.input.sending).toBe(false);
    expect(getChatHistory().filter((x) => x.completion)).toMatchObject([
      { completion: "interrupted", text: "" },
    ]);
    expect(
      getChatHistory()
        .slice(-2)
        .map((x) => x.text),
    ).toEqual(["New genuine goal", "Completed synthetic read"]);
    expect(
      m.emit.mock.calls.filter((x) => x[1]?.role === "assistant"),
    ).toHaveLength(1);
  },
);

const backendOutcomes: Array<{
  name: string;
  reject: boolean;
  output: string;
}> = [
  { name: "success-like string", reject: false, output: "success: synthetic" },
  {
    name: "error-like fulfilled string",
    reject: false,
    output: "error: synthetic tool result",
  },
  {
    name: "transport rejection",
    reject: true,
    output: "synthetic transport failure",
  },
];
it.each(backendOutcomes)(
  "$name retains legacy contract without equating receipt to success",
  async ({ reject, output }) => {
    m.ipc.mockImplementationOnce(async () => {
      expect(pendingReceipt(persisted())).toBe(false);
      if (reject) throw Error(output);
      return output;
    });
    let request = 0;
    m.fetch.mockImplementation(async (_url, init) => {
      if (request++ === 0) return response("openai", true);
      expect(pendingReceipt(persisted())).toBe(!reject);
      expect(init.body).toContain(output);
      return response("openai");
    });
    await mount();
    await send();
    await idle();
    expect(m.ipc).toHaveBeenCalledOnce();
    expect(m.fetch).toHaveBeenCalledTimes(2);
    expect(getChatHistory().slice(-1)[0]?.completion).toBeUndefined();
  },
);
it("tool phase expires while the durable intent is pending, with zero late dispatch", async () => {
  await mount();
  vi.useFakeTimers();
  let release!: () => void,
    waiting = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  m.set.mockImplementation(async (key: string, value: any) => {
    if (
      !waiting &&
      key.startsWith("chatSession:") &&
      pendingReceipt(value) === false
    ) {
      waiting = true;
      await gate;
    }
    disk.set(key, structuredClone(value));
  });
  await send();
  await act(async () => {
    await vi.waitFor(() => expect(waiting).toBe(true));
    await vi.advanceTimersByTimeAsync(300_001);
  });
  expect(m.input.sending).toBe(false);
  expect(getChatHistory().slice(-1)[0]?.completion).toBe("failed");
  expect(el.textContent).toContain("tool operation");
  expect(el.textContent).toContain("backend work may continue");
  await act(async () => {
    release();
  });
  await idle();
  await act(async () => {
    await flushChatHistorySave();
  });
  expect(m.ipc).not.toHaveBeenCalled();
  expect(m.fetch).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
  await act(async () => {
    await flushChatHistorySave();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(vi.getTimerCount()).toBe(0);
});
it("an in-flight durable save cannot resurrect an actively deleted session", async () => {
  let release!: () => void,
    waiting = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  m.set.mockImplementation(async (key: string, value: any) => {
    if (
      !waiting &&
      key.startsWith("chatSession:") &&
      pendingReceipt(value) === false
    ) {
      waiting = true;
      await gate;
    }
    disk.set(key, structuredClone(value));
  });
  await mount();
  await send();
  await act(async () => {
    await vi.waitFor(() => expect(waiting).toBe(true));
  });
  const deleted = getActiveSessionId()!;
  await act(async () => deleteChatSession(deleted));
  // The actual panel's store subscription retires the old owner too.
  await idle();
  await act(async () => {
    release();
  });
  await idle();
  await act(async () => {
    await flushChatHistorySave();
  });
  expect(getSessions().some((x) => x.id === deleted)).toBe(false);
  expect(disk.has("chatSession:" + deleted)).toBe(false);
  expect(
    (disk.get("chatSessions") ?? []).some((x: any) => x.id === deleted),
  ).toBe(false);
  expect(m.ipc).not.toHaveBeenCalled();
  expect(getChatHistory()).toEqual([]);
});

const receiptOrderings: Array<{
  name: string;
  outcome: "acknowledged" | "success" | "failure" | "partial-failure";
  nextBeforeRelease: boolean;
  timeout?: boolean;
}> = [
  {
    name: "tool deadline before receipt rejection",
    outcome: "failure",
    nextBeforeRelease: true,
    timeout: true,
  },
  {
    name: "acknowledged before Stop",
    outcome: "acknowledged",
    nextBeforeRelease: false,
  },
  {
    name: "Stop before later success",
    outcome: "success",
    nextBeforeRelease: true,
  },
  {
    name: "Stop then rejection then next goal",
    outcome: "failure",
    nextBeforeRelease: false,
  },
  {
    name: "Stop then next goal before rejection",
    outcome: "failure",
    nextBeforeRelease: true,
  },
  {
    name: "Stop before index rejection after transcript write",
    outcome: "partial-failure",
    nextBeforeRelease: true,
  },
];
it.each(receiptOrderings)(
  "$name retains only acknowledged receipts through cold reload",
  async ({ outcome, nextBeforeRelease, timeout }) => {
    if (timeout) vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waiting = false,
      transcriptWritten = false;
    m.set.mockImplementation(async (key: string, value: any) => {
      const receipt =
        key.startsWith("chatSession:") && pendingReceipt(value) === true;
      if (
        !waiting &&
        ((outcome === "partial-failure" &&
          transcriptWritten &&
          key === "chatSessions") ||
          (outcome !== "partial-failure" && receipt))
      ) {
        waiting = true;
        if (outcome !== "acknowledged") await gate;
        if (outcome === "failure" || outcome === "partial-failure")
          throw Error("Synthetic receipt rejection");
      }
      disk.set(key, structuredClone(value));
      if (receipt) transcriptWritten = true;
    });
    let next = false;
    m.fetch.mockImplementation(async () => {
      m.calls++;
      if (m.calls === 1) return response("openai", true);
      if (!next) return new Promise<Response>(() => {}); // acknowledged old continuation held at HTTP
      return response("openai");
    });
    await mount();
    await send();
    await act(async () => {
      await vi.waitFor(() => expect(waiting).toBe(true));
    });
    if (outcome === "acknowledged")
      await act(async () => {
        await vi.waitFor(() => expect(m.calls).toBe(2));
      });
    if (timeout)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300_001);
      });
    else await act(async () => m.input.onStop());
    const confirmed = outcome === "acknowledged";
    const terminal = () =>
      getChatHistory().find((x) => x.completion && !x.pending)!;
    const savedTerminal = structuredClone(terminal());
    const sendNext = async () => {
      next = true;
      await act(async () => m.input.onChange("New genuine goal"));
      await act(async () => {
        m.input.onSend();
      });
      await idle();
    };
    if (nextBeforeRelease) await sendNext();
    await act(async () => release());
    await idle();
    if (!nextBeforeRelease) await sendNext();
    await act(async () => {
      await flushChatHistorySave();
    });
    expect(savedTerminal.turnRecord?.tools[0]?.resultReceived).toBe(confirmed);
    expect(terminal()).toEqual(savedTerminal);
    expect(persisted().find((x: any) => x.completion && !x.pending)).toEqual(
      savedTerminal,
    );
    expect(m.ipc).toHaveBeenCalledOnce();
    expect(m.fetch).toHaveBeenCalledTimes(confirmed ? 3 : 2);
    const wire = JSON.parse(String(m.fetch.mock.calls.slice(-1)[0]?.[1]?.body));
    const historical = wire.messages
      .filter((x: any) => x.role === "system")
      .map((x: any) => x.content)
      .join("\n");
    expect(historical).toContain("resultReceived");
    expect(historical).toContain(
      JSON.stringify({ resultReceived: confirmed })
        .slice(1, -1)
        .replace(/"/g, '\\\"'),
    );
    expect(wire.messages.slice(-1)[0].content).toContain("New genuine goal");
    expect(getChatHistory().slice(-1)[0].text).toBe("Completed synthetic read");
    expect(
      m.emit.mock.calls.filter((x) => x[1]?.role === "assistant"),
    ).toHaveLength(1);
    expect(
      ctx.avatar.setViseme.mock.calls.every((x: any[]) => x[0] === "neutral"),
    ).toBe(true);
    const snapshot = structuredClone(getChatHistory());
    vi.resetModules();
    const cold = await import("./chat-history");
    cold.initChatHistory(ctx);
    await vi.waitFor(() =>
      expect(cold.getChatHistory().length).toBe(snapshot.length),
    );
    expect(cold.getChatHistory()).toEqual(snapshot);
    expect(conversationEntries(cold.getChatHistory())).toEqual(
      conversationEntries(snapshot),
    );
    expect(m.ipc).toHaveBeenCalledOnce();
    expect(m.fetch).toHaveBeenCalledTimes(confirmed ? 3 : 2);
  },
);
