// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeAll, beforeEach, afterEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({
  input: null as any,
  calls: [] as any[],
  clients: [] as any[],
  recall: vi.fn(),
  compact: vi.fn(),
  readAttachments: vi.fn(),
  streams: [] as any[],
  viseme: vi.fn(),
  api: null as any,
  liveApi: { url: "", key: "", model: "gemini-4-live", voice: "Aoede" },
  persona: { companionName: "", userName: "", promptAppend: "" },
  push: vi.fn(),
  flush: vi.fn(),
  stop: vi.fn(),
  emit: vi.fn(),
  apply: vi.fn(),
  confirm: null as any,
  listeners: new Map<string, Set<any>>(),
}));
vi.mock("./ChatInput", () => ({
  ChatInput: (props: any) => {
    m.input = props;
    return null;
  },
}));
vi.mock("./net/attachments", async (original) => ({
  ...(await original<any>()),
  readAttachments: m.readAttachments,
}));
vi.mock("./net/memory", () => ({ fetchMemoryContext: m.recall }));
vi.mock("./settings", () => ({
  getApiSettings: () => m.api,
  getLiveApiSettings: () => m.liveApi,
  getPersonaSettings: () => m.persona,
  subscribeChatSettings: () => () => {},
}));
vi.mock("./net/ws", () => ({
  RouterClient: class {
    current: any;
    constructor() {
      m.clients.push(this);
    }
    chat(wire: any, h: any, memory: any) {
      return new Promise<void>((resolve) => {
        this.current = { wire, h, memory, resolve, client: this };
        m.calls.push(this.current);
      });
    }
    complete(...args: any[]) {
      return m.compact(...args);
    }
    cancel() {
      if (this.current) {
        const c = this.current;
        this.current = null;
        c.h.onAbort?.({ backendMayContinue: false });
        c.resolve();
      }
      return { backendMayContinue: false };
    }
  },
}));
vi.mock("./tauri", () => ({
  tauriInvoke: async () => undefined,
  tauriEmit: async () => {},
  tauriListen: async (name: string, fn: any) => {
    const a = m.listeners.get(name) ?? new Set();
    a.add(fn);
    m.listeners.set(name, a);
    return () => a.delete(fn);
  },
  globalShortcutRegister: async () => {},
  globalShortcutUnregister: async () => {},
}));
import { ChatPanel } from "./ChatPanel";
import { execAskUser } from "./net/ask-user";
import { summarizeMessages } from "./net/compact";
import {
  initChatHistory,
  getChatHistory,
  getSessions,
  getActiveSessionId,
  deleteChatSession,
  flushChatHistorySave,
  setHistorySnapshot,
} from "./chat-history";
const storage = new Map<string, any>();
const ctx: any = {
  storage: {
    get: async (k: string) => storage.get(k),
    set: async (k: string, v: any) => {
      storage.set(k, structuredClone(v));
    },
    remove: async (k: string) => {
      storage.delete(k);
    },
  },
  events: { emit: m.emit },
  log: { info: vi.fn(), warn: vi.fn() },
  avatar: { setViseme: m.viseme },
  services: {
    tts: () => ({
      createStream: (
        _settings: any,
        onViseme: any,
        onDone: any,
        onSpeaking: any,
      ) => {
        m.streams.push({ onViseme, onDone, onSpeaking });
        return { push: m.push, flush: m.flush, stop: m.stop };
      },
      stop: m.stop,
    }),
    stt: () => null,
  },
  ui: {
    ConfirmModal: (props: any) => {
      m.confirm = props;
      return null;
    },
  },
};
let root: Root;
let el: HTMLDivElement;
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  initChatHistory(ctx);
  await new Promise((r) => setTimeout(r, 0));
});
beforeEach(async () => {
  await flushChatHistorySave();
  for (const s of getSessions()) deleteChatSession(s.id);
  await flushChatHistorySave();
  m.calls = [];
  m.clients = [];
  m.streams = [];
  m.readAttachments
    .mockReset()
    .mockResolvedValue({ attachments: [], errors: [] });
  m.recall.mockReset().mockResolvedValue("");
  m.compact.mockReset().mockResolvedValue("summary");
  for (const f of [m.push, m.flush, m.stop, m.emit, m.apply, m.viseme])
    f.mockClear();
  m.api = {
    provider: "openai",
    url: "http://localhost",
    key: "",
    model: "synthetic",
    opacity: 1,
    contextWindow: 36864,
    autoCompact: false,
  };
  (globalThis as any).__companion_host__ = {
    reply: {
      get: () => ({
        apply: m.apply,
        schema: { type: "object", properties: {} },
      }),
    },
  };
  vi.stubGlobal("requestAnimationFrame", (f: any) => setTimeout(f, 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => root.render(<ChatPanel ctx={ctx} />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  await flushChatHistorySave();
  el.remove();
  delete (globalThis as any).__companion_host__;
  vi.unstubAllGlobals();
});
async function send(text: string) {
  await act(async () => m.input.onChange(text));
  await act(async () => {
    m.input.onSend();
  });
}
async function settle() {
  await act(async () => {});
}
async function finish(c: any, text = "done") {
  await act(async () => {
    c.h.onDone(text);
    c.resolve();
  });
}
async function clickNew() {
  const b = el.querySelector('button[title="New chat"]') as HTMLButtonElement;
  expect(b).not.toBeNull();
  await act(async () => b.click());
}
it("mounts the actual panel and uses real session history", async () => {
  await send("one");
  expect(m.calls).toHaveLength(1);
  await finish(m.calls[0]);
  expect(getChatHistory().map((m) => m.text)).toEqual(["one", "done"]);
});
it("queues the second fast send while recall is pending", async () => {
  let resolve: any;
  m.recall.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
  await send("first");
  await send("second");
  expect(m.recall).toHaveBeenCalledTimes(1);
  expect(m.calls).toHaveLength(0);
  await act(async () => resolve("context"));
  expect(m.calls).toHaveLength(1);
  await finish(m.calls[0], "first result");
  await settle();
  expect(m.calls).toHaveLength(2);
  expect(m.calls[1].wire.slice(-1)[0].content).toBe("second");
  await finish(m.calls[1]);
});
it("Stop during recall records only status and cannot resume the cancelled turn", async () => {
  let resolve: any;
  m.recall.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
  await send("cancelled");
  await act(async () => m.input.onStop());
  await act(async () => m.input.onStop());
  expect(getChatHistory().filter((m) => m.completion)).toMatchObject([
    { role: "assistant", text: "", completion: "interrupted" },
  ]);
  await send("current");
  expect(m.calls).toHaveLength(1);
  await act(async () => resolve("late recall"));
  expect(m.calls).toHaveLength(1);
  expect(m.calls[0].wire.filter((x: any) => !x.historyContext)).toEqual([
    { role: "user", content: "current" },
  ]);
  expect(m.calls[0].wire[0]).toMatchObject({
    historyContext: true,
    content: expect.stringContaining("cancelled"),
  });
  await finish(m.calls[0]);
  expect(m.push.mock.calls.flat().join("")).not.toContain(
    "Response interrupted",
  );
});
it("late terminal, usage, data and tokens cannot mutate the next turn", async () => {
  await send("old");
  const old = m.calls[0];
  await act(async () => {
    old.h.onToken("partial");
  });
  await act(async () => m.input.onStop());
  await send("new");
  const fresh = m.calls[1];
  const before = structuredClone(getChatHistory());
  const usageBefore = el
    .querySelector('[title$="tokens"]')
    ?.getAttribute("title");
  await act(async () => {
    old.h.onToken("stale");
    old.h.onThinking("stale thought");
    old.h.onData({ emotion: "stale" });
    old.h.onUsage({ inputTokens: 99999, outputTokens: 1 });
    old.h.onDone("stale done");
    old.h.onError(Error("stale error"));
    old.h.onAbort();
  });
  expect(getChatHistory()).toEqual(before);
  expect(m.input.sending).toBe(true);
  expect(m.push.mock.calls.flat().join("")).not.toContain("stale");
  expect(m.apply).not.toHaveBeenCalledWith({ emotion: "stale" });
  expect(el.textContent).not.toContain("stale");
  expect(el.querySelector('[title$="tokens"]')?.getAttribute("title")).toBe(
    usageBefore,
  );
  await finish(fresh);
});
it("Stop during compaction aborts preparation and ignores a late summary", async () => {
  m.api.autoCompact = true;
  m.api.contextWindow = 256;
  let resolve: any;
  m.compact.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
  await act(async () =>
    setHistorySnapshot(
      Array.from({ length: 14 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user",
        text: "old synthetic text " + i,
      })) as any,
    ),
  );
  await send("large ".repeat(200));
  expect(m.compact).toHaveBeenCalledOnce();
  const signal = m.compact.mock.calls[0][1];
  await act(async () => m.input.onStop());
  expect(signal.aborted).toBe(true);
  await act(async () => resolve("stale summary"));
  expect(m.calls).toHaveLength(0);
  expect(getChatHistory().some((m) => m.text === "stale summary")).toBe(false);
  expect(m.input.sending).toBe(false);
});
it("new session clears recall ownership and queued replay", async () => {
  let resolve: any;
  m.recall.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
  await send("old");
  await send("queued old");
  await clickNew();
  const id = getActiveSessionId();
  await send("new session");
  await act(async () => resolve("old recall"));
  expect(m.calls).toHaveLength(1);
  await finish(m.calls[0]);
  expect(m.calls).toHaveLength(1);
  expect(getActiveSessionId()).toBe(id);
  expect(getChatHistory().map((m) => m.text)).toEqual(["new session", "done"]);
});

it("Stop before any token and repeated Stop produce one silent status", async () => {
  await send("zero output");
  await act(async () => m.input.onStop());
  await act(async () => m.input.onStop());
  expect(getChatHistory().filter((m) => m.completion)).toHaveLength(1);
  expect(m.push).not.toHaveBeenCalled();
  expect(
    m.emit.mock.calls.filter((c) => c[1]?.role === "assistant"),
  ).toHaveLength(0);
  expect(el.textContent).not.toContain("Response interrupted");
  await send("follow up");
  expect(m.calls[1].wire.filter((x: any) => !x.historyContext)).toEqual([
    { role: "user", content: "follow up" },
  ]);
  expect(m.calls[1].wire[0]).toMatchObject({
    historyContext: true,
    content: expect.stringContaining("zero output"),
  });
  await finish(m.calls[1]);
});
it("failure status preserves actual partial text without an uttered error marker", async () => {
  await send("failing");
  await act(async () => {
    m.calls[0].h.onToken("actual partial");
    m.calls[0].h.onError(Error("synthetic failure"));
    m.calls[0].resolve();
  });
  expect(getChatHistory()[getChatHistory().length - 1]).toMatchObject({
    role: "assistant",
    text: "actual partial",
    completion: "failed",
  });
  expect(m.push.mock.calls.flat().join("")).toBe("actual partial");
  expect(
    m.emit.mock.calls.filter((c) => c[1]?.role === "assistant"),
  ).toHaveLength(0);
});
it("deleting the active session prevents late events from restoring it", async () => {
  await send("deleted");
  const old = m.calls[0];
  const id = getActiveSessionId();
  await act(async () => {
    (
      el.querySelector('button[title="Chat sessions"]') as HTMLButtonElement
    ).click();
  });
  const button = el.querySelector(".cp-sess-del") as HTMLButtonElement;
  expect(button).not.toBeNull();
  await act(async () => button.click());
  if (m.confirm?.onConfirm) await act(async () => m.confirm.onConfirm());
  expect(getSessions().some((s) => s.id === id)).toBe(false);
  await act(async () => {
    old.h.onDone("late");
    old.h.onError(Error("late"));
    old.h.onToken("late");
    old.resolve();
  });
  expect(getChatHistory()).toEqual([]);
  expect(m.emit.mock.calls.some((c) => c[1]?.text === "late")).toBe(false);
});
it("unmount retires preparation and cannot capture a late reply", async () => {
  await send("leaving");
  const old = m.calls[0];
  await act(async () => root.unmount());
  await act(async () => {
    old.h.onDone("late unmounted");
    old.h.onData({ emotion: "late" });
    old.resolve();
  });
  expect(getChatHistory().some((m) => m.text === "late unmounted")).toBe(false);
  expect(m.emit.mock.calls.some((c) => c[1]?.text === "late unmounted")).toBe(
    false,
  );
  // afterEach may unmount an already unmounted root safely.
});

it("replays queued attachments and plain text one turn at a time in FIFO order", async () => {
  await send("first");
  m.readAttachments.mockResolvedValueOnce({
    attachments: [
      {
        id: "fixture",
        name: "synthetic.txt",
        mime: "text/plain",
        size: 3,
        base64: "YWJj",
      },
    ],
    errors: [],
  });
  await act(async () => {
    await m.input.onFiles([{}]);
  });
  await send("second with file");
  await send("third");
  expect(m.calls).toHaveLength(1);
  await finish(m.calls[0]);
  await settle();
  expect(m.calls).toHaveLength(2);
  expect(m.calls[1].wire[m.calls[1].wire.length - 1]).toMatchObject({
    role: "user",
    content: "second with file",
    attachments: [{ name: "synthetic.txt" }],
  });
  await finish(m.calls[1]);
  await settle();
  expect(m.calls).toHaveLength(3);
  expect(m.calls[2].wire[m.calls[2].wire.length - 1].content).toBe("third");
  await finish(m.calls[2]);
});
it("late old speech callbacks cannot clear or animate a new speech stream", async () => {
  await send("old speech");
  await act(async () => m.calls[0].h.onToken("old partial"));
  const old = m.streams[0];
  await act(async () => m.input.onStop());
  await send("new speech");
  await act(async () => m.calls[1].h.onToken("new partial"));
  expect(m.streams).toHaveLength(2);
  m.viseme.mockClear();
  await act(async () => {
    old.onViseme("stale");
    old.onDone();
    old.onSpeaking(true);
  });
  expect(m.viseme).not.toHaveBeenCalled();
  await act(async () => m.calls[1].h.onToken(" continues"));
  expect(m.streams).toHaveLength(2);
  expect(m.push.mock.calls.flat().join("")).not.toContain(
    "Response interrupted",
  );
  await finish(m.calls[1]);
});
it("Stop releases a pending ask_user card and the next input starts a new turn", async () => {
  await send("clarification");
  let answer: Promise<string>;
  await act(async () => {
    answer = execAskUser(
      { question: "Which synthetic item?" },
      new AbortController().signal,
    );
  });
  expect(el.textContent).toContain("Which synthetic item?");
  await act(async () => m.input.onStop());
  expect(await answer!).toContain("did not answer");
  expect(el.textContent).not.toContain("Which synthetic item?");
  await send("new request");
  expect(m.calls).toHaveLength(2);
  expect(m.calls[1].wire[m.calls[1].wire.length - 1].content).toBe(
    "new request",
  );
  await finish(m.calls[1]);
});
it("a valid ask_user answer stays in its owning turn rather than starting an overlap", async () => {
  await send("question owner");
  let answer: Promise<string>;
  await act(async () => {
    answer = execAskUser(
      { question: "Which item?" },
      new AbortController().signal,
    );
  });
  await send("cube-31");
  expect(await answer!).toContain("cube-31");
  expect(m.calls).toHaveLength(1);
  expect(getChatHistory().map((m) => m.text)).toContain("cube-31");
  await finish(m.calls[0]);
  await send("after answer");
  expect(m.calls).toHaveLength(2);
  await finish(m.calls[1]);
});
it("remounting the saved interrupted transcript never replays a service utterance", async () => {
  await send("interrupted transcript");
  await act(async () => m.calls[0].h.onToken("real partial"));
  await act(async () => m.input.onStop());
  await act(async () => root.unmount());
  await flushChatHistorySave();
  m.push.mockClear();
  root = createRoot(el);
  await act(async () => root.render(<ChatPanel ctx={ctx} />));
  expect(el.textContent).toContain("real partial");
  expect(el.textContent).not.toContain("Response interrupted");
  expect(m.push).not.toHaveBeenCalled();
  expect(getChatHistory()[getChatHistory().length - 1].completion).toBe(
    "interrupted",
  );
});

it("answered clarification survives Stop before output in actual next wire and summary", async () => {
  await send("Read the selected synthetic item");
  let answer: Promise<string>;
  await act(async () => {
    answer = execAskUser(
      { question: "Which item?" },
      new AbortController().signal,
    );
  });
  await send("The selected item is cube-31");
  expect(await answer!).toContain("cube-31");
  const spokenBeforeStop = m.push.mock.calls.length;
  const memoryBeforeStop = m.emit.mock.calls.filter(
    (c) => c[1]?.role === "assistant",
  ).length;
  await act(async () => m.input.onStop());
  const interrupted = structuredClone(getChatHistory());
  const summary = summarizeMessages(interrupted);
  await send("What item did I select? Do not repeat the read");
  const wire = m.calls[1].wire;
  expect.soft(JSON.stringify(wire)).toContain("cube-31");
  expect.soft(JSON.stringify(summary)).toContain("cube-31");
  expect(m.calls).toHaveLength(2);
  expect(m.push).toHaveBeenCalledTimes(spokenBeforeStop);
  expect(
    m.emit.mock.calls.filter((c) => c[1]?.role === "assistant"),
  ).toHaveLength(memoryBeforeStop);
  expect(JSON.stringify(wire)).not.toContain("Response interrupted");
  await finish(m.calls[1]);
});

it.each([{ received: false }, { received: true }])(
  "stopped tool observation retains uncertainty and received=$received",
  async ({ received }) => {
    await send("Read synthetic cube-31");
    const old = m.calls[0];
    const event = {
      id: 1,
      tool: "mcp__fixture__read",
      args: { item: "cube-31" },
      resultReceived: false,
    };
    await act(async () => old.h.onToolObservation(event));
    if (received)
      await act(async () =>
        old.h.onToolObservation({
          ...event,
          resultReceived: true,
          result: '{"color":"blue"}',
        }),
      );
    await act(async () => m.input.onStop());
    const stored = structuredClone(getChatHistory());
    await act(async () => {
      await expect(
        old.h.onToolObservation({
          ...event,
          resultReceived: true,
          result: "late untrusted result",
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    });
    expect(getChatHistory()).toEqual(stored);
    await send("Use the previous observation; do not read again");
    const records = m.calls[1].wire.filter((x: any) => x.historyContext);
    expect(records).toHaveLength(1);
    expect(records[0].content).toContain('"resultReceived":' + received);
    expect(records[0].content).toContain('"actionSuccessConfirmed":false');
    expect(records[0].content).toContain("cube-31");
    if (received) expect(records[0].content).not.toContain("blue");
    expect(m.calls).toHaveLength(2);
    expect(m.push).not.toHaveBeenCalled();
    expect(
      m.emit.mock.calls.filter((c) => c[1]?.role === "assistant"),
    ).toHaveLength(0);
    expect(m.calls[1].wire[m.calls[1].wire.length - 1].content).toBe(
      "Use the previous observation; do not read again",
    );
    await finish(m.calls[1]);
  },
);
it("failed clarified turn retains facts in actual next wire", async () => {
  await send("Read selected item");
  let answer: Promise<string>;
  await act(async () => {
    answer = execAskUser({ question: "Which?" }, new AbortController().signal);
  });
  await send("cube-31");
  await answer!;
  await act(async () => {
    m.calls[0].h.onError(Error("synthetic failure"));
    m.calls[0].resolve();
  });
  await send("What did I select?");
  expect(m.calls[1].wire.find((x: any) => x.historyContext)?.content).toContain(
    "cube-31",
  );
  expect(m.calls[1].wire.find((x: any) => x.historyContext)?.content).toContain(
    '"status":"failed"',
  );
  await finish(m.calls[1]);
});

it("durably journals tool intent before the pending provider completes", async () => {
  await send("Read synthetic cube-31");
  const c = m.calls[0];
  await act(async () => {
    await c.h.onToolObservation({
      id: 1,
      tool: "mcp__fixture__read",
      args: { item: "cube-31" },
      resultReceived: false,
    });
  });
  const persisted = structuredClone(
    storage.get("chatSession:" + getActiveSessionId()),
  );
  expect(persisted[persisted.length - 1]).toMatchObject({
    pending: true,
    turnRecord: { tools: [{ resultReceived: false }] },
  });
  expect(m.push).not.toHaveBeenCalled();
  expect(el.textContent).not.toContain("Historical turn record");
  await finish(c);
  expect(getChatHistory().some((m) => m.pending)).toBe(false);
});
it("upstream silent inline question is spoken and committed exactly once without a prefix", async () => {
  await send("ambiguous request");
  await act(async () => m.calls[0].h.onToken("Which item?"));
  let answer!: Promise<string>;
  await act(async () => {
    answer = execAskUser(
      { question: "Which item?", silent: true },
      new AbortController().signal,
    );
  });
  expect(m.push.mock.calls.flat().join("")).toBe("Which item?");
  expect(el.querySelectorAll(".cp-ask")).toHaveLength(1);
  await send("cube-31");
  expect(await answer).toContain("cube-31");
  expect(getChatHistory().filter((x) => x.text === "Which item?")).toHaveLength(
    1,
  );
  expect(JSON.stringify(getChatHistory())).not.toContain("❓");
  await act(async () => m.input.onStop());
  await send("next");
  expect(m.calls).toHaveLength(2);
  expect(JSON.stringify(m.calls[1].wire)).toContain("cube-31");
  await finish(m.calls[1]);
});
it("real storage failure rejects the tool barrier and releases panel ownership without a spoken error", async () => {
  await send("Read synthetic item");
  const c = m.calls[0];
  const fail = vi
    .spyOn(ctx.storage, "set")
    .mockRejectedValueOnce(Error("synthetic disk failure"));
  let failure: unknown;
  await act(async () => {
    try {
      await c.h.onToolObservation({ id: 9, resultReceived: false });
    } catch (e) {
      failure = e;
    }
  });
  expect(failure).toBeInstanceOf(Error);
  fail.mockRestore();
  await act(async () => {
    c.h.onError(Error("Turn journal could not be saved"));
    c.resolve();
  });
  expect(m.input.sending).toBe(false);
  expect(m.push).not.toHaveBeenCalled();
  expect(getChatHistory()[getChatHistory().length - 1]?.completion).toBe(
    "failed",
  );
  await send("new request");
  expect(m.calls).toHaveLength(2);
  await finish(m.calls[1]);
});

const attachmentRetirements: Array<{ action: "stop" | "switch" | "unmount" }> =
  [{ action: "stop" }, { action: "switch" }, { action: "unmount" }];
it.each(attachmentRetirements)(
  "late attachment preparation after $action cannot populate a new owner",
  async ({ action }) => {
    let finish!: (value: any) => void;
    m.readAttachments.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    let loading!: Promise<void>;
    await act(async () => {
      loading = m.input.onFiles([{}]);
    });
    if (action === "switch") await clickNew();
    else if (action === "stop") await act(async () => m.input.onStop());
    else await act(async () => root.unmount());
    await act(async () => {
      finish({
        attachments: [
          {
            id: "late",
            name: "late.txt",
            mime: "text/plain",
            size: 3,
            base64: "YWJj",
          },
        ],
        errors: ["late attachment error"],
      });
      await loading;
    });
    if (action === "unmount") {
      root = createRoot(el);
      await act(async () => root.render(<ChatPanel ctx={ctx} />));
    }
    expect(el.textContent).not.toContain("late attachment error");
    await send("new genuine goal");
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0].wire.slice(-1)[0]).toEqual({
      role: "user",
      content: "new genuine goal",
    });
    await finish(m.calls[0]);
  },
);
it("completed reasoning survives mounted onDone and subsequent wire replay", async () => {
  await send("first normal goal");
  const c = m.calls[0];
  await act(async () => {
    c.h.onDone("Real reply", "Reasoning kept separately");
    c.resolve();
  });
  expect(getChatHistory().slice(-1)[0]).toMatchObject({
    text: "Real reply",
    reasoning: "Reasoning kept separately",
  });
  await send("next normal goal");
  expect(
    m.calls[1].wire.find((x: any) => x.role === "assistant"),
  ).toMatchObject({
    content: "Real reply",
    reasoning: "Reasoning kept separately",
  });
  await finish(m.calls[1]);
});

it("fast sends while attachment preparation is pending keep FIFO and exclude late files", async () => {
  await send("completed seed");
  await finish(m.calls[0]);
  let finishFiles!: (value: any) => void;
  m.readAttachments.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishFiles = resolve;
      }),
  );
  let loading!: Promise<void>;
  await act(async () => {
    loading = m.input.onFiles([{}]);
  });
  await send("first new goal");
  await send("queued genuine goal");
  await act(async () => {
    finishFiles({
      attachments: [
        {
          id: "late",
          name: "late.txt",
          mime: "text/plain",
          size: 3,
          base64: "YWJj",
        },
      ],
      errors: [],
    });
    await loading;
  });
  await finish(m.calls[1]);
  await settle();
  expect(m.calls).toHaveLength(3);
  expect(m.calls[2].wire.slice(-1)[0]).toEqual({
    role: "user",
    content: "queued genuine goal",
  });
  await finish(m.calls[2]);
});
