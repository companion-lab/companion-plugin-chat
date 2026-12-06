// Chat transcript store, session-aware. Port of the host's
// app/src/chat-history.ts, extended with multiple sessions: an index of
// session metas + one transcript key per session, so past conversations can
// be revisited (SessionList.tsx) instead of one flat history.
//
// Storage layout (ctx.storage, manifest permission: storage):
// - "chatSessions"      → SessionMeta[] (index; the list UI reads only this)
// - "chatSession:{id}"  → Msg[] (one transcript per session, sanitized)
// - "chatActiveSession" → the active session id
// One-time migration: when "chatSessions" is still absent, the legacy single
// transcript (plugin storage "chatHistory", itself once migrated from the
// host's localStorage "companion:chat-history") becomes the first session and
// the old key is removed. The localStorage mirror stays as the recovery copy
// of the active session's transcript, same as before.
//
// Plugin storage is async, so the panel reads a module snapshot
// (useSyncExternalStore) that hydrates once the storage read lands. Writes
// update the snapshot immediately and persist debounced (the panel used to
// own the 500ms debounce; it moved here so a save is always keyed to the
// session that was active when it was scheduled — switching sessions flushes
// first, so a pending write can never land in the wrong transcript).

import type { PluginContext } from "@companion-lab/plugin";
import { tauriListen } from "./tauri";
import { PERSIST_KEEP_BUDGET_BASE64 } from "./net/attachments";
import type { VideoFrame } from "./net/protocol";

// A history entry is a chat message, or — with role "system" + kind
// "compact" — the auto-compact summary note (net/compact.ts): it renders as
// a collapsed divider, stays out of the memory backfill, and buildWire
// turns it into the summary user message instead of re-sending the older
// messages it stands for.
//
// User entries may carry file attachments. `dataBase64` is kept only while
// it's fresh (see stripAttachmentsForPersist): the persisted copy keeps the
// bytes for recent attachment-bearing messages within a small budget and
// drops them from older ones — the chip keeps showing name/mime and the wire
// degrades those to a text note (context.ts buildWire). Video attachments
// carry `frames` (keyframes) under the same budget.
export type MsgAttachment = {
  name: string;
  mime: string;
  size: number;
  dataBase64?: string;
  frames?: VideoFrame[];
};

import { type TurnRecord, boundedText, sanitizeTurnRecord } from "./turn-journal";
export type { ToolObservation, TurnRecord } from "./turn-journal";

export type Msg = {
  role: "user" | "assistant" | "system";
  text: string;
  kind?: "compact" | "turn-context";
  /** Lifecycle metadata, never a spoken/stored assistant utterance. */
  completion?: "interrupted" | "failed";
  turnId?: string;
  /** Associated ordinary transcript entries supply bounded historical dialogue
   * alongside receipt-only terminal records. Trimmed facts cannot be recovered. */
  contextOnly?: boolean;
  /** Durable silent journal; recovered as interrupted on cold load. */
  pending?: boolean;
  pendingTruncated?: boolean;
  turnRecord?: TurnRecord;
  attachments?: MsgAttachment[];
  /** Assistant only: the model's reasoning_content from thinking models.
   *  Display-only today, but kept so later turns replay it — some
   *  OpenAI-compatible servers (GLM/Z.ai) reject history whose earlier
   *  assistant messages don't carry it back (HTTP 400, see
   *  net/providers/openai.ts padMissingReasoning). */
  reasoning?: string;
};

/** Preserve actual output separately from normal interruption state. */
export function interruptedReply(partialText: string): Msg {
  return { role: "assistant", text: partialText, completion: "interrupted" };
}

export function failedReply(partialText: string): Msg {
  return { role: "assistant", text: partialText, completion: "failed" };
}

/** Unfinished replies are not completed memories, including restart backfill. */
export function isMemoryMessage(m: Msg): boolean {
  return m.role !== "system" && !m.completion && !!m.text.trim();
}

function sanitizeCompletion(m: Msg): Msg {
  const {
    completion: raw,
    turnRecord,
    turnId,
    contextOnly,
    pending: _pending,
    ...rest
  } = m;
  const association = {
    ...(typeof turnId === "string" && turnId ? { turnId } : {}),
    ...(contextOnly === true ? { contextOnly: true } : {}),
  };
  if (m.role !== "assistant") return { ...rest, ...association };
  let completion = raw === "interrupted" || raw === "failed" ? raw : undefined;
  let text = m.text;
  // Migrate only the exact suffix emitted by the older interruption implementation. User
  // quotes and markers inside a completed sentence remain ordinary text.
  for (const [marker, status] of [
    ["[Response interrupted by user.]", "interrupted"],
    ["[Response failed before completion.]", "failed"],
  ] as const) {
    if (!completion && (text === marker || text.endsWith("\n\n" + marker))) {
      completion = status;
      text = text.slice(0, -marker.length).replace(/\n\n$/, "");
    }
  }
  const validRecord = sanitizeTurnRecord(turnRecord);
  return {
    ...rest,
    ...association,
    text,
    ...(completion ? { completion } : {}),
    ...(completion && validRecord ? { turnRecord: validRecord } : {}),
  };
}

export const MAX_STORED_MSGS = 100;

// A session's list entry. `msgCount` rides along so the picker can offer an
// immediate delete for empty sessions and a confirmed one otherwise, without
// reading every transcript from storage.
export type SessionMeta = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  msgCount: number;
};

// ctx.storage keys.
const SESSIONS_KEY = "chatSessions";
const SESSION_KEY_PREFIX = "chatSession:";
const ACTIVE_KEY = "chatActiveSession";
// Legacy single-transcript keys — read once during migration, then removed
// (plugin storage key) / kept as a mirror (localStorage key).
const LEGACY_STORAGE_KEY = "chatHistory";
const LEGACY_STORE_KEY = "companion:chat-history";

export const NEW_SESSION_TITLE = "New chat";
const TITLE_MAX_CHARS = 48;
const SAVE_DEBOUNCE_MS = 500;

let ctxRef: PluginContext | null = null;
// Session index as the panel/picker sees it. Includes the transient empty
// session created by newChatSession (never persisted until it has messages).
let sessions: SessionMeta[] = [];
let activeId: string | null = null;
// Active session's transcript (the panel's snapshot).
let snapshot: Msg[] = [];
let hydrated = false;
// Transcripts already loaded this run — instant session switches without a
// storage round-trip.
const cache = new Map<string, Msg[]>();
// Ids known to have a transcript in plugin storage (from the stored index or
// written by us). The persisted index only ever lists these.
const persistedIds = new Set<string>();
// Pending debounced save, keyed to the session active when it was scheduled.
let pendingSave: { id: string; msgs: Msg[] } | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

// Plugin storage is a whole-file read/modify/write per key, and the web
// bridge dispatches ops concurrently — parallel writes clobber each other
// (a remove landing after untracked sets erases them, verbatim). Every
// multi-key persist this store makes is therefore ONE serialized queue
// entry: ops run strictly in order, each seeing the previous one's effects.
let writeQueue: Promise<unknown> = Promise.resolve();

function enqueueWrite<T>(op: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(op);
  writeQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

const listeners = new Set<() => void>();
const sessionListeners = new Set<() => void>();

function notify(): void {
  for (const l of [...listeners]) {
    try {
      l();
    } catch {
      /* listener errors must not break the store */
    }
  }
}

function notifySessions(): void {
  for (const l of [...sessionListeners]) {
    try {
      l();
    } catch {
      /* listener errors must not break the store */
    }
  }
}

/** Validate an array of unknown objects into the stored Msg shape (exported
 *  for tests; initChatHistory and switchChatSession apply it to whatever
 *  storage returns). */
export function sanitize(parsed: unknown): Msg[] {
  if (!Array.isArray(parsed)) return [];
  const recovered = new Set(parsed.filter(m => m && m.pending === true && typeof m.turnId === "string").map(m => m.turnId));
  return parsed
    .filter((m): m is Msg => {
      if (!m || typeof m !== "object" || typeof (m as Msg).text !== "string") {
        return false;
      }
      const role = (m as Msg).role;
      // "system" entries are only ever the auto-compact summary note —
      // anything else would leak into the wire unprompted.
      if (role === "system") return (m as Msg).kind === "compact";
      return role === "user" || role === "assistant";
    })
    .map(m => recovered.has(m.turnId) && !m.pending ? { ...m, contextOnly: true } : m)
    .map(sanitizeCompletion)
    .map(sanitizeAttachments)
    .slice(-MAX_STORED_MSGS);
}

/** Attachments are user-only and must carry name+mime (bytes are optional —
 *  persistence strips them from older messages). Anything malformed drops
 *  the whole attachment rather than leaking into provider requests. */
function sanitizeAttachments(m: Msg): Msg {
  if (!Array.isArray(m.attachments)) return m;
  if (m.role !== "user") {
    const { attachments: _drop, ...rest } = m;
    return rest;
  }
  const ok = m.attachments.filter(
    (a): a is MsgAttachment =>
      !!a &&
      typeof a === "object" &&
      typeof a.name === "string" &&
      !!a.name &&
      typeof a.mime === "string" &&
      !!a.mime &&
      (a.dataBase64 === undefined || typeof a.dataBase64 === "string") &&
      (a.frames === undefined ||
        (Array.isArray(a.frames) &&
          a.frames.every(
            (f) => !!f && typeof f === "object" && typeof f.dataBase64 === "string" && Number.isFinite(f.atMs),
          ))),
  );
  return ok.length ? { ...m, attachments: ok } : { ...m, attachments: undefined };
}

/** Validate the stored session index (exported for tests). */
export function sanitizeSessions(parsed: unknown): SessionMeta[] {
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const out: SessionMeta[] = [];
  for (const raw of parsed) {
    if (!raw || typeof raw !== "object") continue;
    const s = raw as Partial<SessionMeta>;
    if (typeof s.id !== "string" || !s.id || seen.has(s.id)) continue;
    seen.add(s.id);
    const created = finiteNumber(s.createdAt) ?? Date.now();
    out.push({
      id: s.id,
      title: typeof s.title === "string" && s.title ? s.title : NEW_SESSION_TITLE,
      createdAt: created,
      updatedAt: finiteNumber(s.updatedAt) ?? created,
      msgCount: Math.max(0, Math.floor(finiteNumber(s.msgCount) ?? 0)),
    });
  }
  return out;
}

function finiteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Session title from the transcript: the first user message (attachment
 *  names as fallback), collapsed and truncated. Exported for tests. */
export function deriveSessionTitle(msgs: Msg[]): string {
  const first = msgs.find((m) => m.role === "user");
  const text = (first?.text ?? "").replace(/\s+/g, " ").trim();
  const base =
    text ||
    (first?.attachments ?? [])
      .map((a) => a.name)
      .join(", ")
      .trim();
  if (!base) return NEW_SESSION_TITLE;
  if (base.length <= TITLE_MAX_CHARS) return base;
  return `${base.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…`;
}

function genId(): string {
  try {
    if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  } catch {
    /* ignore */
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function sessionKey(id: string): string {
  return `${SESSION_KEY_PREFIX}${id}`;
}

/** Union of two index views by id; per id the entry with the newer updatedAt
 *  wins (tie → the local/writer view). Clients can hold different views of
 *  the storage file (main window vs settings window vs web clients, or a
 *  view hydrated before another client's write) — merging instead of
 *  replacing keeps a stale writer from erasing sessions it never saw, which
 *  is the data-loss shape a whole-file read/modify/write storage invites.
 *  Exported for tests. */
export function mergeSessions(local: SessionMeta[], stored: SessionMeta[]): SessionMeta[] {
  const byId = new Map<string, SessionMeta>();
  for (const s of stored) byId.set(s.id, s);
  for (const s of local) {
    const prev = byId.get(s.id);
    if (!prev || s.updatedAt >= prev.updatedAt) byId.set(s.id, s);
  }
  return [...byId.values()];
}

/** Idempotent. Loads the session index + active transcript (after the
 *  one-time legacy migration) into the snapshots the panel and picker
 *  subscribe to. */
export function initChatHistory(ctx: PluginContext): void {
  if (ctxRef) return;
  ctxRef = ctx;
  startMemoryBackfill(ctx);
  void (async () => {
    try {
      const storedSessions = await ctx.storage.get<unknown>(SESSIONS_KEY);
      if (storedSessions != null) {
        const index = sanitizeSessions(storedSessions);
        const storedActive = await ctx.storage.get<unknown>(ACTIVE_KEY);
        const active =
          index.find((s) => s.id === storedActive) ??
          [...index].sort((a, b) => b.updatedAt - a.updatedAt)[0] ??
          null;
        const activeMsgs = active
          ? sanitize(await ctx.storage.get<unknown>(sessionKey(active.id)))
          : [];
        // A commit may have landed while the reads were in flight; don't
        // clobber it.
        if (hydrated) return;
        sessions = index;
        for (const s of index) persistedIds.add(s.id);
        activeId = active?.id ?? null;
        snapshot = activeMsgs;
        if (activeId) cache.set(activeId, activeMsgs.slice());
        // Available for the memory plugin's backfill request (consumed once).
        pendingBackfill = activeMsgs.slice();
        // A leftover legacy key (e.g. re-written by an older bundle still
        // running in another window) would linger forever; drop it once the
        // session model owns this storage.
        void enqueueWrite(() => ctx.storage.remove(LEGACY_STORAGE_KEY)).catch(() => {});
      } else {
        // One-time migration from the single-transcript model: the legacy
        // history (plugin storage "chatHistory", itself once migrated from
        // the host's localStorage key) becomes the first session.
        let legacy = await ctx.storage.get<unknown>(LEGACY_STORAGE_KEY);
        if (legacy == null) {
          try {
            const raw = localStorage.getItem(LEGACY_STORE_KEY);
            if (raw) legacy = JSON.parse(raw);
          } catch {
            /* ignore */
          }
        }
        const msgs = sanitize(legacy);
        if (hydrated) return;
        if (msgs.length) {
          const now = Date.now();
          const meta: SessionMeta = {
            id: genId(),
            title: deriveSessionTitle(msgs),
            createdAt: now,
            updatedAt: now,
            msgCount: msgs.length,
          };
          sessions = [meta];
          activeId = meta.id;
          persistedIds.add(meta.id);
          snapshot = msgs;
          cache.set(meta.id, msgs.slice());
          pendingBackfill = msgs.slice();
          // One queue entry: parallel storage ops race on the whole-file
          // read/modify/write and could drop each other.
          void enqueueWrite(async () => {
            await ctx.storage.set(sessionKey(meta.id), stripAttachmentsForPersist(msgs));
            await ctx.storage.set(SESSIONS_KEY, [meta]);
            await ctx.storage.set(ACTIVE_KEY, meta.id);
            // The single-transcript key would otherwise shadow the migration
            // check on every start.
            await ctx.storage.remove(LEGACY_STORAGE_KEY);
          }).catch(() => {});
        }
      }
      hydrated = true;
      notify();
      notifySessions();
    } catch (e) {
      ctx.log.warn(
        `chat history load failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  })();
}

/** Stable snapshot reference (useSyncExternalStore-friendly). */
export function getChatHistory(): Msg[] {
  return snapshot;
}

export function subscribeChatHistory(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Session index + active id for the picker (same external-store pattern). */
export function getSessions(): SessionMeta[] {
  return sessions;
}

export function getActiveSessionId(): string | null {
  return activeId;
}

export function subscribeSessions(listener: () => void): () => void {
  sessionListeners.add(listener);
  return () => sessionListeners.delete(listener);
}

function scheduleSave(msgs: Msg[]): void {
  if (!activeId) return;
  // Never persist an empty transcript for a session that has nothing in
  // storage yet — transient empty sessions don't become index entries.
  if (!msgs.length && !persistedIds.has(activeId)) return;
  pendingSave = { id: activeId, msgs };
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushChatHistorySave().catch(() => ctxRef?.log.warn("chat history save failed"));
  }, SAVE_DEBOUNCE_MS);
}

/** Write any pending debounced save now, into the session it was scheduled
 *  for. The panel calls this on unmount; switching/deleting calls it (or
 *  drops the pending save) first so a write can never land in the wrong
 *  transcript. Resolves after the write has landed (queue barrier when
 *  nothing was pending). */
export function flushChatHistorySave(): Promise<void> {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!pendingSave) return writeQueue.then(() => undefined);
  const { id, msgs } = pendingSave;
  pendingSave = null;
  return writeSession(id, msgs);
}

/** Persist one session: transcript (budget-stripped, see
 *  stripAttachmentsForPersist) + index entry (title/updatedAt/msgCount) +
 *  active pointer + legacy mirror. Only called for the active session —
 *  switching flushes before the active id changes. The three storage keys
 *  ride one serialized queue entry, but writes are sequential, not a
 *  multi-key transaction; rejection can leave a partially written snapshot. */
function writeSession(id: string, msgs: Msg[]): Promise<void> {
  const ctx = ctxRef;
  if (!ctx) return Promise.resolve();
  const persisted = stripAttachmentsForPersist(msgs);
  cache.set(id, msgs.slice());
  persistedIds.add(id);
  const now = Date.now();
  const meta = sessions.find((s) => s.id === id);
  const nextMeta: SessionMeta = {
    id,
    title: deriveSessionTitle(msgs),
    createdAt: meta?.createdAt ?? now,
    updatedAt: now,
    msgCount: msgs.length,
  };
  sessions = meta
    ? sessions.map((s) => (s.id === id ? nextMeta : s))
    : [...sessions, nextMeta];
  const index = sessions.filter((s) => persistedIds.has(s.id));
  mirrorLegacy(persisted);
  notifySessions();
  return enqueueWrite(async () => {
    // Merge against what's actually stored: another client may have written
    // sessions this view has never seen (see mergeSessions).
    const storedIndex = sanitizeSessions(await ctx.storage.get(SESSIONS_KEY));
    await ctx.storage.set(sessionKey(id), persisted);
    await ctx.storage.set(SESSIONS_KEY, mergeSessions(index, storedIndex));
    await ctx.storage.set(ACTIVE_KEY, id);
  });
}

/** Update the in-memory snapshot only (storage write happens via the
 *  debounced save). Creates the active session on the first commit when
 *  none exists (fresh install, or everything deleted) — the panel can just
 *  start typing. */
export function setHistorySnapshot(msgs: Msg[]): void {
  const trimmed = msgs.slice(-MAX_STORED_MSGS);
  if (!activeId && trimmed.length) {
    const meta: SessionMeta = {
      id: genId(),
      title: NEW_SESSION_TITLE,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      msgCount: 0,
    };
    sessions = [...sessions, meta];
    activeId = meta.id;
  }
  snapshot = trimmed;
  if (activeId) cache.set(activeId, trimmed.slice());
  hydrated = true;
  scheduleSave(trimmed);
  notify();
  notifySessions();
}

/** Snapshot + persist immediately (flushes any pending debounced save). */
export function saveChatHistory(msgs: Msg[]): Promise<void> {
  setHistorySnapshot(msgs);
  return flushChatHistorySave();
}

/** Start a fresh session and make it active. Sitting in an empty session
 *  already → no-op (no junk empty entries). Nothing is persisted until the
 *  session carries its first message. */
export function newChatSession(): void {
  if (!hydrated) return;
  void flushChatHistorySave().catch(() => ctxRef?.log.warn("chat history save failed"));
  if (activeId && snapshot.length === 0) return;
  const meta: SessionMeta = {
    id: genId(),
    title: NEW_SESSION_TITLE,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    msgCount: 0,
  };
  sessions = [...sessions, meta];
  activeId = meta.id;
  snapshot = [];
  notify();
  notifySessions();
}

/** Switch the active session. The current transcript (if dirty) is flushed
 *  into its own key first; the target's transcript comes from the run cache
 *  or is loaded async (panel shows an empty list until it lands). */
export function switchChatSession(id: string): void {
  if (!hydrated || id === activeId) return;
  if (!sessions.some((s) => s.id === id)) return;
  const flushed = flushChatHistorySave();
  void flushed.catch(() => ctxRef?.log.warn("chat history save failed"));
  // Leaving a transient empty session behind: drop it, it was never
  // persisted and there is nothing to come back to.
  if (activeId && snapshot.length === 0 && !persistedIds.has(activeId)) {
    sessions = sessions.filter((s) => s.id !== activeId);
  }
  activeId = id;
  const ctx = ctxRef;
  if (ctx) void enqueueWrite(() => ctx.storage.set(ACTIVE_KEY, id)).catch(() => {});
  const cached = cache.get(id);
  if (cached) {
    snapshot = cached;
    // Backfill not consumed yet: serve the newly active transcript.
    if (pendingBackfill?.length) pendingBackfill = snapshot.slice();
    notify();
    notifySessions();
    return;
  }
  snapshot = [];
  notify();
  notifySessions();
  void (async () => {
    try {
      // The flush's storage write lands before this read (queue barrier),
      // so the freshly committed messages are included.
      await flushed;
      const stored = await ctx?.storage.get(sessionKey(id));
      // Switched away (or store torn down) while the read was in flight.
      if (!ctx || activeId !== id) return;
      const msgs = sanitize(stored);
      cache.set(id, msgs);
      snapshot = msgs;
      if (pendingBackfill?.length) pendingBackfill = snapshot.slice();
      notify();
    } catch (e) {
      ctx?.log.warn(
        `chat session load failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  })();
}

/** Delete a session. Deleting the active one lands on the most recent
 *  remaining session (or none). Any pending debounced write for the deleted
 *  session is dropped so it can't resurrect. */
export function deleteChatSession(id: string): void {
  if (!hydrated) return;
  if (!sessions.some((s) => s.id === id)) return;
  if (pendingSave?.id === id) {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    pendingSave = null;
  }
  const wasActive = id === activeId;
  cache.delete(id);
  persistedIds.delete(id);
  sessions = sessions.filter((s) => s.id !== id);
  const ctx = ctxRef;
  const index = sessions.filter((s) => persistedIds.has(s.id));
  if (!wasActive) {
    notifySessions();
    if (ctx) {
      void enqueueWrite(async () => {
        // Merge against storage minus the deleted session (see mergeSessions).
        const storedIndex = sanitizeSessions(await ctx.storage.get(SESSIONS_KEY)).filter(
          (s) => s.id !== id,
        );
        await ctx.storage.remove(sessionKey(id));
        await ctx.storage.set(SESSIONS_KEY, mergeSessions(index, storedIndex));
      }).catch(() => {});
    }
    return;
  }
  // Active deleted: land on the most recent remaining session (or none).
  const next =
    [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
  activeId = next?.id ?? null;
  const cached = next ? cache.get(next.id) : undefined;
  snapshot = cached ?? [];
  if (cached && pendingBackfill?.length) pendingBackfill = snapshot.slice();
  if (!next) {
    // Last session gone: drop the legacy mirror too — the migration would
    // otherwise resurrect the deleted history on the next start.
    try {
      localStorage.removeItem(LEGACY_STORE_KEY);
    } catch {
      /* ignore */
    }
  }
  notify();
  notifySessions();
  // One queue entry: remove the transcript, update the index, move the
  // active pointer (or clear it when nothing remains).
  const flushed = ctx
    ? enqueueWrite(async () => {
        // Merge against storage minus the deleted session (see mergeSessions).
        const storedIndex = sanitizeSessions(await ctx.storage.get(SESSIONS_KEY)).filter(
          (s) => s.id !== id,
        );
        await ctx.storage.remove(sessionKey(id));
        await ctx.storage.set(SESSIONS_KEY, mergeSessions(index, storedIndex));
        if (next) await ctx.storage.set(ACTIVE_KEY, next.id);
        else await ctx.storage.remove(ACTIVE_KEY);
      })
    : Promise.resolve();
  if (next && !cached) {
    void (async () => {
      try {
        await flushed;
        const stored = await ctx?.storage.get(sessionKey(next.id));
        if (!ctx || activeId !== next.id) return;
        const msgs = sanitize(stored);
        cache.set(next.id, msgs);
        snapshot = msgs;
        if (pendingBackfill?.length) pendingBackfill = snapshot.slice();
        notify();
      } catch (e) {
        ctx?.log.warn(
          `chat session load failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    })();
  }
}

/** Keep the host's legacy localStorage copy in sync with the active
 *  session's persisted transcript (transition parity: inspectable in
 *  devtools, and a recovery copy when a storage write fails). The mirror
 *  never carries attachment bytes — the ~5 MB localStorage quota would fill
 *  after a couple of images. */
function mirrorLegacy(msgs: Msg[]): void {
  try {
    localStorage.setItem(LEGACY_STORE_KEY, JSON.stringify(stripAllAttachmentData(msgs)));
  } catch {
    /* ignore */
  }
}

/** A copy with every attachment byte removed (name/mime/size survive, so
 *  chips still render and the wire degrades to notes). */
export function stripAllAttachmentData(msgs: Msg[]): Msg[] {
  return msgs.map((m) =>
    m.attachments?.some((a) => a.dataBase64 || a.frames?.length)
      ? {
          ...m,
          attachments: m.attachments.map(({ dataBase64: _b, frames: _f, ...a }) => a),
        }
      : m,
  );
}

/** The budget cost of one attachment: everything that would cross the wire
 *  with bytes — base64 and keyframes. */
function attachmentCost(a: MsgAttachment): number {
  return (a.dataBase64?.length ?? 0) + (a.frames?.reduce((n, f) => n + f.dataBase64.length, 0) ?? 0);
}

/** The persisted copy keeps attachment bytes only while they're worth their
 *  storage cost: newest-first, attachment-bearing user messages keep their
 *  base64 until a cumulative budget (~2 MB) is spent; older ones drop the
 *  bytes. Recent visual context survives restarts for multi-turn follow-ups
 *  ("what did I just show you?") without storage growing unbounded. */
export function stripAttachmentsForPersist(msgs: Msg[]): Msg[] {
  let budget = PERSIST_KEEP_BUDGET_BASE64;
  const out: Msg[] = [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const original = msgs[i];
    const record = sanitizeTurnRecord(original.turnRecord);
    const text = original.pending ? boundedText(original.text, 4096) : original.text;
    const { turnRecord: _record, ...plain } = original;
    const m: Msg = { ...plain, text, ...(record ? {turnRecord:record} : {}),
      ...(text !== original.text ? {pendingTruncated:true} : {}) };
    const hasData = m.role === "user" && m.attachments?.some((a) => attachmentCost(a) > 0);
    if (!hasData) {
      out.unshift(m);
      continue;
    }
    const cost = m.attachments!.reduce((n, a) => n + attachmentCost(a), 0);
    if (cost <= budget) {
      budget -= cost;
      out.unshift(m);
    } else {
      out.unshift({
        ...m,
        attachments: m.attachments!.map(({ dataBase64: _b, frames: _f, ...a }) => a),
      });
    }
  }
  return out;
}

// ─── Memory-plugin backfill ───
// The memory plugin (vector store of past messages) asks for the existing
// history once per session, via the raw "plugin:memory:backfill-request"
// event — cross-plugin, the same channel pattern as the alarm-fired events.
// We re-emit each stored message through the same ctx.events.emit("message")
// path the live capture uses; the memory backend dedupes exact role+text
// repeats, so serving a request can never double-store. pendingBackfill is
// per-session: set at hydration (and refreshed when the user switches to a
// different transcript before the request arrives), consumed by the FIRST
// request — later requests get nothing (dedupe would catch re-emits, but
// re-embedding hundreds of messages would burn embedding API calls for
// nothing).

let pendingBackfill: Msg[] | null = null;
let backfillListenerStarted = false;

function startMemoryBackfill(ctx: PluginContext): void {
  if (backfillListenerStarted) return;
  backfillListenerStarted = true;
  void tauriListen("plugin:memory:backfill-request", () => {
    const pending = pendingBackfill;
    pendingBackfill = null;
    if (!pending?.length) return;
    // Synthetic timestamps spaced a minute apart, oldest first, so the
    // memory browser shows a plausible order. Compact markers are skipped:
    // the summary paraphrases messages the store already has.
    const now = Date.now();
    pending.forEach((m, i) => {
      if (!isMemoryMessage(m)) return;
      ctx.events.emit("message", {
        role: m.role,
        text: m.text,
        ts: now - (pending.length - 1 - i) * 60_000,
      });
    });
    ctx.log.info(`memory backfill: served ${pending.length} messages`);
  }).catch(() => {
    /* non-Tauri run — nothing to backfill */
  });
}
