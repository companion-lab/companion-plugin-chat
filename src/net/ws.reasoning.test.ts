// Tests for the RouterClient speech guard (net/ws.ts): reasoning must reach
// onThinking (display) and never onToken (TTS reads that stream), whether the
// server sends it in a dedicated field or inlines it in the content as
// <think> tags.

import { afterEach, describe, expect, it, vi } from "vitest";

// HTTP is the only seam: the real RouterClient → OpenAIProvider → SSE path
// runs end to end against scripted chat/completions answers.
vi.mock("./fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./fetch")>();
  return { ...actual, doFetch: vi.fn() };
});

import { doFetch } from "./fetch";
import { RouterClient, type ClientEvents } from "./ws";

afterEach(() => {
  delete (globalThis as any).__companion_host__;
  vi.mocked(doFetch).mockReset();
});

// A streamed chat/completions answer: a role bookend, one frame per delta, a
// finish frame, then [DONE].
function sse(deltas: Array<Record<string, unknown>>): Response {
  const frames = [
    { choices: [{ delta: { role: "assistant", content: "" } }] },
    ...deltas.map((delta) => ({ choices: [{ delta }] })),
    { choices: [{ delta: {}, finish_reason: "stop" }] },
  ];
  const body =
    frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

const text = (content: string) => ({ content });

// A non-streamed answer. Preserve the upstream two-response fixture; explicit
// JSON is consumed directly, so only its first response is now needed.
function json(content: string): Response[] {
  const make = () =>
    new Response(
      JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  return [make(), make()];
}

// Runs one turn against the scripted answers and returns what the client
// delivered per channel, plus the request bodies it sent.
async function turn(responses: Response[]) {
  vi.mocked(doFetch).mockImplementation(async () => responses.shift()!);
  const client = new RouterClient("openai", "http://llm.test", "key", "glm-test");
  const tokens: string[] = [];
  const thinking: string[] = [];
  const done = vi.fn();
  const events: ClientEvents = {
    onToken: (t) => tokens.push(t),
    onThinking: (t) => thinking.push(t),
    onData: () => {},
    onDone: done,
    onError: (e) => {
      throw e;
    },
  };
  await client.chat([{ role: "user", content: "hi" }], events);
  const bodies = vi.mocked(doFetch).mock.calls.map(([, init]) =>
    JSON.parse(init.body as string),
  );
  return { tokens, thinking, done, bodies };
}

describe("RouterClient speech guard", () => {
  it("never speaks reasoning a server inlines in the content", async () => {
    const { tokens, thinking, done } = await turn([
      sse([text("<think>"), text("The user said hi."), text("</think>"), text("\n\n"), text("Hi!")]),
    ]);
    expect(tokens).toEqual(["Hi!"]);
    expect(thinking.join("")).toBe("The user said hi.");
    expect(done).toHaveBeenCalledWith("Hi!", undefined);
  });

  it("still never speaks reasoning a server sends in its own field", async () => {
    const { tokens, thinking, done } = await turn([
      sse([{ reasoning_content: "The user said hi." }, text("Hi!")]),
    ]);
    expect(tokens).toEqual(["Hi!"]);
    expect(thinking.join("")).toBe("The user said hi.");
    // Field reasoning keeps riding onDone's second argument (replayed to the
    // server on later turns) — it is only the speech it must stay off.
    expect(done).toHaveBeenCalledWith("Hi!", "The user said hi.");
  });

  it("keeps reasoning out of speech between tool calls", async () => {
    // A frontend-registered tool arms the tool loop, so the model gets a
    // second step — where a thinking model reasons again before replying.
    (globalThis as any).__companion_host__ = {
      tools: {
        get: () =>
          new Map([
            [
              "test__ping",
              {
                name: "ping",
                description: "ping the test server",
                inputSchema: { type: "object" },
                execute: async () => "pong",
              },
            ],
          ]),
      },
    };
    const { tokens, thinking, done, bodies } = await turn([
      sse([
        text("<think>"),
        text("I need the ping tool."),
        text("</think>"),
        text("\n\n"),
        {
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              type: "function",
              function: { name: "test__ping", arguments: "{}" },
            },
          ],
        },
      ]),
      sse([
        text("<think>"),
        text("Pong came back."),
        text("</think>"),
        text("\n\n"),
        text("All set!"),
      ]),
    ]);
    expect(tokens).toEqual(["All set!"]);
    expect(thinking.join("")).toBe("I need the ping tool.Pong came back.");
    expect(done).toHaveBeenCalledWith("All set!", undefined);
    // Only the speech is cut: what goes back on the wire within the turn is
    // the model's own wording, untouched.
    expect(bodies[1].messages.at(-2)).toMatchObject({
      role: "assistant",
      content: "<think>I need the ping tool.</think>\n\n",
    });
  });

  it("applies the same cut when the server answers without streaming", async () => {
    const { tokens, thinking, done } = await turn(
      json("<think>quick one</think>\n\nHi!"),
    );
    expect(tokens).toEqual(["Hi!"]);
    expect(thinking.join("")).toBe("quick one");
    expect(done).toHaveBeenCalledWith("Hi!", undefined);
  });

  it("delivers a reply without reasoning exactly as the provider sent it", async () => {
    const { tokens, thinking, done } = await turn([
      sse([text("Hel"), text("lo "), text("there!")]),
    ]);
    expect(tokens).toEqual(["Hel", "lo ", "there!"]);
    expect(thinking).toEqual([]);
    expect(done).toHaveBeenCalledWith("Hello there!", undefined);
  });

  it("still delivers a '<' that ends the reply", async () => {
    // Held back as a possible tag start, then released when the turn ends.
    const { tokens, done } = await turn([sse([text("5 "), text("<")])]);
    expect(tokens).toEqual(["5 ", "<"]);
    expect(done).toHaveBeenCalledWith("5 <", undefined);
  });
});
