import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { OpenAIProvider } from "./providers/openai";
import { AnthropicProvider } from "./providers/anthropic";
import { GeminiProvider } from "./providers/gemini";
import { RouterClient } from "./ws";
import { setAskUserHandler, clearAskUserHandler } from "./ask-user";
import type { ToolBudgetPolicy } from "./loop";
const m = vi.hoisted(() => ({ fetch: vi.fn(), execute: vi.fn() }));
vi.mock("./fetch", async (original) => ({
  ...(await original<any>()),
  doFetch: m.fetch,
}));
vi.mock("./tools", async (original) => {
  const actual = await original<any>();
  return {
    ...actual,
    fetchMcpTools: async () => [
      {
        qualified: "catalog__read",
        name: "read",
        description: "Read fixture",
        schema: { type: "object" },
      },
    ],
    mcpSystemHint: () => "",
    isToolDisabled: () => false,
    execMcpCall: (...args: any[]) =>
      args[0] === "builtin__ask_user"
        ? actual.execMcpCall(...args)
        : m.execute(...args),
  };
});
type Call = { name: string; args?: unknown };
function response(
  kind: string,
  calls: Call[] = [],
  text = "",
  json = false,
): Response {
  let raw: any, chunks: any[];
  if (kind === "openai") {
    const tool_calls = calls.map((c, i) => ({
      id: `call-${i}`,
      type: "function",
      function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
    }));
    raw = { choices: [{ message: { content: text, tool_calls } }] };
    chunks = [
      {
        choices: [
          {
            delta: {
              content: text,
              tool_calls: tool_calls.map((c, index) => ({ ...c, index })),
            },
          },
        ],
      },
    ];
  } else if (kind === "anthropic") {
    raw = {
      content: [
        { type: "text", text },
        ...calls.map((c, i) => ({
          type: "tool_use",
          id: `call-${i}`,
          name: c.name,
          input: c.args ?? {},
        })),
      ],
    };
    chunks = raw.content.flatMap((b: any, index: number) => [
      { type: "content_block_start", index, content_block: { ...b, text: "" } },
      {
        type: "content_block_delta",
        index,
        delta:
          b.type === "tool_use"
            ? {
                type: "input_json_delta",
                partial_json: JSON.stringify(b.input),
              }
            : { type: "text_delta", text: b.text },
      },
    ]);
  } else {
    raw = {
      candidates: [
        {
          content: {
            parts: [
              { text },
              ...calls.map((c) => ({
                functionCall: { name: c.name, args: c.args ?? {} },
              })),
            ],
          },
        },
      ],
    };
    chunks = [raw];
  }
  if (json)
    return new Response(JSON.stringify(raw), {
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  const bytes = new TextEncoder().encode(
    chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") +
      "data: [DONE]\n\n",
  );
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7)
          controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
}
const calls = (n: number, offset = 0) =>
  Array.from({ length: n }, (_, i) => ({
    name: "catalog__read",
    args: { n: offset + i },
  }));
const constructors = {
  openai: OpenAIProvider,
  anthropic: AnthropicProvider,
  gemini: GeminiProvider,
};
// Named typed matrices keep every independent provider/format/limit case.
const responseModes: Array<{ json: boolean }> = [
  { json: false },
  { json: true },
];
const requestModes: Array<{ disableStream: boolean }> = [
  { disableStream: false },
  { disableStream: true },
];
const completionModes: Array<{ complete: boolean }> = [
  { complete: false },
  { complete: true },
];
const jsonHeaderCases: Array<{ contentType: string | null; name: string }> = [
  "text/plain; charset=utf-8",
  "application/octet-stream",
  null,
  "text/event-stream-json",
].map((contentType) => ({
  contentType,
  name: contentType ?? "missing Content-Type",
}));
const jsonRequestCases = jsonHeaderCases.flatMap((row) =>
  requestModes.map((mode) => ({ ...row, ...mode })),
);
type Encoding = "json" | "sse";
type FormatCase = {
  encoding: Encoding;
  header: string | undefined;
  contentType: string | undefined;
  name: string;
};
const encodings: Encoding[] = ["json", "sse"];
const responseHeaders: Array<string | undefined> = [
  "explicit",
  "text/plain",
  undefined,
];
const formatCases: FormatCase[] = encodings.flatMap((encoding) =>
  responseHeaders.map((header) => ({
    encoding,
    header,
    contentType:
      header === "explicit"
        ? encoding === "sse"
          ? "text/event-stream"
          : "application/json"
        : header,
    name: `${encoding}/${header}`,
  })),
);
const formatRequestCases = formatCases.flatMap((row) =>
  requestModes.map((mode) => ({ ...row, ...mode })),
);
const malformedBodies: string[] = [
  "",
  "not a response",
  "data: not-json\n\n",
  ": only a comment\n\n",
];
const malformedCases = completionModes.flatMap((mode) =>
  malformedBodies.map((body) => ({
    ...mode,
    body,
    name: JSON.stringify(body),
  })),
);
const toolWaitCases: Array<{ ms: number; outcome: string; delay: string }> = [
  {
    ms: 60_001,
    outcome: "synthetic approval denied",
    delay: "60001ms",
  },
  {
    ms: 90_001,
    outcome: "synthetic permission denied",
    delay: "90001ms",
  },
  {
    ms: 240_000,
    outcome: "synthetic MCP-like result",
    delay: "240000ms",
  },
];
const remainingBudgetCases: Array<{ activeRemaining: boolean }> = [
  { activeRemaining: false },
  { activeRemaining: true },
];
const budgetKeys: Array<keyof ToolBudgetPolicy> = [
  "maxActionSteps",
  "maxToolCalls",
  "maxProviderRetries",
];
const invalidBudgetValues: unknown[] = [
  0,
  -1,
  1.2,
  NaN,
  Infinity,
  Number.MAX_SAFE_INTEGER + 1,
  "2",
  null,
];
const invalidBudgetCases = budgetKeys.flatMap((key) =>
  invalidBudgetValues.map((value) => ({
    key,
    value,
    name: `${key}=${String(value)}`,
  })),
);
const cfg = { url: "http://fixture.invalid", apiKey: "", model: "fixture" };
const messages = [{ role: "user" as const, content: "Read fixture items" }];
beforeEach(() => {
  m.fetch.mockReset();
  m.execute
    .mockReset()
    .mockImplementation(async (_tool, args) =>
      JSON.stringify({ result: `receipt-${args.n}` }),
    );
  delete (globalThis as any).__companion_host__;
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
describe.each(providerCases)("$kind upstream review", ({ kind, Provider }) => {
  const run = (
    toolBudget: Partial<ToolBudgetPolicy> = {
      maxActionSteps: 2,
      maxToolCalls: 4,
      maxProviderRetries: 2,
    },
  ) =>
    new Provider({ ...cfg, toolBudget }).chat({
      messages,
      signal: new AbortController().signal,
    });
  const ordinary = (body: any) =>
    kind === "openai"
      ? body.tools?.some((t: any) => t.function.name === "catalog__read")
      : kind === "anthropic"
        ? body.tools?.some((t: any) => t.name === "catalog__read")
        : body.tools?.some((t: any) =>
            t.functionDeclarations?.some(
              (f: any) => f.name === "catalog__read",
            ),
          );
  it("exact-fit call budget keeps results and explains the terminal request", async () => {
    m.fetch
      .mockResolvedValueOnce(response(kind, calls(2)))
      .mockImplementationOnce(async (_url, req) => {
        const body = JSON.parse(req.body);
        expect(ordinary(body)).toBeFalsy();
        expect(req.body).toContain("Tool invocation limit reached");
        expect(req.body).toContain("receipt-0");
        expect(req.body).toContain("receipt-1");
        expect(req.body).toContain("unknown outcomes");
        return response(
          kind,
          [],
          "Both reads returned data; no other actions were performed.",
        );
      });
    expect((await run({ maxToolCalls: 2, maxActionSteps: 5 })).text).toContain(
      "Both reads",
    );
    expect(m.execute).toHaveBeenCalledTimes(2);
    expect(m.fetch).toHaveBeenCalledTimes(2);
  });
  it("rejects all three calls with two slots remaining then synthesizes from prior results", async () => {
    m.fetch
      .mockResolvedValueOnce(response(kind, calls(2)))
      .mockResolvedValueOnce(response(kind, calls(3, 10)))
      .mockImplementationOnce(async (_url, req) => {
        expect(ordinary(JSON.parse(req.body))).toBeFalsy();
        expect(req.body).toContain("entire batch of 3");
        expect(req.body).toContain("2 slots remaining");
        expect(req.body).toContain("receipt-0");
        expect(req.body).not.toContain('"n":10');
        return response(
          kind,
          [],
          "Items 0 and 1 were read; items 10–12 were not attempted.",
        );
      });
    expect((await run({ maxToolCalls: 4, maxActionSteps: 6 })).text).toContain(
      "not attempted",
    );
    expect(m.execute.mock.calls.map((c) => c[1].n)).toEqual([0, 1]);
    expect(m.fetch).toHaveBeenCalledTimes(3);
  });
  it.each(
    responseModes.map((row) => ({
      ...row,
      name: row.json ? "JSON" : "real SSE",
    })),
  )(
    "terminal tools are ignored and useful partial text is kept ($name)",
    async ({ json }) => {
      m.fetch
        .mockResolvedValueOnce(response(kind, calls(1), "", json))
        .mockImplementationOnce(async (_url, req) => {
          expect(ordinary(JSON.parse(req.body))).toBeFalsy();
          return response(
            kind,
            calls(1, 99),
            "The first read returned data; the remaining action was not run.",
            json,
          );
        });
      expect((await run({ maxActionSteps: 1 })).text).toBe(
        "The first read returned data; the remaining action was not run.",
      );
      expect(m.execute).toHaveBeenCalledTimes(1);
      expect(m.fetch).toHaveBeenCalledTimes(2);
    },
  );
  it("empty terminal text plus repeated tools returns a finite unknown-outcome message", async () => {
    m.fetch.mockImplementation(() => response(kind, calls(1)));
    const result = await run({ maxActionSteps: 1 });
    expect(result.text).toContain("limit reached");
    expect(result.text).toContain("unknown action outcomes are not confirmed");
    expect(m.execute).toHaveBeenCalledTimes(1);
    expect(m.fetch).toHaveBeenCalledTimes(2);
  });
  it("honors a smaller action policy without charging the synthesis step", async () => {
    m.fetch
      .mockResolvedValueOnce(response(kind, calls(1)))
      .mockResolvedValueOnce(response(kind, calls(1, 1)))
      .mockResolvedValueOnce(response(kind, [], "partial done"));
    expect((await run({ maxActionSteps: 2, maxToolCalls: 9 })).text).toBe(
      "partial done",
    );
    expect(m.execute).toHaveBeenCalledTimes(2);
    expect(m.fetch).toHaveBeenCalledTimes(3);
  });
  it("honors a larger action policy instead of an architectural eight-step cap", async () => {
    let n = 0;
    m.fetch.mockImplementation(async () =>
      n < 9
        ? response(kind, calls(1, n++))
        : response(kind, [], "nine reads done"),
    );
    expect((await run({ maxActionSteps: 9, maxToolCalls: 12 })).text).toBe(
      "nine reads done",
    );
    expect(m.execute).toHaveBeenCalledTimes(9);
    expect(m.fetch).toHaveBeenCalledTimes(10);
  });
  it("does not charge text-only progress nudges as action-bearing steps", async () => {
    m.fetch
      .mockResolvedValueOnce(response(kind, [], "Working on it."))
      .mockResolvedValueOnce(
        response(kind, [
          {
            name: "catalog__read",
            args: { n: 0, url: "http://fixture.invalid/item" },
          },
        ]),
      )
      .mockResolvedValueOnce(response(kind, [], "read done"));
    const result = await new Provider({
      ...cfg,
      toolBudget: { maxActionSteps: 1 },
    }).chat({
      messages: [{ role: "user", content: "Read http://fixture.invalid/item" }],
      signal: new AbortController().signal,
    });
    expect(result.text).toBe("read done");
    expect(m.execute).toHaveBeenCalledTimes(1);
    expect(m.fetch).toHaveBeenCalledTimes(3);
  });
  it("uses the actual SSE parser when a server ignores non-stream mode, without replaying tools", async () => {
    let jsonParser: any;
    m.fetch
      .mockResolvedValueOnce(response(kind, calls(1)))
      .mockResolvedValueOnce(
        new Response("stream not supported", { status: 501 }),
      )
      .mockImplementationOnce(async (url, req) => {
        if (kind === "gemini") expect(url).toContain(":generateContent?");
        else expect(JSON.parse(req.body).stream).toBe(false);
        const res = response(kind, [], "Частичный ответ без новых действий.");
        jsonParser = vi.spyOn(res, "json");
        return res;
      });
    expect((await run({ maxActionSteps: 1 })).text).toBe(
      "Частичный ответ без новых действий.",
    );
    expect(jsonParser).not.toHaveBeenCalled();
    expect(m.execute).toHaveBeenCalledTimes(1);
    expect(m.fetch).toHaveBeenCalledTimes(3);
  });
  it("keeps ordinary JSON tool calls and final text on stream-disabled fallback", async () => {
    m.fetch
      .mockResolvedValueOnce(new Response("no stream", { status: 501 }))
      .mockResolvedValueOnce(response(kind, calls(1), "", true))
      .mockResolvedValueOnce(response(kind, [], "JSON done", true));
    expect((await run({ maxActionSteps: 1 })).text).toBe("JSON done");
    expect(m.execute).toHaveBeenCalledTimes(1);
    expect(m.fetch).toHaveBeenCalledTimes(3);
  });
  it("applies the configured provider retry cap without reopening actions or reporting an execution error", async () => {
    (globalThis as any).__companion_host__ = {
      reply: {
        get: () => ({
          toolName: "fixture_reply",
          schema: { type: "object", properties: { text: { type: "string" } } },
        }),
      },
    };
    m.fetch
      .mockResolvedValueOnce(response(kind, calls(1)))
      .mockResolvedValue(
        new Response("unsupported stream/shape", { status: 400 }),
      );
    const result = await run({ maxActionSteps: 1, maxProviderRetries: 1 });
    expect(result.text).toContain("Provider retry limit reached");
    expect(m.execute).toHaveBeenCalledTimes(1);
    expect(m.fetch).toHaveBeenCalledTimes(3);
  });
  it("routes graceful exhaustion to onDone rather than the router error bubble", async () => {
    m.fetch.mockImplementation(() => response(kind, calls(1)));
    const onDone = vi.fn(),
      onError = vi.fn();
    await new RouterClient(
      kind as keyof typeof constructors,
      cfg.url,
      "",
      cfg.model,
      undefined,
      { maxActionSteps: 1 },
    ).chat(messages, { onToken: vi.fn(), onData: vi.fn(), onDone, onError });
    expect(onDone).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(m.execute).toHaveBeenCalledTimes(1);
  });
  it("preserves actual execution errors and never replays their invocation", async () => {
    m.fetch.mockResolvedValueOnce(response(kind, calls(1)));
    m.execute.mockRejectedValueOnce(Error("fixture execution failed"));
    await expect(run()).rejects.toThrow("fixture execution failed");
    expect(m.execute).toHaveBeenCalledTimes(1);
    expect(m.fetch).toHaveBeenCalledTimes(1);
  });
  it("keeps upstream ask_user answers associated with the latest original goal", async () => {
    const handler = vi.fn(async () => "chosen item");
    setAskUserHandler(handler);
    try {
      m.fetch
        .mockResolvedValueOnce(
          response(kind, [
            { name: "builtin__ask_user", args: { question: "Which item?" } },
          ]),
        )
        .mockResolvedValueOnce(response(kind, calls(1)))
        .mockImplementationOnce(async (_url, req) => {
          expect(req.body).toContain("chosen item");
          expect(req.body).toContain("Original user goal");
          expect(req.body).toContain("Read the current item");
          return response(kind, [], "current item read");
        });
      const result = await new Provider({
        ...cfg,
        toolBudget: { maxActionSteps: 2 },
      }).chat({
        messages: [
          { role: "user", content: "Read the old item" },
          { role: "assistant", content: "old answer" },
          { role: "user", content: "Read the current item" },
        ],
        signal: new AbortController().signal,
      });
      expect(result.text).toBe("current item read");
      expect(handler).toHaveBeenCalledOnce();
      expect(m.execute).toHaveBeenCalledOnce();
    } finally {
      clearAskUserHandler(handler);
    }
  });
  it.each(
    responseModes.map((row) => ({
      ...row,
      name: row.json ? "JSON" : "SSE at non-stream endpoint",
    })),
  )(
    "plain completion follows actual response format ($name)",
    async ({ json }) => {
      m.fetch.mockResolvedValueOnce(response(kind, [], "summary", json));
      expect(
        await new Provider(cfg).complete(
          messages,
          new AbortController().signal,
        ),
      ).toBe("summary");
      expect(m.execute).not.toHaveBeenCalled();
      expect(m.fetch).toHaveBeenCalledOnce();
    },
  );
  it("never JSON-decodes declared SSE with no readable body after transport fallback", async () => {
    const json = vi.fn();
    m.fetch
      .mockResolvedValueOnce(new Response("no stream", { status: 501 }))
      .mockResolvedValueOnce({
        ok: true,
        body: null,
        headers: new Headers({ "content-type": "text/event-stream" }),
        json,
      });
    await expect(run()).rejects.toThrow("SSE response body is not readable");
    expect(json).not.toHaveBeenCalled();
    expect(m.execute).not.toHaveBeenCalled();
    expect(m.fetch).toHaveBeenCalledTimes(2);
  });
  it("plain completion reports an unreadable SSE body without JSON decoding or retries", async () => {
    const json = vi.fn();
    m.fetch.mockResolvedValueOnce({
      ok: true,
      body: null,
      headers: new Headers({ "content-type": "text/event-stream" }),
      json,
    });
    await expect(
      new Provider(cfg).complete(messages, new AbortController().signal),
    ).rejects.toThrow("SSE response body is not readable");
    expect(json).not.toHaveBeenCalled();
    expect(m.fetch).toHaveBeenCalledOnce();
  });
  it.each(jsonRequestCases)(
    "JSON remains JSON for $name, stream disabled=$disableStream",
    async ({ contentType, disableStream }) => {
      if (disableStream)
        m.fetch.mockResolvedValueOnce(
          new Response("no stream", { status: 501 }),
        );
      let n = 0;
      m.fetch.mockImplementation(async (url, req) => {
        if (disableStream) {
          if (kind === "gemini") expect(url).toContain(":generateContent?");
          else expect(JSON.parse(req.body).stream).toBe(false);
        }
        const res =
          n++ === 0
            ? response(kind, calls(1), "", true)
            : response(kind, [], "JSON remains JSON", true);
        if (contentType === null) res.headers.delete("content-type");
        else res.headers.set("content-type", contentType);
        return res;
      });
      expect((await run({ maxActionSteps: 1 })).text).toBe("JSON remains JSON");
      expect(m.execute).toHaveBeenCalledOnce();
      expect(m.fetch).toHaveBeenCalledTimes(disableStream ? 3 : 2);
    },
  );
  it.each(jsonHeaderCases)(
    "plain completion parses JSON for $name",
    async ({ contentType }) => {
      const res = response(kind, [], "JSON summary", true);
      if (contentType === null) res.headers.delete("content-type");
      else res.headers.set("content-type", contentType);
      m.fetch.mockResolvedValueOnce(res);
      expect(
        await new Provider(cfg).complete(
          messages,
          new AbortController().signal,
        ),
      ).toBe("JSON summary");
      expect(m.fetch).toHaveBeenCalledOnce();
      expect(m.execute).not.toHaveBeenCalled();
    },
  );
  it.each(
    responseModes.map((row) => ({ ...row, name: row.json ? "JSON" : "SSE" })),
  )(
    "forwards real dispatcher phase and protocol progress ($name)",
    async ({ json }) => {
      const actual = await vi.importActual<typeof import("./tools")>("./tools");
      let release!: (text: string) => void;
      const execute = vi.fn(
        () =>
          new Promise<string>((resolve) => {
            release = resolve;
          }),
      );
      (globalThis as any).__companion_host__ = {
        tools: {
          get: () =>
            new Map([
              [
                "catalog__read",
                { name: "read", description: "fixture", execute },
              ],
            ]),
        },
      };
      m.execute.mockImplementation(actual.execMcpCall);
      m.fetch
        .mockResolvedValueOnce(response(kind, calls(1), "", json))
        .mockImplementationOnce(async (_url, req) => {
          expect(ordinary(JSON.parse(req.body))).toBeFalsy();
          return response(kind, [], "phase done", json);
        });
      const phases = vi.fn(),
        progress = vi.fn();
      const running = new Provider({
        ...cfg,
        toolBudget: { maxActionSteps: 1 },
      }).chat({
        messages,
        signal: new AbortController().signal,
        onPhase: phases,
        onProgress: progress,
      });
      await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
      expect(phases).toHaveBeenLastCalledWith("tool");
      expect(progress).toHaveBeenCalled();
      release("fixture result");
      expect((await running).text).toBe("phase done");
      expect(phases).toHaveBeenLastCalledWith("model");
      expect(m.execute).toHaveBeenCalledOnce();
      expect(m.fetch).toHaveBeenCalledTimes(2);
    },
  );
  it("real Router/provider/ask_user permits a long human wait without a model timeout", async () => {
    vi.useFakeTimers();
    let answer!: (text: string) => void;
    const handler = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          answer = resolve;
        }),
    );
    setAskUserHandler(handler);
    const c = new RouterClient(
      kind as keyof typeof constructors,
      cfg.url,
      "",
      cfg.model,
      undefined,
      { maxActionSteps: 1 },
    );
    const h = {
      onToken: vi.fn(),
      onData: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      onAbort: vi.fn(),
    };
    try {
      m.fetch
        .mockResolvedValueOnce(
          response(kind, [
            { name: "builtin__ask_user", args: { question: "Which item?" } },
          ]),
        )
        .mockResolvedValueOnce(response(kind, [], "answer received"));
      const running = c.chat(messages, h);
      await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(240_000);
      expect(c.active).toBe(true);
      expect(h.onError).not.toHaveBeenCalled();
      answer("chosen item");
      await running;
      expect(h.onDone).toHaveBeenCalledWith("answer received", undefined);
      expect(h.onAbort).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      c.cancel();
      clearAskUserHandler(handler);
      vi.useRealTimers();
    }
  });
  it("real human-wait cancellation is silent and cannot cause another provider request", async () => {
    vi.useFakeTimers();
    let answer!: (text: string) => void;
    const handler = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          answer = resolve;
        }),
    );
    setAskUserHandler(handler);
    const c = new RouterClient(
      kind as keyof typeof constructors,
      cfg.url,
      "",
      cfg.model,
    );
    const h = {
      onToken: vi.fn(),
      onData: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      onAbort: vi.fn(),
    };
    try {
      m.fetch.mockResolvedValueOnce(
        response(kind, [
          { name: "builtin__ask_user", args: { question: "Which item?" } },
        ]),
      );
      const running = c.chat(messages, h);
      await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
      c.cancel();
      await running;
      answer("late answer");
      await vi.advanceTimersByTimeAsync(1);
      expect(h.onAbort).toHaveBeenCalledWith({ backendMayContinue: false });
      expect(h.onError).not.toHaveBeenCalled();
      expect(h.onDone).not.toHaveBeenCalled();
      expect(h.onToken).not.toHaveBeenCalled();
      expect(m.fetch).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      c.cancel();
      clearAskUserHandler(handler);
      vi.useRealTimers();
    }
  });
  async function formatResponse(
    c: Call[],
    text: string,
    encoding: "json" | "sse",
    type: string | undefined,
  ) {
    let body: string;
    if (encoding === "json") {
      const raw: any = await response(kind, c, text, true).json();
      if (kind === "openai")
        raw.usage = { prompt_tokens: 123, completion_tokens: 7 };
      else if (kind === "anthropic")
        raw.usage = { input_tokens: 123, output_tokens: 7 };
      else
        raw.usageMetadata = { promptTokenCount: 123, candidatesTokenCount: 7 };
      body = "\uFEFF \n" + JSON.stringify(raw);
    } else {
      body = await response(kind, c, text).text();
      const usage =
        kind === "openai"
          ? [
              {
                choices: [],
                usage: { prompt_tokens: 123, completion_tokens: 7 },
              },
            ]
          : kind === "anthropic"
            ? [
                {
                  type: "message_start",
                  message: { usage: { input_tokens: 123 } },
                },
                { type: "message_delta", usage: { output_tokens: 7 } },
              ]
            : [
                {
                  usageMetadata: {
                    promptTokenCount: 123,
                    candidatesTokenCount: 7,
                  },
                },
              ];
      body =
        "\uFEFF \n: keepalive\nevent: reply\nid: fixture\nretry: 100\n\n" +
        body.replace(
          "data: [DONE]",
          usage.map((x) => "data: " + JSON.stringify(x) + "\n\n").join("") +
            "data: [DONE]",
        );
    }
    const data = new TextEncoder().encode(body);
    let offset = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset === data.length) {
            controller.close();
            return;
          }
          controller.enqueue(data.slice(offset, offset + 1));
          offset++;
        },
      }),
      { headers: type ? { "content-type": type } : undefined },
    );
  }
  it.each(formatRequestCases)(
    "shared format selection $name/nonstream=$disableStream preserves usage/tools",
    async ({ encoding, contentType, disableStream }) => {
      if (disableStream)
        m.fetch.mockResolvedValueOnce(
          new Response("no stream", { status: 501 }),
        );
      let n = 0;
      m.fetch.mockImplementation(async (url, req) => {
        if (disableStream) {
          if (kind === "gemini") expect(url).toContain(":generateContent?");
          else expect(JSON.parse(req.body).stream).toBe(false);
        }
        const first = n++ === 0;
        if (!first) expect(req.body).toContain("receipt-0");
        return formatResponse(
          first ? calls(1) : [],
          first ? "" : "format done",
          encoding,
          contentType,
        );
      });
      const out = await run({ maxActionSteps: 1 });
      expect(out.text).toBe("format done");
      expect(out.usage).toEqual({ inputTokens: 123, outputTokens: 7 });
      expect(m.execute).toHaveBeenCalledOnce();
      expect(m.fetch).toHaveBeenCalledTimes(disableStream ? 3 : 2);
    },
  );
  it.each(formatCases)(
    "plain completion shared format $name uses one HTTP request",
    async ({ encoding, contentType }) => {
      m.fetch.mockImplementationOnce(() =>
        formatResponse([], "format summary", encoding, contentType),
      );
      expect(
        await new Provider(cfg).complete(
          messages,
          new AbortController().signal,
        ),
      ).toBe("format summary");
      expect(m.fetch).toHaveBeenCalledOnce();
      expect(m.execute).not.toHaveBeenCalled();
    },
  );
  it.each(completionModes)(
    "abort during ambiguous detection cleans up, completion=$complete",
    async ({ complete }) => {
      const cancel = vi.fn();
      const res = new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("da"));
          },
          pull() {
            return new Promise(() => {});
          },
          cancel,
        }),
      );
      m.fetch.mockResolvedValueOnce(res);
      const ac = new AbortController();
      const task = complete
        ? new Provider(cfg).complete(messages, ac.signal)
        : new Provider(cfg).chat({ messages, signal: ac.signal });
      await vi.waitFor(() => expect(res.body!.locked).toBe(true));
      ac.abort();
      await expect(task).rejects.toMatchObject({ name: "AbortError" });
      expect(cancel).toHaveBeenCalledOnce();
      expect(m.fetch).toHaveBeenCalledOnce();
      expect(m.execute).not.toHaveBeenCalled();
    },
  );
  it.each(malformedCases)(
    "malformed/empty body rejects without replay, completion=$complete, body=$name",
    async ({ complete, body }) => {
      m.fetch.mockImplementationOnce(
        () => new Response(body, { headers: { "content-type": "text/plain" } }),
      );
      const task = complete
        ? new Provider(cfg).complete(messages, new AbortController().signal)
        : run();
      await expect(task).rejects.toBeInstanceOf(Error);
      expect(m.fetch).toHaveBeenCalledOnce();
      expect(m.execute).not.toHaveBeenCalled();
    },
  );
  it.each(toolWaitCases)(
    "default tool deadline preserves $outcome after $delay",
    async ({ ms, outcome }) => {
      vi.useFakeTimers();
      const actual = await vi.importActual<typeof import("./tools")>("./tools");
      let release!: (text: string) => void;
      const execute = vi.fn(
        () =>
          new Promise<string>((resolve) => {
            release = resolve;
          }),
      );
      m.execute.mockImplementation(actual.execMcpCall);
      (globalThis as any).__companion_host__ = {
        tools: {
          get: () =>
            new Map([
              [
                "catalog__read",
                { name: "read", description: "fixture", execute },
              ],
            ]),
        },
      };
      const client = new RouterClient(
        kind as keyof typeof constructors,
        cfg.url,
        "",
        cfg.model,
        undefined,
        { maxActionSteps: 1 },
      );
      const h = {
        onToken: vi.fn(),
        onData: vi.fn(),
        onDone: vi.fn(),
        onError: vi.fn(),
        onAbort: vi.fn(),
      };
      try {
        m.fetch
          .mockResolvedValueOnce(response(kind, calls(1)))
          .mockImplementationOnce(async (_url, req) => {
            expect(req.body).toContain(outcome);
            return response(kind, [], "tool outcome received");
          });
        const task = client.chat(messages, h);
        await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(ms);
        expect(client.active).toBe(true);
        expect(h.onError).not.toHaveBeenCalled();
        release(outcome);
        await task;
        expect(h.onDone.mock.calls[0][0]).toBe("tool outcome received");
        expect(m.execute).toHaveBeenCalledOnce();
        expect(m.fetch).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        client.cancel();
        vi.useRealTimers();
      }
    },
  );
  it.each(remainingBudgetCases)(
    "tool wait respects phase/remaining-active minimum, active=$activeRemaining",
    async ({ activeRemaining }) => {
      vi.useFakeTimers();
      const actual = await vi.importActual<typeof import("./tools")>("./tools");
      let release!: (text: string) => void;
      const execute = vi.fn(
        () =>
          new Promise<string>((resolve) => {
            release = resolve;
          }),
      );
      m.execute.mockImplementation(actual.execMcpCall);
      (globalThis as any).__companion_host__ = {
        tools: {
          get: () =>
            new Map([
              [
                "catalog__read",
                { name: "read", description: "fixture", execute },
              ],
            ]),
        },
      };
      const client = new RouterClient(
        kind as keyof typeof constructors,
        cfg.url,
        "",
        cfg.model,
        undefined,
        { maxActionSteps: 1 },
        activeRemaining ? { activeTurnMs: 120_000 } : undefined,
      );
      const h = {
        onToken: vi.fn(),
        onData: vi.fn(),
        onDone: vi.fn(),
        onError: vi.fn(),
        onAbort: vi.fn(),
      };
      try {
        let deliver!: (r: Response) => void;
        m.fetch.mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              deliver = resolve;
            }),
        );
        const task = client.chat(messages, h);
        await vi.waitFor(() => expect(deliver).toBeDefined());
        if (activeRemaining) await vi.advanceTimersByTimeAsync(100_000);
        deliver(response(kind, calls(1)));
        await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(activeRemaining ? 20_001 : 300_001);
        await task;
        expect(h.onError).toHaveBeenCalledOnce();
        const error = h.onError.mock.calls[0][0];
        expect(error.phase).toBe("tool");
        expect(error.message).toContain(
          activeRemaining ? "active turn" : "tool operation",
        );
        expect(error.message).toContain("backend work may continue");
        expect(h.onAbort).not.toHaveBeenCalled();
        expect(h.onDone).not.toHaveBeenCalled();
        release("late tool result");
        await vi.advanceTimersByTimeAsync(1);
        expect(m.fetch).toHaveBeenCalledOnce();
        expect(m.execute).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        client.cancel();
        vi.useRealTimers();
      }
    },
  );
  if (kind === "openai") {
    it("replays upstream reasoning and pads only legacy missing fields after rejection", async () => {
      m.fetch
        .mockResolvedValueOnce(
          new Response("Missing required reasoning_content", { status: 400 }),
        )
        .mockImplementationOnce(async (_url, req) => {
          const body = JSON.parse(req.body);
          const assistants = body.messages.filter(
            (msg: any) => msg.role === "assistant",
          );
          expect(assistants.map((msg: any) => msg.reasoning_content)).toEqual([
            "saved thought",
            "",
          ]);
          return response(kind, [], "replay retained");
        });
      const result = await new Provider({
        ...cfg,
        toolBudget: { maxProviderRetries: 1 },
      }).chat({
        messages: [
          { role: "assistant", content: "prior", reasoning: "saved thought" },
          { role: "assistant", content: "legacy" },
          ...messages,
        ],
        signal: new AbortController().signal,
      });
      expect(result.text).toBe("replay retained");
      expect(m.fetch).toHaveBeenCalledTimes(2);
      expect(m.execute).not.toHaveBeenCalled();
    });
    it("shares retry allowance with upstream missing-reasoning compatibility after executed tools", async () => {
      m.fetch
        .mockResolvedValueOnce(new Response("no stream", { status: 501 }))
        .mockResolvedValueOnce(response(kind, calls(1)))
        .mockResolvedValueOnce(
          new Response("Missing required reasoning_content", { status: 400 }),
        );
      const result = await run({ maxProviderRetries: 1, maxActionSteps: 2 });
      expect(result.text).toContain("Provider retry limit reached");
      expect(result.mcpCalls).toEqual(["catalog__read"]);
      expect(m.fetch).toHaveBeenCalledTimes(3);
      expect(m.execute).toHaveBeenCalledOnce();
    });
  }
  it.each(invalidBudgetCases)(
    "rejects invalid $name before HTTP",
    async ({ key, value }) => {
      await expect(run({ [key]: value } as any)).rejects.toThrow(
        "Invalid tool budget",
      );
      expect(m.fetch).not.toHaveBeenCalled();
      expect(m.execute).not.toHaveBeenCalled();
    },
  );
});
