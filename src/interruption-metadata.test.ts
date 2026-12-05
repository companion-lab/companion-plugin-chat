import { expect, it } from "vitest";
import {
  interruptedReply,
  failedReply,
  isMemoryMessage,
  sanitize,
} from "./chat-history";
import { buildWire } from "./context";
it("stores zero-output cancellation as status, never an assistant utterance", () => {
  expect(interruptedReply("")).toEqual({
    role: "assistant",
    text: "",
    completion: "interrupted",
  });
});
it("stores only real partial reply text", () => {
  expect(interruptedReply("Actual partial text")).toEqual({
    role: "assistant",
    text: "Actual partial text",
    completion: "interrupted",
  });
});
it("preserves unknown legacy action state as context without merging requests", () => {
  const h = sanitize([
    { role: "user", text: "Cancelled request" },
    interruptedReply(""),
    { role: "user", text: "Current request" },
  ]);
  expect(buildWire(h)[0]).toMatchObject({ historyContext: true });
  expect(buildWire(h)[0].content).toContain("unknown");
  expect(buildWire(h)[1]).toEqual({ role: "user", content: "Current request" });
});
it("migrates the former cancellation suffix into metadata on load", () => {
  expect(
    sanitize([
      {
        role: "assistant",
        text: "Actual partial text\n\n[Response interrupted by user.]",
      },
    ]),
  ).toEqual([
    {
      role: "assistant",
      text: "Actual partial text",
      completion: "interrupted",
    },
  ]);
});
it("keeps user quotes and ordinary completed replies intact", () => {
  const h = [
    { role: "user", text: "[Response interrupted by user.]" },
    {
      role: "assistant",
      text: "The marker [Response interrupted by user.] is quoted here.",
    },
  ];
  expect(sanitize(h)).toEqual(h);
});

it("excludes interrupted/failed output from memory backfill after persistence", () => {
  const stored = sanitize(
    JSON.parse(
      JSON.stringify([
        interruptedReply("Partial"),
        failedReply("Partial failure"),
        { role: "assistant", text: "Completed" },
      ]),
    ),
  );
  expect(stored.filter(isMemoryMessage)).toEqual([
    { role: "assistant", text: "Completed" },
  ]);
});
it("migrates an empty legacy failure without a spoken service message", () => {
  expect(
    sanitize([
      { role: "assistant", text: "\n\n[Response failed before completion.]" },
    ]),
  ).toEqual([{ role: "assistant", text: "", completion: "failed" }]);
});
