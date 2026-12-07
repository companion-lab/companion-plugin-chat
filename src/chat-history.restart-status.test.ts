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
const raw = [
  { role: "user", text: "first" },
  { role: "assistant", text: "partial\n\n[Response interrupted by user.]" },
  { role: "user", text: "second" },
  { role: "assistant", text: "\n\n[Response failed before completion.]" },
  { role: "user", text: "third" },
  { role: "assistant", text: "completed" },
];
const data = new Map<string, any>([
  [
    "chatSessions",
    [
      {
        id: "synthetic-session",
        title: "Synthetic",
        createdAt: 1,
        updatedAt: 1,
        msgCount: 6,
      },
    ],
  ],
  ["chatActiveSession", "synthetic-session"],
  ["chatSession:synthetic-session", JSON.parse(JSON.stringify(raw))],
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
it("cold storage load migrates old mechanical suffixes into statuses", () => {
  const h = getChatHistory();
  expect(h[1]).toEqual({
    role: "assistant",
    text: "partial",
    completion: "interrupted",
  });
  expect(h[3]).toEqual({ role: "assistant", text: "", completion: "failed" });
  expect(JSON.stringify(h)).not.toContain("Response interrupted");
  expect(JSON.stringify(h)).not.toContain("Response failed");
});
it("actual backfill hook emits no unfinished assistant utterance", () => {
  listeners.get("plugin:memory:backfill-request")();
  const assistant = emit.mock.calls.filter((c) => c[1].role === "assistant");
  expect(assistant.map((c) => c[1].text)).toEqual(["completed"]);
  expect(emit.mock.calls.map((c) => c[1].text).join(" ")).not.toContain(
    "Response interrupted",
  );
});
it("subsequent persistence retains status and real text separately", async () => {
  await saveChatHistory(getChatHistory());
  await flushChatHistorySave();
  const h = JSON.parse(
    JSON.stringify(data.get("chatSession:synthetic-session")),
  );
  expect(h[1]).toEqual({
    role: "assistant",
    text: "partial",
    completion: "interrupted",
  });
  expect(h[3]).toEqual({ role: "assistant", text: "", completion: "failed" });
});
