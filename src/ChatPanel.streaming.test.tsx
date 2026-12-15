// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeAll, beforeEach, afterEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({
  confirm: null as any,
  input: null as any,
  call: null as any,
  renders: [] as Array<{ text: string; streaming?: boolean }>,
  settings: null as any,
  liveApi: { url: "", key: "", model: "gemini-4-live", voice: "Aoede" },
  reply: null as any,
  providerChanged: null as any,
  normalize: vi.fn((text: string) => text.replace("[tag]", "formatted")),
  set: vi.fn(),
  emit: vi.fn(),
  push: vi.fn(),
  clipboard: vi.fn(),
}));
vi.mock("./ChatInput", () => ({
  ChatInput: (props: any) => {
    m.input = props;
    return null;
  },
}));
vi.mock("./net/memory", () => ({ fetchMemoryContext: async () => "" }));
vi.mock("./settings", () => ({
  getApiSettings: () => m.settings,
  getLiveApiSettings: () => m.liveApi,
  getPersonaSettings: () => persona,
  subscribeChatSettings: () => () => {},
}));
vi.mock("./tauri", () => ({
  tauriInvoke: async () => undefined,
  tauriEmit: async () => {},
  tauriListen: async () => () => {},
  globalShortcutRegister: async () => {},
  globalShortcutUnregister: async () => {},
}));
vi.mock("./net/ws", () => ({
  RouterClient: class {
    chat(wire: any, h: any) {
      return new Promise<void>((resolve) => {
        m.call = { wire, h, resolve };
      });
    }
    cancel() {
      m.call?.resolve();
      return { backendMayContinue: true };
    }
  },
}));
// Instrument the real render body, retaining the module's actual memo wrapper
// when present. This does not install a fake memoized bubble or count DOM diffs.
vi.mock("./MessageBubble", async (original) => {
  const actual = await original<any>();
  const component = actual.MessageBubble;
  const instrument = (render: any) =>
    function RenderMeasured(props: any) {
      m.renders.push({ text: props.text, streaming: props.streaming });
      return render(props);
    };
  if (typeof component === "function")
    return { ...actual, MessageBubble: instrument(component) };
  component.type = instrument(component.type);
  return actual;
});
import { ChatPanel } from "./ChatPanel";
import {
  initChatHistory,
  getChatHistory,
  setHistorySnapshot,
  flushChatHistorySave,
  getSessions,
  deleteChatSession,
  getActiveSessionId,
  subscribeChatHistory,
  subscribeSessions,
} from "./chat-history";
const persona = { companionName: "", userName: "", promptAppend: "" };
const disk = new Map<string, any>();
const tts = {
  normalizeVoiceTags: m.normalize,
  createStream: () => ({ push: m.push, stop: () => {}, flush: () => {} }),
  stop: () => {},
};
const ctx: any = {
  storage: {
    get: async (k: string) => disk.get(k),
    set: m.set,
    remove: async (k: string) => {
      disk.delete(k);
    },
  },
  events: { emit: m.emit },
  log: { info: vi.fn(), warn: vi.fn() },
  avatar: { setViseme: vi.fn() },
  services: {
    tts: () => tts,
    stt: () => null,
    onProvidersChanged: (f: any) => {
      m.providerChanged = f;
      return () => {
        m.providerChanged = null;
      };
    },
  },
  ui: {
    ConfirmModal: (props: any) => {
      m.confirm = props;
      return null;
    },
  },
};
let root: Root, el: HTMLDivElement;
const saved = () => disk.get("chatSession:" + getActiveSessionId()) ?? [];
const historical = () =>
  m.renders.filter((x) => x.text.startsWith("Historical"));
const projections = () =>
  m.normalize.mock.calls.filter((x) => x[0].startsWith("Historical"));
const seed = () =>
  Array.from({ length: 96 }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    text: `Historical ${i} [tag]`,
    ...(i % 12 === 0
      ? {
          attachments: [
            {
              name: "synthetic.png",
              mime: "image/png",
              size: 1,
              dataBase64: "AA==",
            },
          ],
        }
      : {}),
  }));
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  m.set.mockImplementation(async (k: string, v: any) => {
    disk.set(k, structuredClone(v));
  });
  initChatHistory(ctx);
  await new Promise((r) => setTimeout(r, 0));
});
beforeEach(async () => {
  await flushChatHistorySave();
  for (const s of getSessions()) deleteChatSession(s.id);
  await flushChatHistorySave();
  disk.clear();
  m.set.mockReset().mockImplementation(async (k: string, v: any) => {
    disk.set(k, structuredClone(v));
  });
  m.emit.mockClear();
  m.push.mockClear();
  m.renders = [];
  m.normalize
    .mockReset()
    .mockImplementation((text: string) => text.replace("[tag]", "formatted"));
  m.reply = null;
  m.call = null;
  m.settings = {
    provider: "openai",
    url: "http://fixture.invalid",
    key: "",
    model: "synthetic",
    autoCompact: false,
    contextWindow: 36864,
  };
  (globalThis as any).__companion_host__ = { reply: { get: () => m.reply } };
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (f: any) => setTimeout(f, 16));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("navigator", {
    clipboard: { writeText: m.clipboard.mockResolvedValue(undefined) },
  });
  el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
    await flushChatHistorySave();
  });
  el.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (globalThis as any).__companion_host__;
});
async function mount(history = seed()) {
  await act(async () => setHistorySnapshot(history));
  await act(async () => root.render(<ChatPanel ctx={ctx} />));
}
async function send(text = "Genuine streaming goal") {
  await act(async () => m.input.onChange(text));
  await act(async () => {
    m.input.onSend();
  });
}
async function frame(token: string) {
  await act(async () => {
    m.call.h.onToken(token);
    m.call.h.onThinking?.("reason");
    await vi.advanceTimersByTimeAsync(100);
  });
}
it("measures the identical 96-message continuous stream without losing frames or final text", async () => {
  await mount();
  await send();
  await act(async () => {
    await flushChatHistorySave();
  });
  m.renders = [];
  m.normalize.mockClear();
  m.set.mockClear();
  let historyNotifications = 0,
    sessionNotifications = 0;
  const off = subscribeChatHistory(() => historyNotifications++),
    offSessions = subscribeSessions(() => sessionNotifications++);
  let expected = "",
    liveFrames = 0;
  for (let i = 0; i < 50; i++) {
    const token = `t${i}:`;
    expected += token;
    await frame(token);
    expect(el.querySelector(".cp-bubble-streaming")?.textContent).toContain(
      expected,
    );
    liveFrames++;
  }
  const tokenOnly = {
    historicalRenders: historical().length,
    historicalProjections: projections().length,
    historyNotifications,
    sessionNotifications,
    storageSets: m.set.mock.calls.length,
    transcriptWrites: m.set.mock.calls.filter((x) =>
      x[0].startsWith("chatSession:"),
    ).length,
    liveFrames,
    elapsedFakeMs: 5000,
    persistedPartial: saved().find((x: any) => x.pending)?.text ?? "",
  };
  console.log("STREAM_MEASUREMENT " + JSON.stringify(tokenOnly));
  if ((globalThis as any).process?.env?.STREAM_BASELINE !== "1") {
    expect(tokenOnly.historicalRenders).toBe(0);
    expect(tokenOnly.historicalProjections).toBeLessThanOrEqual(96 * 5);
    expect(historyNotifications).toBeGreaterThanOrEqual(4);
    expect(historyNotifications).toBeLessThanOrEqual(5);
    expect(tokenOnly.transcriptWrites).toBeGreaterThanOrEqual(4);
    expect(tokenOnly.transcriptWrites).toBeLessThanOrEqual(5);
    expect(tokenOnly.persistedPartial.length).toBeGreaterThan(0);
  }
  await act(async () => {
    m.call.h.onDone(expected, "normal reasoning");
    m.call.resolve();
    await flushChatHistorySave();
  });
  expect(getChatHistory().slice(-1)[0]).toMatchObject({
    text: expected,
    reasoning: "normal reasoning",
  });
  expect(saved().slice(-1)[0].text).toBe(expected);
  expect(m.push.mock.calls.map((x) => x[0]).join("")).toBe(expected);
  off();
  offSessions();
});
it("updates changed history/attachments and presentation, while copy/thumbnails still work", async () => {
  await mount();
  expect(el.querySelectorAll(".cp-attach-thumb")).toHaveLength(8);
  const button = el.querySelector(".cp-copy") as HTMLButtonElement;
  await act(async () => button.click());
  expect(m.clipboard).toHaveBeenCalledWith("Historical 0 formatted");
  const h = getChatHistory();
  await act(async () =>
    setHistorySnapshot(
      h.map((x, i) =>
        i === 0
          ? {
              ...x,
              text: "Historical changed [tag]",
              attachments: [
                {
                  name: "changed.png",
                  mime: "image/png",
                  size: 2,
                  dataBase64: "AQ==",
                },
              ],
            }
          : x,
      ),
    ),
  );
  expect(el.textContent).toContain("Historical changed formatted");
  expect(el.querySelector("img")?.getAttribute("src")).toBe(
    "data:image/png;base64,AQ==",
  );
  m.normalize.mockImplementation((text: string) =>
    text.replace("[tag]", "new presentation"),
  );
  await act(async () => window.dispatchEvent(new Event("storage")));
  expect(el.textContent).toContain("Historical changed new presentation");
  m.normalize.mockImplementation((text: string) =>
    text.replace("[tag]", "provider presentation"),
  );
  await act(async () => m.providerChanged?.());
  expect(el.textContent).toContain("Historical changed provider presentation");
  m.reply = { schema: { type: "object", properties: {} } };
  m.normalize.mockImplementation((text: string) =>
    text.replace("[tag]", "reply presentation"),
  );
  await act(async () => root.render(<ChatPanel ctx={ctx} />));
  expect(el.textContent).toContain("Historical changed reply presentation");
});
it("styles the backend-continuation notice and clears it on a genuine next turn", async () => {
  await mount([]);
  await send();
  await act(async () => m.input.onStop());
  expect(el.querySelector('[role="status"]')?.textContent).toContain(
    "backend tool work",
  );
  const styles =
    document.getElementById("companion-chat-styles")?.textContent ??
    Array.from(document.querySelectorAll("style"))
      .map((x) => x.textContent)
      .join("\n");
  expect(styles).toContain(".cp-turn-notice");
  expect(styles).toContain("overflow-wrap: anywhere");
  expect(el.querySelector(".cp-err")).toBeNull();
  await send("Next genuine goal");
  expect(el.querySelector('[role="status"]')).toBeNull();
});

it("coalesces slow checkpoint storage without accumulating writes and Stop keeps the newest full partial", async () => {
  await mount([]);
  await send();
  await act(async () => {
    await flushChatHistorySave();
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  m.set.mockClear().mockImplementation(async (k: string, v: any) => {
    if (
      !held &&
      k.startsWith("chatSession:") &&
      v.some((x: any) => x.pending && x.text)
    ) {
      held = true;
      await gate;
    }
    disk.set(k, structuredClone(v));
  });
  let expected = "";
  for (let i = 0; i < 50; i++) {
    const text = "x".repeat(125);
    expected += text;
    await frame(text);
  }
  const waitingCalls = m.set.mock.calls.length;
  const pendingLength = getChatHistory().find((x) => x.pending)?.text.length;
  await act(async () => m.input.onStop());
  const terminal = getChatHistory().slice(-1)[0];
  await act(async () => {
    release();
    await flushChatHistorySave();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
    await flushChatHistorySave();
  });
  expect(held).toBe(true);
  expect(waitingCalls).toBe(1);
  expect(pendingLength).toBeLessThan(expected.length);
  expect(terminal).toMatchObject({ completion: "interrupted", text: expected });
  expect(saved().slice(-1)[0].text).toBe(expected);
  expect(getChatHistory().slice(-1)[0]).toEqual(terminal);
});
it("persists a bounded pending partial periodically and includes latest uncheckpointed text at Stop/cold reload", async () => {
  await mount([]);
  await send();
  await act(async () => {
    await flushChatHistorySave();
  });
  const text = "😀".repeat(2500);
  await frame(text);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  const pending = saved().find((x: any) => x.pending);
  expect(pending.pendingTruncated).toBe(true);
  expect(
    new TextEncoder().encode(JSON.stringify(pending.text)).length,
  ).toBeLessThanOrEqual(4096);
  await frame("latest");
  await act(async () => m.input.onStop());
  await act(async () => {
    await flushChatHistorySave();
  });
  expect(saved().slice(-1)[0].text).toBe(text + "latest");
  const before = structuredClone(getChatHistory());
  vi.resetModules();
  const cold = await import("./chat-history");
  cold.initChatHistory(ctx);
  await vi.waitFor(() =>
    expect(cold.getChatHistory().length).toBe(before.length),
  );
  expect(cold.getChatHistory()).toEqual(before);
});
const endings: Array<{ name: string; fail: boolean }> = [
  { name: "Stop", fail: false },
  { name: "error", fail: true },
];
it.each(endings)(
  "$name invalidates delayed checkpoints before another owner",
  async ({ fail }) => {
    await mount([]);
    await send();
    await frame("latest partial");
    const old = m.call;
    await act(async () => {
      if (fail) old.h.onError(Error("Synthetic error"));
      else m.input.onStop();
    });
    expect(getChatHistory().slice(-1)[0]).toMatchObject({
      text: "latest partial",
      completion: fail ? "failed" : "interrupted",
    });
    await send("Next genuine goal");
    const next = m.call;
    await act(async () => {
      old.h.onToken("stale");
      await vi.advanceTimersByTimeAsync(3000);
      await flushChatHistorySave();
    });
    expect(m.call).toBe(next);
    expect(JSON.stringify(getChatHistory())).not.toContain("stale");
    expect(saved().find((x: any) => x.completion)?.text).toBe("latest partial");
  },
);
it("unmount retires an armed checkpoint without late writes", async () => {
  await mount([]);
  await send();
  await frame("before unmount");
  await act(async () => root.unmount());
  await act(async () => {
    await flushChatHistorySave();
    await vi.advanceTimersByTimeAsync(0);
  });
  const writes = m.set.mock.calls.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(m.set).toHaveBeenCalledTimes(writes);
  expect(saved().slice(-1)[0]).toMatchObject({
    text: "before unmount",
    completion: "interrupted",
  });
});
it("deletion stays ordered behind an in-flight ordinary checkpoint and never resurrects the old session", async () => {
  await mount([]);
  await send();
  await act(async () => {
    await flushChatHistorySave();
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  const deleted = getActiveSessionId()!;
  m.set.mockImplementation(async (key: string, value: any) => {
    if (
      !held &&
      key === "chatSession:" + deleted &&
      value.some((x: any) => x.pending && x.text)
    ) {
      held = true;
      await gate;
    }
    disk.set(key, structuredClone(value));
  });
  await frame("old partial");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  await act(async () =>
    (
      el.querySelector(
        'button[aria-label="Chat sessions"]',
      ) as HTMLButtonElement
    ).click(),
  );
  await act(async () =>
    (el.querySelector(".cp-sess-del") as HTMLButtonElement).click(),
  );
  await act(async () => m.confirm.onConfirm());
  await send("New session genuine goal");
  await act(async () => {
    release();
    await flushChatHistorySave();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
    await flushChatHistorySave();
  });
  expect(held).toBe(true);
  expect(getSessions().some((x) => x.id === deleted)).toBe(false);
  expect(disk.has("chatSession:" + deleted)).toBe(false);
  expect(
    (disk.get("chatSessions") ?? []).some((x: any) => x.id === deleted),
  ).toBe(false);
  expect(getChatHistory().some((x) => x.text === "old partial")).toBe(false);
  expect(
    getChatHistory().some((x) => x.text === "New session genuine goal"),
  ).toBe(true);
});
it("backpressures ordinary checkpoints across owner replacement while old storage is stalled", async () => {
  await mount([]);
  await send();
  await act(async () => {
    await flushChatHistorySave();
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
      value.some((x: any) => x.pending && x.text)
    ) {
      held = true;
      await gate;
    }
    disk.set(key, structuredClone(value));
  });
  await frame("old checkpoint");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  await act(async () => m.input.onStop());
  await send("Replacement genuine goal");
  await frame("replacement partial");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });
  const pendingWhileStalled = getChatHistory().find((x) => x.pending)?.text;
  await act(async () => {
    release();
    await flushChatHistorySave();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1200);
    await flushChatHistorySave();
  });
  expect(held).toBe(true);
  expect(pendingWhileStalled).toBe("");
  expect(saved().find((x: any) => x.pending)?.text).toBe("replacement partial");
  expect(getChatHistory().find((x) => x.pending)?.text).toBe(
    "replacement partial",
  );
});
