// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from "vitest";
const listeners = vi.hoisted(() => new Map<string, any>());
vi.mock("./tauri", () => ({
  tauriListen: async (name: string, fn: any) => {
    listeners.set(name, fn);
    return () => {};
  },
  tauriEmit: async () => {},
  tauriInvoke: async () => undefined,
}));
import {
  initChatHistory,
  getChatHistory,
  saveChatHistory,
  flushChatHistorySave,
} from "./chat-history";
import { buildWire } from "./context";
import { buildMessages } from "./net/reply";
const record = {
  request: "Read selected item",
  clarifications: ["cube-31"],
  tools: [
    {
      id: 1,
      tool: "mcp__fixture__read",
      args: { item: "cube-31" },
      resultReceived: false,
    },
  ],
};
const raw = [
  { role: "user", text: "Read selected item", turnId: "t" },
  { role: "assistant", text: "Which item?", turnId: "t" },
  { role: "user", text: "cube-31", turnId: "t" },
  {
    role: "assistant",
    text: "actual partial",
    completion: "interrupted",
    pending: true,
    turnId: "t",
    turnRecord: record,
  },
];
const data = new Map<string, any>([
  [
    "chatSessions",
    [
      {
        id: "pending-session",
        title: "Synthetic",
        createdAt: 1,
        updatedAt: 1,
        msgCount: 4,
      },
    ],
  ],
  ["chatActiveSession", "pending-session"],
  ["chatSession:pending-session", JSON.parse(JSON.stringify(raw))],
]);
const emit = vi.fn();
beforeAll(async () => {
  initChatHistory({
    storage: {
      get: async (k: string) => data.get(k),
      set: async (k: string, v: any) => {
        data.set(k, structuredClone(v));
      },
      remove: async (k: string) => {
        data.delete(k);
      },
    },
    events: { emit },
    log: { info: vi.fn(), warn: vi.fn() },
  } as any);
  await new Promise((r) => setTimeout(r, 0));
});
it("cold store recovery retains facts and unknown tool outcome without another active request", () => {
  const h = getChatHistory();
  expect(h.slice(0, 3).every((m) => m.contextOnly)).toBe(true);
  expect(h[3]).toMatchObject({
    text: "actual partial",
    completion: "interrupted",
    turnRecord: {
      tools: [{ id: 1, resultReceived: false }],
      toolContentRetained: false,
    },
  });
  expect(h[3].pending).toBeUndefined();
  const wire = buildMessages(
    buildWire([...h, { role: "user", text: "Current request" }]),
  );
  expect(wire[0].content).toContain("cube-31");
  expect(wire[0].content).toContain("resultReceived");
  expect(wire.slice(1)).toEqual([
    { role: "assistant", content: "actual partial" },
    { role: "user", content: "Current request" },
  ]);
});
it("actual recovered backfill emits the real question but not unfinished partial output", () => {
  listeners.get("plugin:memory:backfill-request")();
  expect(
    emit.mock.calls
      .filter((c) => c[1].role === "assistant")
      .map((c) => c[1].text),
  ).toEqual(["Which item?"]);
});
it("rewritten storage keeps recovered lifecycle data and has no mechanical utterance", async () => {
  await saveChatHistory(getChatHistory());
  await flushChatHistorySave();
  const h = data.get("chatSession:pending-session");
  expect(h[3].turnRecord).toEqual({
    tools: [{ id: 1, resultReceived: false }],
    toolContentRetained: false,
  });
  expect(h[3].pending).toBeUndefined();
  expect(JSON.stringify(h)).not.toContain("Response interrupted");
});
