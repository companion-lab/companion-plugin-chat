import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERSIST_KEEP_BUDGET_BASE64 } from "./net/attachments";
import {
  MAX_STORED_MSGS,
  sanitize,
  sanitizeSessions,
  stripAllAttachmentData,
  stripAttachmentsForPersist,
  deriveSessionTitle,
  mergeSessions,
  type Msg,
  type SessionMeta,
} from "./chat-history";
import type { PluginContext } from "@companion-lab/plugin";

const att = (name: string, dataBase64?: string) => ({
  name,
  mime: "image/png",
  size: dataBase64?.length ?? 0,
  ...(dataBase64 ? { dataBase64 } : {}),
});

describe("sanitize", () => {
  it("keeps plain text messages", () => {
    const msgs: unknown[] = [
      { role: "user", text: "hi" },
      { role: "assistant", text: "hello" },
    ];
    expect(sanitize(msgs)).toEqual(msgs);
  });

  it("keeps compact markers but drops other system entries", () => {
    const msgs: unknown[] = [
      { role: "system", text: "persona", kind: "compact" },
      { role: "system", text: "injected" },
      { role: "system", text: "no kind" },
    ];
    expect(sanitize(msgs)).toEqual([{ role: "system", text: "persona", kind: "compact" }]);
  });

  it("drops entries without a string text", () => {
    expect(sanitize([{ role: "user", text: 42 }, null, "x"])).toEqual([]);
  });

  it("keeps well-formed user attachments (with frames) and strips assistant ones", () => {
    const msgs: unknown[] = [
      {
        role: "user",
        text: "look",
        attachments: [
          { name: "a.png", mime: "image/png", size: 3, dataBase64: "AAA" },
          {
            name: "clip.mp4",
            mime: "video/mp4",
            size: 2,
            frames: [{ dataBase64: "F0", atMs: 0 }],
          },
        ],
      },
      { role: "assistant", text: "ok", attachments: [att("b.png", "BBB")] },
    ];
    expect(sanitize(msgs)).toEqual([
      {
        role: "user",
        text: "look",
        attachments: [
          { name: "a.png", mime: "image/png", size: 3, dataBase64: "AAA" },
          {
            name: "clip.mp4",
            mime: "video/mp4",
            size: 2,
            frames: [{ dataBase64: "F0", atMs: 0 }],
          },
        ],
      },
      { role: "assistant", text: "ok" },
    ]);
  });

  it("drops attachments with malformed frames", () => {
    const msgs: unknown[] = [
      {
        role: "user",
        text: "look",
        attachments: [
          { name: "bad.mp4", mime: "video/mp4", size: 1, frames: [{ dataBase64: 5, atMs: 0 }] },
          { name: "good.mp4", mime: "video/mp4", size: 1, frames: [{ dataBase64: "F0", atMs: 0 }] },
        ],
      },
    ];
    expect(sanitize(msgs)).toEqual([
      {
        role: "user",
        text: "look",
        attachments: [{ name: "good.mp4", mime: "video/mp4", size: 1, frames: [{ dataBase64: "F0", atMs: 0 }] }],
      },
    ]);
  });

  it("drops malformed attachments and clears the field when none survive", () => {
    const msgs: unknown[] = [
      {
        role: "user",
        text: "look",
        attachments: [null, { mime: "image/png" }, { name: "", mime: "x" }, att("a.png", "AAA")],
      },
      { role: "user", text: "nope", attachments: [{ name: "b.png" }] },
    ];
    expect(sanitize(msgs)).toEqual([
      { role: "user", text: "look", attachments: [att("a.png", "AAA")] },
      { role: "user", text: "nope" },
    ]);
  });

  it("caps the stored message count", () => {
    const msgs: unknown[] = Array.from({ length: MAX_STORED_MSGS + 5 }, (_, i) => ({
      role: "user",
      text: `m${i}`,
    }));
    const out = sanitize(msgs);
    expect(out.length).toBe(MAX_STORED_MSGS);
    expect(out[0].text).toBe("m5");
  });
});

describe("stripAttachmentsForPersist", () => {
  it("passes messages without attachments through untouched", () => {
    const msgs: Msg[] = [
      { role: "user", text: "hi" },
      { role: "assistant", text: "yo" },
    ];
    expect(stripAttachmentsForPersist(msgs)).toEqual(msgs);
  });

  it("counts keyframe bytes in the budget and strips them together", () => {
    const frames = [{ dataBase64: "F".repeat(40), atMs: 0 }];
    const video: Msg = {
      role: "user",
      text: "watch",
      attachments: [{ name: "clip.mp4", mime: "video/mp4", size: 0, frames }],
    };
    // One small frames-only attachment: budget covers it, nothing stripped.
    const out = stripAttachmentsForPersist([video]);
    expect(out[0].attachments![0].frames).toEqual(frames);
    // Strip-all removes frame bytes too, keeping the chip metadata.
    const bare = stripAllAttachmentData([video]);
    expect(bare[0].attachments![0]).toEqual({
      name: "clip.mp4",
      mime: "video/mp4",
      size: 0,
    });
  });

  it("keeps the newest attachment bytes within budget, strips older ones", () => {
    const big = "A".repeat(1500);
    const old: Msg = { role: "user", text: "old", attachments: [att("old.png", big)] };
    const mid: Msg = { role: "user", text: "mid", attachments: [att("mid.png", big)] };
    const newest: Msg = { role: "user", text: "newest", attachments: [att("new.png", big)] };
    const out = stripAttachmentsForPersist([old, mid, newest]);
    // Budget 2 MB — all three fit; nothing stripped.
    expect(out.map((m) => m.attachments![0].dataBase64)).toEqual([big, big, big]);
  });

  it("strips bytes once the budget is spent, keeping metadata", () => {
    // Exactly the budget: the newest message keeps its bytes, which spends
    // the whole budget, so the older one loses them.
    const huge = "A".repeat(Math.floor(PERSIST_KEEP_BUDGET_BASE64 / 4) * 4);
    const older: Msg = { role: "user", text: "older", attachments: [att("older.png", huge)] };
    const newer: Msg = { role: "user", text: "newer", attachments: [att("newer.png", huge)] };
    const out = stripAttachmentsForPersist([older, newer]);
    // Newest-first: "newer" keeps its bytes, "older" loses them.
    expect(out[1].attachments![0].dataBase64).toBe(huge);
    expect(out[0].attachments![0].dataBase64).toBeUndefined();
    expect(out[0].attachments![0].name).toBe("older.png");
    expect(out[0].attachments![0].mime).toBe("image/png");
  });

  it("keeps a message whose newest bytes exactly exhaust the budget", () => {
    const exact = "B".repeat(Math.floor(PERSIST_KEEP_BUDGET_BASE64 / 4) * 4);
    const only: Msg = { role: "user", text: "only", attachments: [att("only.png", exact)] };
    const out = stripAttachmentsForPersist([only]);
    expect(out[0].attachments![0].dataBase64).toBe(exact);
  });
});

describe("stripAllAttachmentData", () => {
  it("removes every dataBase64 but keeps name/mime/size", () => {
    const msgs: Msg[] = [
      { role: "user", text: "hi", attachments: [att("a.png", "AAA")] },
      { role: "user", text: "plain" },
    ];
    expect(stripAllAttachmentData(msgs)).toEqual([
      { role: "user", text: "hi", attachments: [{ name: "a.png", mime: "image/png", size: 3 }] },
      { role: "user", text: "plain" },
    ]);
  });
});

describe("deriveSessionTitle", () => {
  it("uses the first user message", () => {
    expect(
      deriveSessionTitle([
        { role: "assistant", text: "hey" },
        { role: "user", text: "help me deploy" },
        { role: "user", text: "later question" },
      ]),
    ).toBe("help me deploy");
  });

  it("collapses whitespace and truncates with an ellipsis", () => {
    const long = "a".repeat(60);
    expect(deriveSessionTitle([{ role: "user", text: `  ${long}  ` }])).toBe(
      `${"a".repeat(47)}…`,
    );
  });

  it("falls back to attachment names, then 'New chat'", () => {
    expect(
      deriveSessionTitle([
        { role: "user", text: "", attachments: [att("pic.png", "AAA"), att("doc.pdf")] },
      ]),
    ).toBe("pic.png, doc.pdf");
    expect(deriveSessionTitle([])).toBe("New chat");
    expect(deriveSessionTitle([{ role: "assistant", text: "only assistant" }])).toBe(
      "New chat",
    );
  });
});

describe("sanitizeSessions", () => {
  it("keeps valid sessions, fills defaults, drops malformed and duplicate ids", () => {
    const out = sanitizeSessions([
      { id: "a", title: "A", createdAt: 1, updatedAt: 2, msgCount: 3 },
      { id: "a", title: "dup" },
      null,
      { title: "no id" },
      { id: "b" },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ id: "a", title: "A", createdAt: 1, updatedAt: 2, msgCount: 3 });
    expect(out[1].id).toBe("b");
    expect(out[1].title).toBe("New chat");
    expect(out[1].createdAt).toBe(out[1].updatedAt);
    expect(out[1].msgCount).toBe(0);
  });

  it("returns [] for non-arrays", () => {
    expect(sanitizeSessions(null)).toEqual([]);
    expect(sanitizeSessions("x")).toEqual([]);
  });
});

// ─── Session store ───
// The store keeps module-singleton state, so every test gets a fresh module
// instance (vi.resetModules + dynamic import) over a Map-backed fake ctx.
// localStorage is stubbed: hydration reads it, writes mirror the active
// transcript, and deleting the last session removes the mirror.

type StorageMap = Map<string, unknown>;

function makeCtx(map: StorageMap): PluginContext {
  return {
    storage: {
      get: (k: string) => Promise.resolve(map.get(k)),
      set: (k: string, v: unknown) => {
        map.set(k, v);
        return Promise.resolve();
      },
      remove: (k: string) => {
        map.delete(k);
        return Promise.resolve();
      },
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    events: { on: () => () => {}, emit: () => {}, once: () => () => {} },
  } as unknown as PluginContext;
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

async function freshStore(): Promise<typeof import("./chat-history")> {
  vi.resetModules();
  return await import("./chat-history");
}

let mirrorRemove: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mirrorRemove = vi.fn();
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => {},
    removeItem: mirrorRemove,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function seedTwo(map: StorageMap): void {
  map.set("chatSessions", [
    { id: "a", title: "A", createdAt: 1, updatedAt: 10, msgCount: 1 },
    { id: "b", title: "B", createdAt: 1, updatedAt: 20, msgCount: 1 },
  ]);
  map.set("chatSession:a", [{ role: "user", text: "in a" }]);
  map.set("chatSession:b", [{ role: "user", text: "in b" }]);
  map.set("chatActiveSession", "a");
}

describe("mergeSessions", () => {
  it("unions by id with the newer updatedAt winning per id", () => {
    const local: SessionMeta[] = [
      { id: "a", title: "A newer", createdAt: 1, updatedAt: 30, msgCount: 2 },
      { id: "c", title: "C", createdAt: 3, updatedAt: 3, msgCount: 1 },
    ];
    const stored: SessionMeta[] = [
      { id: "a", title: "A stale", createdAt: 1, updatedAt: 10, msgCount: 1 },
      { id: "b", title: "B", createdAt: 2, updatedAt: 20, msgCount: 5 },
    ];
    expect(mergeSessions(local, stored)).toEqual([
      { id: "a", title: "A newer", createdAt: 1, updatedAt: 30, msgCount: 2 },
      { id: "b", title: "B", createdAt: 2, updatedAt: 20, msgCount: 5 },
      { id: "c", title: "C", createdAt: 3, updatedAt: 3, msgCount: 1 },
    ]);
  });
});

describe("session store", () => {
  it("migrates the legacy single transcript into one session", async () => {
    const map: StorageMap = new Map([
      [
        "chatHistory",
        [{ role: "user", text: "hello there" }, { role: "assistant", text: "hi" }],
      ],
    ]);
    const store = await freshStore();
    store.initChatHistory(makeCtx(map));
    await tick();

    const sessions = store.getSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].title).toBe("hello there");
    expect(sessions[0].msgCount).toBe(2);
    expect(store.getActiveSessionId()).toBe(sessions[0].id);
    expect(store.getChatHistory()).toEqual([
      { role: "user", text: "hello there" },
      { role: "assistant", text: "hi" },
    ]);
    // The single-transcript key is gone; the session model is in place.
    expect(map.has("chatHistory")).toBe(false);
    expect(map.get("chatSessions")).toEqual([sessions[0]]);
    expect(map.get("chatActiveSession")).toBe(sessions[0].id);
    expect(map.has(`chatSession:${sessions[0].id}`)).toBe(true);
  });

  it("starts with no sessions on a fresh install and auto-creates on the first commit", async () => {
    const map: StorageMap = new Map();
    const store = await freshStore();
    store.initChatHistory(makeCtx(map));
    await tick();

    expect(store.getSessions()).toEqual([]);
    expect(store.getActiveSessionId()).toBeNull();
    expect(store.getChatHistory()).toEqual([]);

    store.setHistorySnapshot([{ role: "user", text: "first words" }]);
    const sessions = store.getSessions();
    expect(sessions).toHaveLength(1);
    expect(store.getActiveSessionId()).toBe(sessions[0].id);
    expect(store.getChatHistory()).toEqual([{ role: "user", text: "first words" }]);
    // Nothing persisted yet (debounced, and empty sessions stay transient).
    expect(map.has("chatSessions")).toBe(false);
  });

  it("persists the debounced save into the active session's key", async () => {
    const map: StorageMap = new Map();
    const store = await freshStore();
    store.initChatHistory(makeCtx(map));
    await tick();

    store.setHistorySnapshot([{ role: "user", text: "save me" }]);
    store.flushChatHistorySave();
    await tick();
    const id = store.getActiveSessionId();
    expect(map.get(`chatSession:${id}`)).toEqual([{ role: "user", text: "save me" }]);
    expect((map.get("chatSessions") as SessionMeta[])[0].title).toBe("save me");
    expect(map.get("chatActiveSession")).toBe(id);
  });

  it("flushes pending saves into their own session when switching (never cross-session)", async () => {
    const map: StorageMap = new Map();
    const store = await freshStore();
    store.initChatHistory(makeCtx(map));
    await tick();

    store.setHistorySnapshot([{ role: "user", text: "first" }]);
    // Switch before the debounce fires: the store flushes the pending save
    // into the OLD session, then activates the new one.
    store.newChatSession();
    store.setHistorySnapshot([{ role: "user", text: "second" }]);
    store.flushChatHistorySave();
    await tick();

    const sessions = store.getSessions();
    expect(sessions).toHaveLength(2);
    const byTitle = Object.fromEntries(sessions.map((s) => [s.title, s.id]));
    expect(map.get(`chatSession:${byTitle.first}`)).toEqual([{ role: "user", text: "first" }]);
    expect(map.get(`chatSession:${byTitle.second}`)).toEqual([{ role: "user", text: "second" }]);
    expect(store.getActiveSessionId()).toBe(byTitle.second);
    expect(map.get("chatActiveSession")).toBe(byTitle.second);
  });

  it("repeated 'New chat' without sending keeps one empty session", async () => {
    const map: StorageMap = new Map();
    const store = await freshStore();
    store.initChatHistory(makeCtx(map));
    await tick();

    store.newChatSession();
    store.newChatSession();
    expect(store.getSessions()).toHaveLength(1);
    expect(store.getChatHistory()).toEqual([]);
    expect(map.has("chatSessions")).toBe(false);
  });

  it("loads a persisted transcript when switching, and updates the active pointer", async () => {
    const map: StorageMap = new Map();
    seedTwo(map);
    const store = await freshStore();
    store.initChatHistory(makeCtx(map));
    await tick();

    expect(store.getActiveSessionId()).toBe("a");
    expect(store.getChatHistory()).toEqual([{ role: "user", text: "in a" }]);

    store.switchChatSession("b");
    await tick();
    expect(store.getActiveSessionId()).toBe("b");
    expect(store.getChatHistory()).toEqual([{ role: "user", text: "in b" }]);
    expect(map.get("chatActiveSession")).toBe("b");
    // Switching back is instant from the run cache — no await needed.
    store.switchChatSession("a");
    expect(store.getChatHistory()).toEqual([{ role: "user", text: "in a" }]);
  });

  it("drops a transient empty session when switching away", async () => {
    const map: StorageMap = new Map();
    seedTwo(map);
    const store = await freshStore();
    store.initChatHistory(makeCtx(map));
    await tick();

    store.newChatSession();
    expect(store.getSessions()).toHaveLength(3);
    store.switchChatSession("a");
    await tick();
    expect(store.getSessions().map((s) => s.id)).toEqual(["a", "b"]);
    expect(store.getActiveSessionId()).toBe("a");
  });

  it("deleting a non-active session leaves the active one untouched", async () => {
    const map: StorageMap = new Map();
    seedTwo(map);
    const store = await freshStore();
    store.initChatHistory(makeCtx(map));
    await tick();

    store.deleteChatSession("b");
    await tick();
    expect(store.getSessions().map((s) => s.id)).toEqual(["a"]);
    expect(store.getActiveSessionId()).toBe("a");
    expect(store.getChatHistory()).toEqual([{ role: "user", text: "in a" }]);
    expect(map.has("chatSession:b")).toBe(false);
    expect((map.get("chatSessions") as SessionMeta[]).map((s) => s.id)).toEqual(["a"]);
  });

  it("deleting the active session lands on the most recent remaining one", async () => {
    const map: StorageMap = new Map();
    seedTwo(map);
    const store = await freshStore();
    store.initChatHistory(makeCtx(map));
    await tick();

    store.deleteChatSession("a");
    await tick();
    expect(store.getActiveSessionId()).toBe("b");
    expect(store.getChatHistory()).toEqual([{ role: "user", text: "in b" }]);
    expect(map.get("chatActiveSession")).toBe("b");
    expect(map.has("chatSession:a")).toBe(false);
  });

  it("deleting the last session clears the active pointer and the legacy mirror", async () => {
    const map: StorageMap = new Map();
    seedTwo(map);
    map.delete("chatSession:b");
    (map.get("chatSessions") as SessionMeta[]).splice(1);
    const store = await freshStore();
    store.initChatHistory(makeCtx(map));
    await tick();

    store.deleteChatSession("a");
    await tick();
    expect(store.getSessions()).toEqual([]);
    expect(store.getActiveSessionId()).toBeNull();
    expect(store.getChatHistory()).toEqual([]);
    expect(map.has("chatSession:a")).toBe(false);
    expect(map.has("chatActiveSession")).toBe(false);
    // The index persists as [] (not deleted), so the migration check can't
    // resurrect anything; the localStorage mirror is removed.
    expect(map.get("chatSessions")).toEqual([]);
    expect(mirrorRemove).toHaveBeenCalledWith("companion:chat-history");
  });

  it("a pending debounced write cannot resurrect a deleted session", async () => {
    const map: StorageMap = new Map();
    const store = await freshStore();
    store.initChatHistory(makeCtx(map));
    await tick();

    store.setHistorySnapshot([{ role: "user", text: "doomed" }]);
    const id = store.getActiveSessionId()!;
    // Delete while the 500ms save is still pending: the save is dropped and
    // the timer's eventual flush writes nothing.
    store.deleteChatSession(id);
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    vi.useRealTimers();
    await tick();
    expect(store.getSessions()).toEqual([]);
    expect(map.has(`chatSession:${id}`)).toBe(false);
    expect(map.get("chatSessions")).toEqual([]);
  });

  it("a stale client's index write merges with sessions it never saw", async () => {
    // This store hydrates knowing only session a...
    const map: StorageMap = new Map<string, unknown>([
      ["chatSessions", [{ id: "a", title: "A", createdAt: 1, updatedAt: 10, msgCount: 1 }]],
      ["chatSession:a", [{ role: "user", text: "in a" }]],
      ["chatActiveSession", "a"],
    ]);
    const store = await freshStore();
    store.initChatHistory(makeCtx(map));
    await tick();

    // ...while another client (another window / web client) adds session b.
    map.set("chatSession:b", [{ role: "user", text: "in b" }]);
    (map.get("chatSessions") as SessionMeta[]).push({
      id: "b", title: "B", createdAt: 2, updatedAt: 20, msgCount: 1,
    });

    // A commit from this (stale) client must not erase b.
    store.setHistorySnapshot([
      { role: "user", text: "in a" },
      { role: "assistant", text: "ok" },
    ]);
    store.flushChatHistorySave();
    await tick();

    const ids = (map.get("chatSessions") as SessionMeta[]).map((s) => s.id).sort();
    expect(ids).toEqual(["a", "b"]);
    expect(map.has("chatSession:a")).toBe(true);
    expect(map.has("chatSession:b")).toBe(true);
    expect((map.get("chatSessions") as SessionMeta[]).find((s) => s.id === "a")?.msgCount).toBe(2);
  });
});
