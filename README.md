# companion-plugin-chat

The avatar's AI conversation: provider chat with tool loop, streaming TTS/STT speech, wake word, clarifying questions, and the Persona/Connection settings sections.

One of the official feature plugins for **Companion**, a plugin-based desktop
companion app (Tauri + React). A plugin is a `manifest.json` plus an optional
bundled React frontend and an optional Rust cdylib backend; see the
companion-tauri repository (`app/PLUGINS.md`) for the full plugin format and
host API documentation.

## Layout

| Path | Contents |
|---|---|
| `manifest.json` | Plugin metadata: id, ABI version, permissions, entry points |
| `src/` | React frontend source (bundled with esbuild at build time) |
| (frontend-only — no Rust backend) |

React is never bundled into the plugin: `react` / `react-dom` are aliased to
the host's copies at build time, so plugin frontends always match the app.

## Building

Install dependencies first (pulls `@companion-lab/plugin` from npm and `companion-plugin-sdk` from crates.io):

```bash
npm install
```


The `companion-cli` CLI ([npm](https://www.npmjs.com/package/companion-cli),
install with `npm install -g companion-cli`) bundles the frontend
(and builds the Rust backend when present) into a zip importable via the app's
**Settings → Plugins → Import plugin…**:

```bash
companion-cli build /path/to/companion-plugin-chat --backend
  
```

Install dependencies first if you use a package manager lockfile
(`pnpm install` / `npm install`).

## Downloading releases

CI builds installable zips on every push to `main` (the "Build plugin"
workflow). To publish a release, push a tag matching the version in
`manifest.json`:

```bash
git tag v0.1.0 && git push origin v0.1.0
```

The release gets one zip per platform — download the one for your machine
and import it in the Companion app via **Settings → Plugins → Import
plugin…**:

| File | Platform |
|---|---|
| `chat-0.1.0.zip` | All platforms (frontend-only) |

Non-tag runs of the workflow publish the same zips as run artifacts for
testing. CI never touches the zips committed under `dist/`.

## Tool-loop budgets

Provider configuration accepts an optional `toolBudget` policy. Defaults are
8 action-bearing steps, 16 attempted tool invocations and 8 provider retries
per turn. Overrides must be positive finite safe integers; invalid policies
are rejected before tool discovery or HTTP requests. Each turn snapshots its
policy. No settings UI or persistent settings schema changes are required.

```ts
const provider = createProvider("openai", {
  url, apiKey, model,
  toolBudget: {
    maxActionSteps: 12,
    maxToolCalls: 24,
    maxProviderRetries: 4,
  },
});
```

The same policy can be passed as the optional sixth `RouterClient` constructor
argument. Text-only progress nudges and compatibility retries do not consume
action-bearing steps. Synthesis does not consume an action step. An oversized
batch is rejected in full before dispatch; previous side effects are not
transactional and cannot be rolled back. Exhaustion stops tool dispatch and
provides accumulated results plus the stop reason for one synthesis-only
stage. Repeated terminal tool calls are ignored; usable text is retained, or a
bounded limit message is returned without asserting unknown outcomes. Retry
exhaustion returns that local limit message without another provider request.
Transport and execution errors remain errors. No action is automatically
replayed during response-format fallback.

## Turn phases and deadlines

`RouterClient` owns one active chat turn. Starting another turn or calling
`cancel()` aborts that owner's signal and settles its callbacks even if the
provider ignores cancellation. Late tokens, data, usage and completion from a
retired turn are ignored. Operator cancellation calls `onAbort` without
inventing an assistant utterance. Its optional information reports
`backendMayContinue` when a backend tool was in flight; this does not promise
remote rollback or cancellation of an already-dispatched backend call.

The optional seventh constructor argument configures turn deadlines in
milliseconds; the sixth remains the tool-loop budget policy. Defaults:

| Deadline | Milliseconds |
|---|---:|
| First model progress / prefill | 180000 |
| Stream inactivity after progress | 60000 |
| Tool operation / discovery | 300000 |
| Cumulative human wait | 330000 |
| Active computation per turn | 600000 |

Overrides must be positive integer milliseconds within the timer range
(2147483647 maximum). Human wait pauses the active-computation clock and has
its own finite cumulative bound. Protocol activity, including reasoning-only
frames, counts as model progress. A new model request gets its own prefill
window; continuous activity still cannot extend the active-turn safety cap.
The ask_user backstop releases timers/listeners on answer, skip, cancellation
or handler failure. Timeouts use `onError`; normal tool-loop action exhaustion
retains its synthesis-only completion behavior.

These policies apply to Router chat turns. Plain history completion continues
to use the caller-provided AbortSignal. No history journal, UI ownership or
persistent settings schema change is included here.

The effective tool wait is bounded by the smaller of the remaining active-turn
budget and the tool deadline. The 300s default accommodates ordinary permission
and approval waits; it does not extend backend deadlines or guarantee rollback.

Terminal notifications (`onAbort`, `onError`, `onDone`) run after the old turn's
state, timers and abort listener have been retired. Synchronous callback throws
are logged without the thrown payload and do not produce another notification;
asynchronous work started by a callback remains the caller's responsibility.
If aborting a predecessor synchronously starts a newer chat, the superseded
intermediate `chat()` returns without invoking any of its handlers. Newest wins.

## Response format compatibility

All providers use the actual response format for chat and plain completion,
independently of requested streaming. Explicit JSON and event-stream media types
remain authoritative. Missing or ambiguous headers use one reader and inspect
at most 4096 prefix bytes / 4096 reads, including fragmented BOM/whitespace and
SSE data/event/id/retry/comment prefixes. Consumed chunks are replayed unchanged;
there is no clone/tee or whole-body detection buffer. One incoming transport
chunk can exceed the inspected prefix size and is retained without copying.
Unknown, exhausted or truncated prefixes fail explicitly. Format detection and
malformed/empty SSE never resend HTTP or replay actions after reading content.
Existing bounded HTTP/transport compatibility retries remain in place. Readers
and abort listeners are released on completion, cancellation or parser failure.
