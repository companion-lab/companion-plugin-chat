import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAIProvider } from "./providers/openai";
import { AnthropicProvider } from "./providers/anthropic";
import { GeminiProvider } from "./providers/gemini";
import { MCP_MAX_STEPS } from "./loop";
const m = vi.hoisted(() => ({
  fetch: vi.fn(),
  execute: vi.fn(),
  reply: null as any,
}));
vi.mock("./fetch", async (original) => ({
  ...(await original<any>()),
  doFetch: m.fetch,
  canStream: (res: any) => !res.nonStream,
}));
vi.mock("./sse", async (original) => ({
  ...(await original<any>()),
  readSse: async (res: any, signal: AbortSignal, cb: any) => {
    for (const chunk of res.chunks) {
      signal.throwIfAborted();
      cb(JSON.stringify(chunk));
    }
  },
}));
vi.mock("./tools", async (original) => ({
  ...(await original<any>()),
  fetchMcpTools: async () => [
    {
      qualified: "catalog__read",
      name: "read",
      description: "Synthetic read",
      schema: { type: "object", properties: {} },
    },
  ],
  mcpSystemHint: () => "",
  execMcpCall: m.execute,
  isToolDisabled: () => false,
}));

type Call = { name: string; args?: object };
function response(kind: string, calls: Call[] = [], text = "") {
  let chunks: any[];
  if (kind === "openai")
    chunks = [
      {
        choices: [
          {
            delta: {
              content: text,
              tool_calls: calls.map((c, i) => ({
                index: i,
                id: `c${i}`,
                type: "function",
                function: {
                  name: c.name,
                  arguments: JSON.stringify(c.args ?? {}),
                },
              })),
            },
          },
        ],
      },
    ];
  else if (kind === "anthropic")
    chunks = [
      ...(text
        ? [
            {
              type: "content_block_start",
              index: 99,
              content_block: { type: "text" },
            },
            {
              type: "content_block_delta",
              index: 99,
              delta: { type: "text_delta", text },
            },
          ]
        : []),
      ...calls.flatMap((c, i) => [
        {
          type: "content_block_start",
          index: i,
          content_block: { type: "tool_use", id: `c${i}`, name: c.name },
        },
        {
          type: "content_block_delta",
          index: i,
          delta: {
            type: "input_json_delta",
            partial_json: JSON.stringify(c.args ?? {}),
          },
        },
      ]),
    ];
  else
    chunks = [
      {
        candidates: [
          {
            content: {
              parts: [
                ...(text ? [{ text }] : []),
                ...calls.map((c) => ({
                  functionCall: { name: c.name, args: c.args ?? {} },
                })),
              ],
            },
          },
        ],
      },
    ];
  const raw =
    kind === "openai"
      ? {
          choices: [
            {
              message: {
                content: text,
                tool_calls: calls.map((c, i) => ({
                  id: `c${i}`,
                  type: "function",
                  function: {
                    name: c.name,
                    arguments: JSON.stringify(c.args ?? {}),
                  },
                })),
              },
            },
          ],
        }
      : kind === "anthropic"
        ? {
            content: [
              ...(text ? [{ type: "text", text }] : []),
              ...calls.map((c, i) => ({
                type: "tool_use",
                id: `c${i}`,
                name: c.name,
                input: c.args ?? {},
              })),
            ],
          }
        : chunks[0];
  return {
    ok: true,
    body: new ReadableStream({
      start(c) {
        c.close();
      },
    }),
    chunks,
    json: async () => raw,
    nonStream: false,
    headers: new Headers({ "content-type": "text/event-stream" }),
  };
}
const calls = (count: number) =>
  Array.from({ length: count }, (_, n) => ({
    name: "catalog__read",
    args: { n },
  }));
const constructors = {
  openai: OpenAIProvider,
  anthropic: AnthropicProvider,
  gemini: GeminiProvider,
};
beforeEach(() => {
  m.fetch.mockReset();
  m.execute.mockReset();
  m.execute.mockResolvedValue('{"found":true}');
  m.reply = null;
  (globalThis as any).__companion_host__ = { reply: { get: () => m.reply } };
});
afterEach(() => {
  delete (globalThis as any).__companion_host__;
});
type ProviderKind = keyof typeof constructors;
const providerCases: Array<{
  kind: ProviderKind;
  Provider: (typeof constructors)[ProviderKind];
}> = [
  { kind: "openai", Provider: OpenAIProvider },
  { kind: "anthropic", Provider: AnthropicProvider },
  { kind: "gemini", Provider: GeminiProvider },
];
describe.each(providerCases)("$kind action boundary", ({ kind, Provider }) => {
  const run = (signal = new AbortController().signal) =>
    new Provider({
      url: "http://localhost",
      apiKey: "",
      model: "synthetic",
    }).chat({
      messages: [{ role: "user", content: "Read synthetic data" }],
      signal,
      onToken: vi.fn(),
    });
  const offeredOrdinaryTools = (body: any) =>
    kind === "openai"
      ? body.tools?.some((t: any) => t.function?.name === "catalog__read")
      : kind === "anthropic"
        ? body.tools?.some((t: any) => t.name === "catalog__read")
        : body.tools?.some((t: any) =>
            t.functionDeclarations?.some(
              (f: any) => f.name === "catalog__read",
            ),
          );
  it("synthesizes after the last allowed action iteration", async () => {
    let n = 0;
    m.fetch.mockImplementation(async (_url, req) => {
      const final = n++ === MCP_MAX_STEPS;
      if (final) expect(offeredOrdinaryTools(JSON.parse(req.body))).toBeFalsy();
      return response(kind, final ? [] : calls(1), final ? "done" : "");
    });
    expect((await run()).text).toBe("done");
    expect(m.execute).toHaveBeenCalledTimes(MCP_MAX_STEPS);
    expect(m.fetch).toHaveBeenCalledTimes(MCP_MAX_STEPS + 1);
  });
  it("rejects ordinary tools on the final request without dispatch", async () => {
    m.fetch.mockImplementation(async () => response(kind, calls(1)));
    expect((await run()).text).toContain("limit reached");
    expect(m.execute).toHaveBeenCalledTimes(MCP_MAX_STEPS);
    expect(m.fetch).toHaveBeenCalledTimes(MCP_MAX_STEPS + 1);
  });
  it("preflights an oversized first batch before any dispatch", async () => {
    m.fetch.mockResolvedValue(response(kind, calls(17)));
    expect((await run()).text).toContain("entire batch");
    expect(m.fetch).toHaveBeenCalledTimes(2);
    expect(m.execute).not.toHaveBeenCalled();
  });
  it("rejects all three calls when only two remain", async () => {
    m.fetch
      .mockResolvedValueOnce(response(kind, calls(14)))
      .mockResolvedValueOnce(response(kind, calls(3)))
      .mockResolvedValueOnce(
        response(
          kind,
          [],
          "Completed the first part; remaining actions were not performed.",
        ),
      );
    expect((await run()).text).toContain(
      "remaining actions were not performed",
    );
    expect(m.fetch).toHaveBeenCalledTimes(3);
    expect(m.execute).toHaveBeenCalledTimes(14);
  });
  it("accepts an exact-fit batch then synthesizes without more tools", async () => {
    m.fetch
      .mockResolvedValueOnce(response(kind, calls(14)))
      .mockResolvedValueOnce(response(kind, calls(2)))
      .mockImplementationOnce(async (_url, req) => {
        expect(offeredOrdinaryTools(JSON.parse(req.body))).toBeFalsy();
        return response(kind, [], "done");
      });
    expect((await run()).text).toBe("done");
    expect(m.execute).toHaveBeenCalledTimes(16);
  });
  it("checks cancellation between dispatches", async () => {
    const ac = new AbortController();
    m.fetch.mockResolvedValue(response(kind, calls(2)));
    m.execute.mockImplementationOnce(async () => {
      ac.abort();
      return "first result";
    });
    await expect(run(ac.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(m.execute).toHaveBeenCalledTimes(1);
  });
  it("deduplicates alarm creates before reserving batch budget", async () => {
    const duplicate = {
      name: "alarms__alarm_create",
      args: { hour: 10, minute: 5 },
    };
    m.fetch
      .mockResolvedValueOnce(response(kind, calls(14)))
      .mockResolvedValueOnce(response(kind, [duplicate, duplicate, duplicate]))
      .mockResolvedValueOnce(response(kind, [], "done"));
    expect((await run()).text).toBe("done");
    expect(m.execute).toHaveBeenCalledTimes(15);
  });
  it("retains tool execution and the final reply on JSON/non-stream fallback", async () => {
    let n = 0;
    m.fetch.mockImplementation(async () => ({
      ...response(
        kind,
        n++ < MCP_MAX_STEPS ? calls(1) : [],
        n > MCP_MAX_STEPS ? "done" : "",
      ),
      nonStream: true,
      headers: new Headers({ "content-type": "application/json" }),
    }));
    expect((await run()).text).toBe("done");
    expect(m.execute).toHaveBeenCalledTimes(8);
    expect(m.fetch).toHaveBeenCalledTimes(9);
  });
  it("accepts a final refusal without a keyword fallback dispatch", async () => {
    let n = 0;
    m.fetch.mockImplementation(async () =>
      n++ < MCP_MAX_STEPS
        ? response(kind, calls(1))
        : response(kind, [], "Unable to finish the remaining actions"),
    );
    const result = await run();
    expect(result.text).toBe("Unable to finish the remaining actions");
    expect(result.mcpCalls).toHaveLength(8);
    expect(m.execute).toHaveBeenCalledTimes(8);
  });
  it("rejects extra ordinary tools even on JSON terminal fallback", async () => {
    m.fetch.mockImplementation(async () => ({
      ...response(kind, calls(1)),
      nonStream: true,
      headers: new Headers({ "content-type": "application/json" }),
    }));
    expect((await run()).text).toContain("limit reached");
    expect(m.execute).toHaveBeenCalledTimes(8);
    expect(m.fetch).toHaveBeenCalledTimes(9);
  });
  it("falls back from rejected final reply shaping without reopening tools", async () => {
    m.reply = {
      toolName: "synthetic_reply",
      schema: { type: "object", properties: { text: { type: "string" } } },
    };
    let action = 0;
    m.fetch.mockImplementation(async (_url, req) => {
      const b = JSON.parse(req.body);
      if (action++ < MCP_MAX_STEPS) return response(kind, calls(1));
      expect(offeredOrdinaryTools(b)).toBeFalsy();
      const shaped =
        kind === "openai"
          ? b.tool_choice?.type === "function"
          : kind === "anthropic"
            ? b.tool_choice?.type === "tool"
            : !!b.generationConfig?.responseSchema;
      if (shaped)
        return {
          ok: false,
          status: 400,
          text: async () => "Unsupported reply shape",
        };
      return response(kind, [], "Unable to finish remaining actions");
    });
    expect((await run()).text).toBe("Unable to finish remaining actions");
    expect(m.execute).toHaveBeenCalledTimes(8);
    expect(m.fetch.mock.calls.length).toBeLessThanOrEqual(MCP_MAX_STEPS + 4);
  });
  it("parses a readable plain JSON response without treating it as SSE", async () => {
    let n = 0;
    m.fetch.mockImplementation(async () => {
      const done = n++ === MCP_MAX_STEPS;
      const synthetic = response(
        kind,
        done ? [] : calls(1),
        done ? "done" : "",
      );
      return new Response(JSON.stringify(await synthetic.json()), {
        headers: { "content-type": "application/json" },
      });
    });
    expect((await run()).text).toBe("done");
    expect(m.execute).toHaveBeenCalledTimes(8);
    expect(m.fetch).toHaveBeenCalledTimes(9);
  });
  it("switches an unreadable SSE transport to a bounded JSON request", async () => {
    m.fetch.mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ "content-type": "text/event-stream" }),
      nonStream: true,
      json: async () => {
        throw Error("not JSON");
      },
    });
    let n = 0;
    m.fetch.mockImplementation(async (_url, req) => {
      const b = JSON.parse(req.body);
      const done = n++ === MCP_MAX_STEPS;
      if (kind !== "gemini") expect(b.stream).toBe(false);
      else expect(_url).toContain(":generateContent?");
      return {
        ...response(kind, done ? [] : calls(1), done ? "done" : ""),
        nonStream: true,
        headers: new Headers({ "content-type": "application/json" }),
      };
    });
    expect((await run()).text).toBe("done");
    expect(m.execute).toHaveBeenCalledTimes(8);
    expect(m.fetch).toHaveBeenCalledTimes(10);
  });
  it("permits only reply shaping on the terminal request", async () => {
    m.reply = {
      toolName: "synthetic_reply",
      schema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    };
    let n = 0;
    m.fetch.mockImplementation(async (_url, req) => {
      if (n++ < MCP_MAX_STEPS) return response(kind, calls(1));
      expect(offeredOrdinaryTools(JSON.parse(req.body))).toBeFalsy();
      return kind === "gemini"
        ? response(kind, [], '{"text":"done"}')
        : response(kind, [{ name: "synthetic_reply", args: { text: "done" } }]);
    });
    expect((await run()).text).toBe("done");
    expect(m.execute).toHaveBeenCalledTimes(8);
  });
});
