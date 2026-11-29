import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  askUserAnswer,
  dropDuplicateAlarms,
  keywordFallback,
  lastUserText,
  looksLikeQuestion,
  MCP_MAX_TEXT_STEPS,
} from "./loop";
import { ASK_USER_QUALIFIED } from "./ask-user";
import type { McpWireTool } from "./types";

// parseClock / parseWeekdays are private in loop.ts; the tests reach them
// through their exported entry points: the keyword fallback's alarm branch
// (clock + weekday words → args) and the alarm dedupe keys (canonical
// hour/minute/mask strings, which expose the parsers' normalization).

const alarm: McpWireTool = {
  server_id: "builtin",
  name: "alarm_create",
  qualified: "builtin__alarm_create",
  description: "create an alarm",
  schema: {},
};

const ask: McpWireTool = {
  server_id: "builtin",
  name: "ask_user",
  qualified: ASK_USER_QUALIFIED,
  description: "ask the user a clarifying question",
  schema: {},
};

function alarmArgs(text: string): Record<string, unknown> {
  const call = keywordFallback(text, [alarm], []);
  if (!call) throw new Error(`expected an alarm call for ${JSON.stringify(text)}`);
  return call.args as Record<string, unknown>;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("clock parsing (via the alarm keyword fallback)", () => {
  it("parses 12-hour times with am", () => {
    expect(alarmArgs("set an alarm at 7am")).toEqual({
      hour: 7,
      minute: 0,
      message: "set an alarm at 7am",
    });
  });

  it("parses zero-padded 24-hour times", () => {
    expect(alarmArgs("remind me at 07:30")).toMatchObject({ hour: 7, minute: 30 });
    expect(alarmArgs("set alarm for 19:05")).toMatchObject({ hour: 19, minute: 5 });
  });

  it("shifts pm into 24-hour time", () => {
    expect(alarmArgs("wake me up at 7:30pm")).toMatchObject({ hour: 19, minute: 30 });
    expect(alarmArgs("set an alarm at 11pm")).toMatchObject({ hour: 23, minute: 0 });
  });

  it("maps 12am/12pm to midnight/noon, not 0/24 off by one", () => {
    expect(alarmArgs("alarm at 12am")).toMatchObject({ hour: 0, minute: 0 });
    expect(alarmArgs("alarm at 12pm")).toMatchObject({ hour: 12, minute: 0 });
  });

  it("clamps out-of-range components instead of rejecting", () => {
    // The regex grabs the first number pair it can find; anything over 23/59
    // is clamped so an alarm still lands somewhere valid.
    expect(alarmArgs("set alarm at 99:99")).toMatchObject({ hour: 23, minute: 59 });
    expect(alarmArgs("set alarm at 32:00")).toMatchObject({ hour: 23, minute: 0 });
  });

  it("parses relative durations into in_minutes", () => {
    expect(alarmArgs("set a timer in 5 minutes")).toEqual({
      in_minutes: 5,
      message: "set a timer in 5 minutes",
    });
    expect(alarmArgs("start a timer in 90 seconds")).toMatchObject({ in_minutes: 1.5 });
    expect(alarmArgs("set a timer in 2 hours")).toMatchObject({ in_minutes: 120 });
  });

  it("arms the looping sound only on loop-y requests", () => {
    expect(alarmArgs("set alarm at 7am and keep ringing")).toMatchObject({
      loop_sound: true,
    });
    expect(alarmArgs("set alarm at 7am to loop until i stop")).toMatchObject({
      loop_sound: true,
    });
    expect(alarmArgs("set alarm at 7am")).not.toHaveProperty("loop_sound");
  });

  it("truncates the message fallback at 200 chars", () => {
    const text = "alarm at 7am " + "x".repeat(300);
    const args = alarmArgs(text);
    expect(args.message).toBe(text.trim().slice(0, 200));
    expect((args.message as string).length).toBe(200);
  });
});

describe("weekday-word parsing (via the alarm keyword fallback)", () => {
  it("maps full and short day names to their day list", () => {
    expect(alarmArgs("set an alarm at 7am on monday").weekdays).toEqual(["Mon"]);
    expect(alarmArgs("set an alarm at 7am on tuesday").weekdays).toEqual(["Tue"]);
    expect(alarmArgs("set an alarm at 7am on wednesday").weekdays).toEqual(["Wed"]);
    expect(alarmArgs("set an alarm at 7am on thursday").weekdays).toEqual(["Thu"]);
    expect(alarmArgs("set an alarm at 7am on friday").weekdays).toEqual(["Fri"]);
    expect(alarmArgs("set an alarm at 7am on saturday").weekdays).toEqual(["Sat"]);
    expect(alarmArgs("set an alarm at 7am on sunday").weekdays).toEqual(["Sun"]);
    // Matching is on the lowercased text.
    expect(alarmArgs("set an alarm at 7am on MONDAY").weekdays).toEqual(["Mon"]);
  });

  it("unions multiple days in Monday-first order", () => {
    expect(alarmArgs("set an alarm at 7am on mondays and fridays").weekdays).toEqual([
      "Mon",
      "Fri",
    ]);
    expect(
      alarmArgs("set an alarm at 7am mon tues wed thu fri sat sun").weekdays,
    ).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
  });

  it("drops the weekdays key when no day word matches", () => {
    // Only the 3-letter prefix of each word is looked up, so long generic
    // words ("everyday", "daily", "weekday", "weekend") truncate to prefixes
    // that are not in the table and match nothing — the key is removed so
    // the backend applies its own default rather than a never-mask.
    expect(alarmArgs("set an alarm at 7am everyday")).toEqual({
      hour: 7,
      minute: 0,
      message: "set an alarm at 7am everyday",
    });
    expect(alarmArgs("alarm at 7am on the weekend")).not.toHaveProperty("weekdays");
    expect(alarmArgs("alarm at 7am on workdays")).not.toHaveProperty("weekdays");
  });

  it("routes alarm requests before any vision/browser branch", () => {
    // The alarm branch returns before the capture branches, so a mixed
    // request can never be hijacked into a screenshot.
    const capture: McpWireTool = {
      server_id: "vision",
      name: "capture_screen",
      qualified: "vision__capture_screen",
      description: "capture the screen",
      schema: {},
    };
    const call = keywordFallback(
      "screenshot the screen and then set an alarm at 7am",
      [alarm, capture],
      [],
    );
    expect(call?.qualified).toBe("builtin__alarm_create");
    expect(call?.args).toMatchObject({ hour: 7 });
  });
});

describe("calendar keyword fallback", () => {
  const create: McpWireTool = {
    server_id: "calendar",
    name: "calendar_create",
    qualified: "calendar__calendar_create",
    description: "create a calendar event",
    schema: {},
  };
  const list: McpWireTool = {
    server_id: "calendar",
    name: "calendar_list",
    qualified: "calendar__calendar_list",
    description: "list calendar events",
    schema: {},
  };

  function call(text: string, extra: McpWireTool[] = [], callsSoFar: Array<{ qualified: string; args: unknown }> = []) {
    return keywordFallback(text, [create, list, ...extra], callsSoFar);
  }

  it("rescues the canonical small-model text-only answer", () => {
    // "set new event for tomorrow, i have meeting with justin about RFID
    // integration" — no time given → all-day, title from the request body.
    expect(
      call("set new event for tomorrow, i have meeting with justin about RFID integration"),
    ).toEqual({
      qualified: "calendar__calendar_create",
      args: {
        date: "tomorrow",
        title: "Meeting with justin about RFID integration",
        all_day: true,
        message: "set new event for tomorrow, i have meeting with justin about RFID integration",
      },
    });
  });

  it("passes a parsed clock through as hour/minute", () => {
    expect(call("dentist appointment next friday at 3pm")).toMatchObject({
      qualified: "calendar__calendar_create",
      args: {
        date: "friday",
        hour: 15,
        minute: 0,
      },
    });
  });

  it("marks birthdays yearly", () => {
    expect(call("add birthday party on dec 25")).toMatchObject({
      qualified: "calendar__calendar_create",
      args: { date: "dec 25", repeat_yearly: true },
    });
  });

  it("handles tomorrow/today/tonight and month-day forms", () => {
    expect(call("schedule lunch with kim today")).toMatchObject({
      args: { date: "today", all_day: true },
    });
    expect(call("put a reminder tomorrow 7:30am about the standup")).toMatchObject({
      args: { date: "tomorrow", hour: 7, minute: 30 },
    });
  });

  it("does not create twice: skips after any calendar call", () => {
    const seen = [{ qualified: "calendar__calendar_create", args: {} }];
    expect(
      call("set new event for tomorrow, i have meeting with justin", [], seen),
    ).toBeNull();
  });

  it("routes questions to calendar_list, not create", () => {
    expect(call("what's on friday?")).toEqual({
      qualified: "calendar__calendar_list",
      args: {},
    });
    expect(call("do i have any meeting tomorrow?")).toMatchObject({
      qualified: "calendar__calendar_list",
    });
  });

  it("stays out of ordinary chat and other intents", () => {
    expect(call("what do you think about the weather?")).toBeNull();
    expect(call("hello! how are you feeling today?")).toBeNull();
    // No calendar intent noun and no question+date: no fallback for prose.
    expect(call("i love this song")).toBeNull();
  });

  it("lets the alarm branch keep clock-only requests", () => {
    const alarm: McpWireTool = {
      server_id: "builtin",
      name: "alarm_create",
      qualified: "builtin__alarm_create",
      description: "create an alarm",
      schema: {},
    };
    // No calendar noun: stays an alarm even though "monday" is a date phrase.
    expect(
      keywordFallback("set an alarm at 7am on monday", [alarm, create, list], []),
    ).toMatchObject({ qualified: "builtin__alarm_create", args: { weekdays: ["Mon"] } });
    // Calendar-relevant AND dated: "dec 25" must NOT become a 23:00 alarm
    // (parseClock reads the 25 as an hour) — it becomes the event.
    expect(
      keywordFallback("remind me on dec 25 about the meeting", [alarm, create, list], []),
    ).toMatchObject({ qualified: "calendar__calendar_create", args: { date: "dec 25" } });
  });

  it("routes dated requests before the browser branches", () => {
    const nav: McpWireTool = {
      server_id: "mcp__browser",
      name: "navigate",
      qualified: "mcp__browser__navigate",
      description: "navigate",
      schema: {},
    };
    const c = call(
      "add a calendar event tomorrow about the RFID demo on localhost:3000",
      [nav],
    );
    expect(c?.qualified).toBe("calendar__calendar_create");
  });
});

describe("alarm/calendar dedupe (canonical keys via the parsers)", () => {
  beforeEach(() => {
    // Dropping a duplicate logs the call; keep test output clean.
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  const alarmCall = (args: unknown) => ({
    qualified: "builtin__alarm_create",
    args,
  });

  it("passes non-alarm tools through untouched (repeats can be legit)", () => {
    const calls = [
      { qualified: "mcp__browser__snapshot", args: {} },
      { qualified: "mcp__browser__snapshot", args: {} },
    ];
    expect(dropDuplicateAlarms(calls, [])).toHaveLength(2);
  });

  it("drops an alarm identical to an earlier step's call", () => {
    const calls = [alarmCall({ in_minutes: 30, message: "again" })];
    expect(dropDuplicateAlarms(calls, [alarmCall({ in_minutes: 30 })])).toEqual([]);
    expect(dropDuplicateAlarms(calls, [alarmCall({ in_minutes: 31 })])).toEqual(calls);
  });

  it("canonicalizes clock spellings: 7:00 == 07:00 == 7am", () => {
    const calls = [alarmCall({ hour: 7, minute: 0 })];
    expect(dropDuplicateAlarms([alarmCall({ time: "07:00" })], calls)).toEqual([]);
    expect(dropDuplicateAlarms([alarmCall({ at: "7:00" })], calls)).toEqual([]);
    expect(dropDuplicateAlarms([alarmCall({ hour: 7, minute: 5 })], calls)).toEqual([
      alarmCall({ hour: 7, minute: 5 }),
    ]);
  });

  it("canonicalizes weekday masks across numbers and day-name arrays", () => {
    // 96 = 0b1100000 = Sat|Sun, whether given as a raw mask or as names;
    // masks are clamped to 7 bits (200 & 0x7f == 72). A call still needs a
    // fire time — day names alone are unparseable and pass through.
    const calls = [alarmCall({ hour: 7, minute: 0, weekdays: 96 })];
    expect(
      dropDuplicateAlarms([alarmCall({ time: "7:00", days: ["sat", "sun"] })], calls),
    ).toEqual([]);
    expect(
      dropDuplicateAlarms([alarmCall({ hour: 7, minute: 0, repeat: 200 })], calls),
    ).toEqual([alarmCall({ hour: 7, minute: 0, repeat: 200 })]);
    expect(
      dropDuplicateAlarms(
        [alarmCall({ hour: 7, minute: 0, weekdays: 200 })],
        [alarmCall({ hour: 7, minute: 0, repeat: 72 })],
      ),
    ).toEqual([]);
  });

  it("lets unparseable alarm args through rather than swallowing them", () => {
    const calls = [alarmCall({})];
    expect(dropDuplicateAlarms(calls, [])).toEqual(calls);
    expect(dropDuplicateAlarms([alarmCall({ hour: 7 })], [])).toEqual([
      alarmCall({ hour: 7 }),
    ]);
  });

  it("dedupes calendar creates by date+time+normalized title", () => {
    const seen = [
      { qualified: "x__calendar_create", args: { title: " Standup ", date: "2026-01-05", hour: 9 } },
    ];
    expect(
      dropDuplicateAlarms(
        [{ qualified: "x__calendar_create", args: { title: "standup", date: "2026-01-05", hour: 9 } }],
        seen,
      ),
    ).toEqual([]);
    expect(
      dropDuplicateAlarms(
        [{ qualified: "x__calendar_create", args: { title: "standup", date: "2026-01-06", hour: 9 } }],
        seen,
      ),
    ).toHaveLength(1);
    // No date → no key → passes through.
    expect(
      dropDuplicateAlarms(
        [{ qualified: "x__calendar_create", args: { title: "standup" } }],
        seen,
      ),
    ).toHaveLength(1);
  });

  it("dedupes within a single batch, keeping the first occurrence", () => {
    const calls = [alarmCall({ in_minutes: 10 }), alarmCall({ in_minutes: 10 })];
    expect(dropDuplicateAlarms(calls, [])).toEqual([calls[0]]);
  });
});

describe("no-time alarm requests route through ask_user", () => {
  const asked: Array<{ qualified: string; args: unknown }> = [
    { qualified: ASK_USER_QUALIFIED, args: { question: "What time?" } },
  ];

  it("asks instead of nudging forever when no time is given", () => {
    // The screenshot loop: "set me an alarm" matched the alarm intent but
    // parseClock found nothing, so the branch fell through, taskLooksComplete
    // kept the loop nudging, and the same question re-streamed each step.
    expect(keywordFallback("set me an alarm", [alarm, ask], [])).toEqual({
      qualified: ASK_USER_QUALIFIED,
      args: {
        question: "What time would you like the alarm to go off?",
        options: ["In 10 minutes", "In 30 minutes", "In 1 hour"],
      },
    });
    expect(keywordFallback("remind me to stretch", [alarm, ask], [])).toMatchObject({
      qualified: ASK_USER_QUALIFIED,
    });
  });

  it("stops asking once the canned time question ran unanswered", () => {
    // A skipped/timeout answer to the time question must not re-fire it;
    // the nudge cap ends the turn instead.
    const spent = [
      {
        qualified: ASK_USER_QUALIFIED,
        args: { question: "What time would you like the alarm to go off?" },
      },
    ];
    expect(keywordFallback("set me an alarm", [alarm, ask], spent)).toBeNull();
    // ...and an unparseable answer to it is not retried either.
    expect(keywordFallback("set me an alarm", [alarm, ask], spent, "yes please")).toBeNull();
  });

  it("creates the alarm from a collected answer", () => {
    // The model confirmed in text instead of calling alarm_create with the
    // answer — the fallback must pass it on, or the loop ends having set
    // nothing while claiming otherwise.
    expect(
      keywordFallback("set me an alarm", [alarm, ask], asked, "7am"),
    ).toMatchObject({ qualified: "builtin__alarm_create", args: { hour: 7, minute: 0 } });
    expect(
      keywordFallback("remind me to stretch", [alarm, ask], asked, "in 10 minutes"),
    ).toMatchObject({ args: { in_minutes: 10 } });
  });

  it("keeps the request's day words when creating from an answer", () => {
    expect(
      keywordFallback("alarm on monday", [alarm, ask], asked, "7:30am"),
    ).toMatchObject({
      args: { hour: 7, minute: 30, weekdays: ["Mon"] },
    });
    // A relative answer carries no weekdays/loop modifiers.
    expect(
      keywordFallback("set an alarm that keeps ringing", [alarm, ask], asked, "in 5 minutes"),
    ).toEqual({
      qualified: "builtin__alarm_create",
      args: { in_minutes: 5, message: "set an alarm that keeps ringing" },
    });
  });

  it("stays out when no ask tool is offered", () => {
    expect(keywordFallback("set me an alarm", [alarm], [])).toBeNull();
  });

  it("completes the alarm end-to-end through the real result format", () => {
    // The regression: toolResultMessage pins the goal BEFORE the
    // [tool … result] marker, so a startsWith-based extractor read every
    // answered question as skipped — the fallback never saw "10pm", the
    // loop nudged, and the model re-asked until the cap ended the turn
    // with the alarm never set.
    const result =
      'Original user goal (still pending until ALL steps done): set me an alarm\n[tool builtin__ask_user result]\nThe user answered: "10pm". Use this answer now to complete the original request — call the tool that needs it. Do not ask the same question again.\nDecide the NEXT tool call now, or reply with the final text only if every requested action is complete.';
    const convo = [
      { role: "user", content: "set me an alarm" },
      { role: "assistant", content: "What time would you like the alarm to go off?" },
      { role: "user", content: result },
    ];
    const answer = askUserAnswer(convo);
    expect(answer).toBe("10pm");
    expect(
      keywordFallback(lastUserText(convo), [alarm, ask], asked, answer),
    ).toEqual({
      qualified: "builtin__alarm_create",
      args: { hour: 22, minute: 0, message: "set me an alarm" },
    });
  });

  it("leaves clock-parseable requests untouched", () => {
    expect(keywordFallback("set an alarm at 7am", [alarm, ask], [])).toMatchObject({
      qualified: "builtin__alarm_create",
      args: { hour: 7 },
    });
  });
});

describe("one question at a time (model question vs the time card)", () => {
  const MODEL_Q = "What would you like the alarm to say?";
  const TIME_Q = "What time would you like the alarm to go off?";
  const askedModelQ: Array<{ qualified: string; args: unknown }> = [
    { qualified: ASK_USER_QUALIFIED, args: { question: MODEL_Q, silent: true } },
  ];
  const spentTimeQ: Array<{ qualified: string; args: unknown }> = [
    { qualified: ASK_USER_QUALIFIED, args: { question: TIME_Q } },
  ];

  it("routes the model's own question through the card, silently", () => {
    // The double-ask screenshot: the model asked "what should the alarm
    // say?" in text while the fallback fired the time card on top. The
    // card now carries the model's question (silent — it was just spoken).
    expect(keywordFallback("set an alarm", [alarm, ask], [], "", MODEL_Q)).toEqual({
      qualified: ASK_USER_QUALIFIED,
      args: { question: MODEL_Q, silent: true },
    });
  });

  it("asks the canned time question when the model reply is prose", () => {
    expect(
      keywordFallback("set an alarm", [alarm, ask], [], "", "Sure, one moment."),
    ).toEqual({
      qualified: ASK_USER_QUALIFIED,
      args: {
        question: TIME_Q,
        options: ["In 10 minutes", "In 30 minutes", "In 1 hour"],
      },
    });
  });

  it("spends the canned question when the model repeats its question", () => {
    // The model re-asking the same question must not loop the same card —
    // the fallback moves on to the canned time question instead.
    expect(
      keywordFallback("set an alarm", [alarm, ask], askedModelQ, "wake up", MODEL_Q),
    ).toEqual({
      qualified: ASK_USER_QUALIFIED,
      args: {
        question: TIME_Q,
        options: ["In 10 minutes", "In 30 minutes", "In 1 hour"],
      },
    });
  });

  it("creates the alarm straight from a tapped option", () => {
    // The quick-pick options must parse through alarmTimeArgs so a tap
    // sets the alarm without another model round-trip.
    expect(
      keywordFallback("set an alarm", [alarm, ask], askedModelQ, "In 30 minutes"),
    ).toEqual({
      qualified: "builtin__alarm_create",
      args: { in_minutes: 30, message: "set an alarm" },
    });
    expect(
      keywordFallback("set an alarm", [alarm, ask], askedModelQ, "In 1 hour"),
    ).toMatchObject({ args: { in_minutes: 60 } });
  });

  it("accepts a fresh model question after a different earlier ask", () => {
    expect(
      keywordFallback("set an alarm", [alarm, ask], askedModelQ, "wake up", "And what should it say when it rings?"),
    ).toEqual({
      qualified: ASK_USER_QUALIFIED,
      args: { question: "And what should it say when it rings?", silent: true },
    });
  });

  it("stops asking once the canned time question ran unanswered", () => {
    expect(
      keywordFallback("set an alarm", [alarm, ask], spentTimeQ, "morning", "What label?"),
    ).toBeNull();
  });

  it("never exceeds two cards per turn", () => {
    const twoAsks = [
      ...askedModelQ,
      { qualified: ASK_USER_QUALIFIED, args: { question: "What label?" } },
    ];
    expect(
      keywordFallback("set an alarm", [alarm, ask], twoAsks, "nothing", "Another question?"),
    ).toBeNull();
  });
});

describe("looksLikeQuestion", () => {
  it("matches short question-shaped replies", () => {
    expect(looksLikeQuestion("What would you like the alarm to say?")).toBe(true);
    expect(looksLikeQuestion("  should it ring at 7?  ")).toBe(true);
  });

  it("leaves prose and long replies alone", () => {
    expect(looksLikeQuestion("Setting the alarm now.")).toBe(false);
    expect(looksLikeQuestion("")).toBe(false);
    expect(looksLikeQuestion(`Why ${"x".repeat(200)}?`)).toBe(false);
  });
});

describe("lastUserText targets the current request", () => {
  const nudge =
    "Original user goal (still pending until ALL steps done): set me an alarm\n[tool none result]\nNo tool was called.\nDecide the NEXT tool call now, or reply with the final text only if every requested action is complete. Keep working: call the next MCP tool now.";

  it("scans past tool results and nudges to the newest real user text", () => {
    // Forward scanning returned the session's OLDEST user message once
    // history rode in the wire, aiming the fallback at a request from
    // turns ago.
    const convo = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "Hi!" },
      { role: "user", content: "set me an alarm" },
      { role: "assistant", content: "" },
      { role: "user", content: nudge },
    ];
    expect(lastUserText(convo)).toBe("set me an alarm");
  });

  it("reads gemini-style parts and openai-style block content", () => {
    expect(lastUserText([{ role: "user", parts: [{ text: "set an alarm" }] }])).toBe(
      "set an alarm",
    );
    expect(
      lastUserText([
        { role: "user", content: [{ type: "text", text: "remind me at 6" }] },
      ]),
    ).toBe("remind me at 6");
  });

  it("falls back to the pinned goal when only tool results remain", () => {
    expect(lastUserText([{ role: "user", content: "[tool x__y result]\nstuff" }])).toBe("");
  });
});

describe("askUserAnswer extraction", () => {
  const answered =
    '[tool builtin__ask_user result]\nThe user answered: "7am"\nDecide the NEXT tool call now, or reply with the final text only if every requested action is complete.';
  const skipped =
    "[tool builtin__ask_user result]\nThe user did not answer (skipped, timed out, or the request was cancelled). Do not call ask_user again for this task; continue with a reasonable assumption or say what information is missing in your final reply.\nDecide the NEXT tool call now, or reply with the final text only if every requested action is complete.";

  it("reads the newest ask_user result, openai tool-role shape", () => {
    const convo = [
      { role: "user", content: "set me an alarm" },
      { role: "tool", content: answered },
    ];
    expect(askUserAnswer(convo)).toBe("7am");
  });

  it("returns '' for a skipped question instead of an older turn's answer", () => {
    const convo = [
      { role: "user", content: answered },
      { role: "user", content: "set another alarm" },
      { role: "user", content: skipped },
    ];
    expect(askUserAnswer(convo)).toBe("");
  });

  it("reads anthropic blocks and gemini parts", () => {
    expect(
      askUserAnswer([{ role: "user", content: [{ type: "text", text: answered }] }]),
    ).toBe("7am");
    expect(askUserAnswer([{ role: "user", parts: [{ text: answered }] }])).toBe("7am");
  });

  it("returns '' when ask_user never ran", () => {
    expect(askUserAnswer([{ role: "user", content: "set me an alarm" }])).toBe("");
  });
});

it("MCP_MAX_TEXT_STEPS bounds the nudge loop", () => {
  expect(MCP_MAX_TEXT_STEPS).toBeGreaterThan(0);
  expect(Number.isFinite(MCP_MAX_TEXT_STEPS)).toBe(true);
});
