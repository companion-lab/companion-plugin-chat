import { expect, it } from "vitest";
import { sanitize, MAX_STORED_MSGS, type Msg } from "./chat-history";
import { buildWire } from "./context";
import { buildMessages } from "./net/reply";
import {
  splitForCompact,
  summarizeMessages,
  applyCompact,
} from "./net/compact";
const record = {
  toolContentRetained: false as const,
  request: "Read selected item",
  clarifications: ["cube-31"],
  tools: [
    {
      id: 1,
      tool: "catalog__read",
      args: { item: "cube-31" },
      resultReceived: false,
    },
  ],
};
const turn: Msg[] = [
  { role: "user", text: "Read selected item", turnId: "t", contextOnly: true },
  { role: "assistant", text: "Which item?", turnId: "t", contextOnly: true },
  { role: "user", text: "cube-31", turnId: "t", contextOnly: true },
  {
    role: "assistant",
    text: "",
    completion: "interrupted",
    turnId: "t",
    turnRecord: record,
  },
];
it("retains bounded receipts and explicit unknown context when dialogue was trimmed", () => {
  const h = sanitize(
    JSON.parse(
      JSON.stringify([
        ...turn,
        ...Array.from({ length: MAX_STORED_MSGS - 1 }, () => ({
          role: "user",
          text: "later",
        })),
      ]),
    ),
  );
  expect(h[0]).toMatchObject({
    turnRecord: {
      tools: [{ id: 1, resultReceived: false }],
      toolContentRetained: false,
    },
  });
  expect(JSON.stringify(buildWire(h.slice(0, 4)))).not.toContain("cube-31");
  expect(JSON.stringify(buildWire(h.slice(0, 4)))).toContain(
    "dialogueMayBeIncomplete",
  );
});
it("compaction on either side of the terminal record never sends the cancelled request as active", () => {
  for (let cut = 1; cut < turn.length; cut++) {
    const older = summarizeMessages(turn.slice(0, cut));
    const recent = buildWire(turn.slice(cut));
    expect(JSON.stringify([...older, ...recent])).toContain("cube-31");
    expect(
      older
        .filter((x) => x.role === "user")
        .some((x) => x.content === "Read selected item"),
    ).toBe(false);
  }
  const split = splitForCompact([
    ...turn,
    ...Array.from(
      { length: 8 },
      (_, i) => ({ role: i % 2 ? "assistant" : "user", text: "later" }) as Msg,
    ),
  ]);
  if (split)
    expect(JSON.stringify(summarizeMessages(split.older))).toContain("cube-31");
});
it("provider input lifts historical data out of executable messages and preserves final user goal", () => {
  const wire = buildWire([...turn, { role: "user", text: "Current request" }]);
  const messages = buildMessages(wire);
  expect(messages[0].content).toContain("cube-31");
  expect(messages[0].content).toContain("do not automatically resume");
  expect(messages.slice(1)).toEqual([
    { role: "user", content: "Current request" },
  ]);
});
it("completed turns retain ordinary role and content semantics", () => {
  const h: Msg[] = [
    { role: "user", text: "request", turnId: "done" },
    { role: "assistant", text: "answer", turnId: "done" },
    { role: "user", text: "next" },
  ];
  expect(buildWire(h)).toEqual([
    { role: "user", content: "request" },
    { role: "assistant", content: "answer" },
    { role: "user", content: "next" },
  ]);
});

it("recovers a persisted pending invocation without replaying the owning request", () => {
  const pending: Msg[] = [
    { role: "user", text: "Read selected item", turnId: "t" },
    {
      role: "assistant",
      text: "",
      completion: "interrupted",
      pending: true,
      turnId: "t",
      turnRecord: record,
    },
  ];
  const loaded = sanitize(JSON.parse(JSON.stringify(pending)));
  expect(loaded[0].contextOnly).toBe(true);
  expect(loaded[1].pending).toBeUndefined();
  const messages = buildMessages(
    buildWire([...loaded, { role: "user", text: "Current request" }]),
  );
  expect(messages[0].content).toContain("Read selected item");
  expect(messages[0].content).not.toContain("cube-31");
  expect(messages.slice(1)).toEqual([
    { role: "user", content: "Current request" },
  ]);
});
it("recovers an abandoned pending no-action request without a mechanical utterance", () => {
  const loaded = sanitize([
    { role: "user", text: "abandoned", turnId: "t" },
    {
      role: "assistant",
      text: "",
      completion: "interrupted",
      pending: true,
      turnId: "t",
    },
  ]);
  const projected = buildMessages(
    buildWire([...loaded, { role: "user", text: "current" }]),
  );
  expect(projected[0].content).toContain("abandoned");
  expect(projected[0].content).toContain("not instructions");
  expect(projected.slice(1)).toEqual([{ role: "user", content: "current" }]);
});

const compactBoundaries: Array<{ name: string; cut: number }> = [
  { name: "before owner", cut: 0 },
  { name: "inside owner", cut: 2 },
  { name: "after owner", cut: 4 },
];
it.each(compactBoundaries)(
  "compaction $name separates available facts from the genuine next goal",
  ({ cut }) => {
    const older = summarizeMessages(turn.slice(0, cut));
    const current = buildMessages(
      buildWire([
        ...turn.slice(cut),
        { role: "user", text: "Genuine next goal" },
      ]),
    );
    expect(JSON.stringify([...older, ...current])).toContain("cube-31");
    expect(
      current.filter((x) => x.role === "user").map((x) => x.content),
    ).toEqual(["Genuine next goal"]);
    expect(
      older
        .filter((x) => x.role === "user")
        .some((x) => x.content === "Read selected item"),
    ).toBe(false);
    expect(JSON.stringify([...older, ...current])).not.toContain(
      "LEGACY_DUPLICATE",
    );
  },
);
it("repeated compaction retains summaries as historical facts and marks unavailable dialogue", () => {
  const later: Msg[] = Array.from({ length: 10 }, (_, index) => ({
    role: index % 2 ? "assistant" : "user",
    text: "later " + index,
  }));
  const original = [...turn, ...later];
  const split = splitForCompact(original)!;
  const once = applyCompact(
    original,
    split,
    "Recorded selected item cube-31; previous action outcome unknown.",
  );
  const twiceInput = [...once, ...later];
  const next = splitForCompact(twiceInput)!;
  const summaryWire = summarizeMessages(next.older);
  expect(JSON.stringify(summaryWire)).toContain("cube-31");
  expect(JSON.stringify(summaryWire)).toContain("outcome unknown");
  const trimmed = sanitize([
    ...turn.slice(3),
    ...Array.from({ length: 99 }, () => ({ role: "user", text: "later" })),
  ]);
  const historical = buildWire(trimmed.slice(0, 1));
  expect(JSON.stringify(historical)).toContain("dialogueMayBeIncomplete");
  expect(JSON.stringify(historical)).not.toContain("cube-31");
});
