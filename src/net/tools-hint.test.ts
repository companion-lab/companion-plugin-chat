import { describe, expect, it } from "vitest";
import { liveSystemHint } from "./tools";
import type { McpWireTool } from "./types";

function tool(qualified: string): McpWireTool {
  return {
    server_id: "desktop-control",
    name: qualified.split("__")[1] ?? qualified,
    qualified,
    description: "does something",
    schema: { type: "object", properties: {} },
  };
}

describe("liveSystemHint", () => {
  it("is empty without tools", () => {
    expect(liveSystemHint([])).toBe("");
  });

  it("tells the model to chain tools instead of stopping after one", () => {
    const hint = liveSystemHint([tool("desktop-control__screenshot")]);
    expect(hint).toContain("NEVER stop after the first tool");
    expect(hint).toContain("call the next needed tool");
    // The Live setup already carries declarations, so no tool list here.
    expect(hint).not.toContain("Available:");
  });

  it("adds a computer-use example only for desktop-control tools", () => {
    expect(liveSystemHint([tool("desktop-control__mouse_click")])).toContain(
      "Example computer task",
    );
    expect(liveSystemHint([tool("todos__todo_list")])).not.toContain(
      "Example computer task",
    );
  });
});
