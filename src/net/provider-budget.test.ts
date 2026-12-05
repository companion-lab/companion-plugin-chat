import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAIProvider } from "./providers/openai";
import { MCP_MAX_STEPS } from "./loop";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), execute: vi.fn() }));
vi.mock("./fetch", () => ({
  doFetch: mocks.fetch,
  canStream: () => false,
  responseIsEventStream: () => false,
}));
vi.mock("./tools", () => ({
  fetchMcpTools: async () => [{ qualified: "catalog__read", name: "read", description: "Read synthetic data", parameters: { type: "object" } }],
  shouldUseMcp: () => true,
  mcpSystemHint: () => "",
  toOpenAITools: () => [],
  execMcpCall: mocks.execute,
  isToolDisabled: () => false,
}));
vi.mock("./response-format",()=>({selectResponseFormat:async(response:any)=>({response,sse:false}),requireSseData:()=>{}}));
vi.mock("./ask-user", () => ({
  askUserTool: () => ({ qualified: "builtin__ask_user", name: "ask_user", description: "Ask" }),
}));

afterEach(() => {
  vi.clearAllMocks();
});

const response = (calls: number) => ({
  ok: true,
  json: async () => ({
    choices: [{
      message: {
        content: "",
        tool_calls: Array.from({ length: calls }, (_, index) => ({
          id: String(index),
          type: "function",
          function: { name: "catalog__read", arguments: "{}" },
        })),
      },
    }],
  }),
});

const run = () => new OpenAIProvider({
  url: "http://localhost", apiKey: "", model: "synthetic",
}).chat({
  messages: [{ role: "user", content: "Read synthetic data" }],
  signal: new AbortController().signal,
  onToken: vi.fn(),
});

describe("OpenAI tool loop limits through provider entry point", () => {
  it("stops a model that keeps returning a tool call", async () => {
    mocks.fetch.mockImplementation(async () => response(1));
    mocks.execute.mockResolvedValue('{"found":true}');
    expect((await run()).text).toContain("limit reached");
    expect(mocks.fetch).toHaveBeenCalledTimes(MCP_MAX_STEPS + 1);
    expect(mocks.execute).toHaveBeenCalledTimes(MCP_MAX_STEPS);
  });

  it("rejects an oversized tool batch before dispatch", async () => {
    mocks.fetch.mockImplementation(async () => response(17));
    expect((await run()).text).toContain("entire batch");expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("does not retry a persistent HTTP failure indefinitely", async () => {
    mocks.fetch.mockResolvedValue({ ok: false, status: 400, text: async () => "synthetic error" });
    await expect(run()).rejects.toThrow("HTTP 400");
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
