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
function response(tool = false): Response {
  return new Response(
    JSON.stringify({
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
            : {
                content: "Completed synthetic read",
                reasoning_content: "Synthetic reasoning",
              },
        },
      ],
    }),
    {
      headers: { "content-type": "application/json" },
    },
  );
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
    return response(tool);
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

const interleavings: Array<{
  stage: "intent" | "receipt";
  outcome: "ack" | "reject" | "stop-success" | "stop-reject";
}> = [
  { stage: "intent", outcome: "ack" },
  { stage: "intent", outcome: "reject" },
  { stage: "receipt", outcome: "ack" },
  { stage: "receipt", outcome: "stop-success" },
  { stage: "receipt", outcome: "stop-reject" },
];
it.each(interleavings)(
  "checkpoint due during $stage barrier then $outcome keeps journal ownership",
  async ({ stage, outcome }) => {
    vi.useFakeTimers();
    let checkpoint: (() => void) | undefined;
    const timeout = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", (fn: any, delay: any, ...args: any[]) => {
      if (delay === 1000) checkpoint = fn;
      return timeout(fn, delay, ...args);
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    m.set.mockImplementation(async (key: string, value: any) => {
      if (
        !held &&
        key.startsWith("chatSession:") &&
        pendingReceipt(value) === (stage === "receipt")
      ) {
        held = true;
        await gate;
        if (outcome === "reject" || outcome === "stop-reject")
          throw Error("Synthetic barrier rejection");
      }
      disk.set(key, structuredClone(value));
    });
    m.fetch.mockImplementation(async () => {
      const tool = m.calls++ === 0;
      if (tool) {
        const raw = await response(true).json();
        raw.choices[0].message.content = "Interim actual partial";
        return new Response(JSON.stringify(raw), {
          headers: { "Content-Type": "application/json" },
        });
      }
      return response();
    });
    await mount();
    await send();
    await act(async () => {
      await vi.waitFor(() => expect(held).toBe(true));
    });
    const before = structuredClone(getChatHistory());
    const writes = m.set.mock.calls.length;
    await act(async () => {
      checkpoint?.();
      await vi.advanceTimersByTimeAsync(2500);
    });
    const waitingHistory = structuredClone(getChatHistory());
    const waitingWrites = m.set.mock.calls.length;
    const waitingIpc = m.ipc.mock.calls.length;
    const waitingHttp = m.fetch.mock.calls.length;
    const stop = outcome.startsWith("stop");
    if (stop) await act(async () => m.input.onStop());
    if (stop) {
      await act(async () => m.input.onChange("New genuine goal"));
      await act(async () => {
        m.input.onSend();
      });
    }
    await act(async () => release());
    await idle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
      await flushChatHistorySave();
    });
    expect(checkpoint).toBeTypeOf("function");
    expect(before.find((x) => x.pending)?.text).toBe("Interim actual partial");
    expect(waitingHistory).toEqual(before);
    expect(waitingWrites).toBe(writes);
    expect(waitingIpc).toBe(stage === "intent" ? 0 : 1);
    expect(waitingHttp).toBe(1);
    expect(m.ipc).toHaveBeenCalledTimes(
      stage === "intent" && outcome === "reject" ? 0 : 1,
    );
    expect(m.fetch).toHaveBeenCalledTimes(outcome === "reject" ? 1 : 2);
    if (stop) {
      const terminal = getChatHistory().find(
        (x) => x.completion && !x.pending,
      )!;
      expect(terminal.turnRecord?.tools[0].resultReceived).toBe(false);
      expect(persisted().find((x: any) => x.completion && !x.pending)).toEqual(
        terminal,
      );
      expect(getChatHistory().slice(-1)[0].text).toBe(
        "Completed synthetic read",
      );
    } else if (outcome === "reject")
      expect(getChatHistory().slice(-1)[0].completion).toBe("failed");
    else
      expect(getChatHistory().slice(-1)[0].text).toBe(
        "Completed synthetic read",
      );
  },
);

it("an in-flight ordinary save cannot overwrite a subsequently staged intent barrier", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const push = (delta: any) =>
    controller.enqueue(
      encoder.encode(
        "data: " + JSON.stringify({ choices: [{ index: 0, delta }] }) + "\n\n",
      ),
    );
  m.fetch.mockImplementation(async () => {
    if (m.calls++ === 0)
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            controller = c;
            push({ content: "Interim actual partial" });
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    return response();
  });
  m.set.mockImplementation(async (key: string, value: any) => {
    if (
      !held &&
      key.startsWith("chatSession:") &&
      value.some(
        (x: any) =>
          x.pending &&
          x.text === "Interim actual partial" &&
          !x.turnRecord?.tools?.length,
      )
    ) {
      held = true;
      await gate;
    }
    disk.set(key, structuredClone(value));
  });
  await mount();
  await send();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  await act(async () => {
    push({
      tool_calls: [
        {
          index: 0,
          id: "one",
          type: "function",
          function: { name: "fixture__read", arguments: "{}" },
        },
      ],
    });
    controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    controller.close();
  });
  const staged = structuredClone(getChatHistory());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2500);
  });
  const waiting = structuredClone(getChatHistory());
  const ipcBefore = m.ipc.mock.calls.length;
  await act(async () => {
    release();
    await flushChatHistorySave();
  });
  await idle();
  await act(async () => {
    await flushChatHistorySave();
  });
  expect(held).toBe(true);
  expect(
    staged.find((x) => x.pending)?.turnRecord?.tools[0].resultReceived,
  ).toBe(false);
  expect(waiting).toEqual(staged);
  expect(ipcBefore).toBe(0);
  expect(m.ipc).toHaveBeenCalledOnce();
  expect(m.fetch).toHaveBeenCalledTimes(2);
  expect(getChatHistory().slice(-1)[0].text).toBe("Completed synthetic read");
});
