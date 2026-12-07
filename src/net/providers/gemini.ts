import { selectResponseFormat, requireSseData } from "../response-format";
import type {
  Provider,
  ProviderConfig,
  ProviderRequest,
  ProviderResult,
  ProviderUsage,
  McpNativeCall,
} from "../types";
import type { ChatMessage } from "../protocol";
import {
  fetchMcpTools,
  mcpSystemHint,
  toGeminiDeclarations,
  execMcpCall,
  isToolDisabled,
} from "../tools";
import { askUserTool } from "../ask-user";
import {
  ToolLoopBudget,
  budgetFallbackResult,
  MCP_MAX_TEXT_STEPS,
  type ToolAttempt,
  prepareToolBatch,
  assertToolDispatchActive,
  shouldUseMcp,
  keywordFallback,
  dropDuplicateAlarms,
  taskLooksComplete,
  toolResultMessage,
  lastUserText,
  askUserAnswer,
} from "../loop";
import {
  buildMessages,
  msgText,
  emitFinalText,
  finalReplyResult,
  getReplyContribution,
  toGeminiSchema,
  tagKinds,
} from "../reply";
import { doFetch, canStream, responseIsEventStream, throwIfHttpError } from "../fetch";
import { geminiToolResultParts, geminiAttachmentParts, convoHasMedia, stripConvoMedia, serverRejectionReason } from "../media-parts";
import { readSse } from "../sse";

export class GeminiProvider implements Provider {
  readonly kind = "gemini" as const;
  constructor(private cfg: ProviderConfig) {}

  async chat({
    messages,
    signal,
    memoryContext,
    onToken,
    onThinking,
    onPhase,
    onToolObservation,
    onProgress,
  }: ProviderRequest): Promise<ProviderResult> {
    const base = this.cfg.url.replace(/\/+$/, "").replace(/\/v1(beta)?$/, "");
    const key = encodeURIComponent(this.cfg.apiKey);

    const budget = new ToolLoopBudget(this.cfg.toolBudget);
    let synthesisNotified = false;
    onPhase?.("tool");
    const probeTools = await fetchMcpTools();
    onPhase?.("model");
    const mcpArmed = shouldUseMcp(messages, probeTools);
    // ask_user rides along on every message so unclear instructions can be
    // clarified; the nudge gate below stays keyed to mcpArmed so casual
    // chat never gets "keep working" nudges.
    const mcpTools = (mcpArmed ? [...probeTools, askUserTool()] : [askUserTool()]).filter(
      (t) => !isToolDisabled(t.qualified),
    );
    if (!mcpArmed && probeTools.length)
      console.log("[mcp] idle for this message");
    const hint = mcpSystemHint(mcpTools);
    const declarations = toGeminiDeclarations(mcpTools);
    // The reply shape (schema) comes from whichever plugin contributed a
    // ReplyContribution — null = plain prose chat, no response schema.
    const reply = getReplyContribution();
    const kinds = tagKinds(reply);
    const builtBase = buildMessages(messages, this.cfg.persona, memoryContext);
    const sysBase = msgText(builtBase[0]);
    // Gemini contents (model/user only); tool I/O replays as text parts.
    // User turns with attachments get media parts appended after the text.
    let contents: any[] = builtBase
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts:
          m.attachments?.length
            ? [
                { text: msgText(m) },
                ...geminiAttachmentParts(m.attachments),
              ]
            : [{ text: msgText(m) }],
      }));
    // The turn's request: the newest real user message, not the session's
    // oldest one (the wire carries up to 30 turns of history — see
    // lastUserText, which reads Gemini's parts shape directly).
    const goal = lastUserText(contents);
    const callsSoFar: ToolAttempt[] = [];
    // Consecutive text-only steps nudged without progress (see
    // MCP_MAX_TEXT_STEPS); reset wherever a tool call actually runs.
    let textOnlySteps = 0;
    let streamDisabled = false;
    let replySchemaDisabled = false;
    // Context-fill detection (net/compact.ts): see openai.ts. Gemini reports
    // cumulative usageMetadata on every chunk.
    let lastUsage: ProviderUsage | undefined;

    // Every admitted nonempty batch consumes one action step; nudges and
    // compatibility retries have independent finite caps. Terminal returns.
    for (let step = 0; ; step++) {
      assertToolDispatchActive(signal);
      onPhase?.("model");
      const lastStep = budget.terminal(callsSoFar.length);
      if (lastStep && !synthesisNotified) {
        synthesisNotified = true;
        contents.push({role:"user",parts:[{text:budget.notice(callsSoFar)}]});
      }
      const body: Record<string, unknown> = {
        ...(typeof sysBase === "string"
          ? {
              systemInstruction: {
                role: "system",
                parts: [
                  { text: step === 0 && hint ? `${sysBase}${hint}` : sysBase },
                ],
              },
            }
          : {}),
        contents,
        ...(!lastStep && declarations.length
          ? { tools: [{ functionDeclarations: declarations }] }
          : {}),
        // Structured output on every step so the reply always parses (only
        // with a reply contribution; plain chat keeps free-form text).
        ...(reply && !replySchemaDisabled
          ? {
              generationConfig: {
                responseMimeType: "application/json",
                responseSchema: toGeminiSchema(reply.schema),
              },
            }
          : {}),
      };

      const streamUrl = `${base}/v1beta/models/${encodeURIComponent(this.cfg.model)}:${streamDisabled ? "generateContent?" : "streamGenerateContent?alt=sse&"}key=${key}`;
      let res = await doFetch(streamUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) {
        // Gemini rejects inline_data whose format it can't ingest (400) or
        // oversized requests (413/422). Strip media parts once and retry
        // with notes so the turn still completes.
        if (convoHasMedia(contents) && (res.status === 400 || res.status === 413 || res.status === 422)) {
          const t = await res.text().catch(() => "");
          console.warn(
            `[llm] media parts rejected (HTTP ${res.status}), retrying with media stripped${t ? `: ${t.slice(0, 160)}` : ""}`,
          );
          stripConvoMedia(contents, serverRejectionReason(t));
          if (!budget.retry()) return {...budgetFallbackResult(callsSoFar,onToken,budget.reason),usage:lastUsage};
          step--;
          continue;
        }
        if (!streamDisabled && [400, 404, 422, 501].includes(res.status)) {
          streamDisabled = true;
          if (!budget.retry()) return {...budgetFallbackResult(callsSoFar,onToken,budget.reason),usage:lastUsage};
          step--;
          continue;
        }
        if (lastStep && reply && !replySchemaDisabled && (res.status === 400 || res.status === 422)) {
          replySchemaDisabled = true;
          if (!budget.retry()) return {...budgetFallbackResult(callsSoFar,onToken,budget.reason),usage:lastUsage};
          step--;
          continue;
        }
        await throwIfHttpError(res);
      }
      if (!canStream(res) && responseIsEventStream(res) && !streamDisabled) {
        // Retry the same bounded step on the actual non-stream endpoint;
        // never force a final reply or bypass the ordinary tool parser.
        streamDisabled = true;
        if (!budget.retry()) return {...budgetFallbackResult(callsSoFar,onToken,budget.reason),usage:lastUsage};
        step--;
        continue;
      }
      const selected = await selectResponseFormat(res,signal,onProgress);
      res = selected.response;
      const jsonResponse = selected.sse ? null : await res.json();
      let accText = "";
      // Thought summaries stream as their own parts; keep them out of the
      // reply text (they must not reach TTS or the final reply parse).
      let accThought = "";
      let seenThought = 0;
      const mcpCalls: McpNativeCall[] = [];
      const seenCalls = new Set<string>();
      const st = { emitted: "" };
      let stepIn = 0;
      let stepOut = 0;
      let parsedFrames = 0;
      const consume = (data: string) => {
        onProgress?.();
        let chunk: any;
        try {
          chunk = JSON.parse(data);
        } catch {
          return;
        }
        parsedFrames++;
        const um = chunk?.usageMetadata;
        if (um && typeof um === "object") {
          const p = Number(um.promptTokenCount);
          const c = Number(um.candidatesTokenCount);
          if (Number.isFinite(p)) stepIn = p;
          if (Number.isFinite(c)) stepOut = c;
        }
        const parts = chunk?.candidates?.[0]?.content?.parts ?? [];
        for (const p of parts) {
          if (typeof p?.text === "string" && p.text) {
            if (p.thought === true) {
              accThought += p.text;
              if (accThought.length > seenThought) {
                onThinking?.(accThought.slice(seenThought));
                seenThought = accThought.length;
              }
            } else {
              accText += p.text;
              emitFinalText(accText, st, onToken, kinds);
            }
          }
          const fc = p?.functionCall;
          if (fc && typeof fc.name === "string") {
            const key = `${fc.name}:${JSON.stringify(fc.args ?? {})}`;
            if (seenCalls.has(key)) continue;
            seenCalls.add(key);
            mcpCalls.push({
              id: `${step}-${mcpCalls.length}`,
              qualified: fc.name,
              args: fc.args ?? {},
            });
          }
        }
      };
      if (jsonResponse) consume(JSON.stringify(jsonResponse));
      else { await readSse(res, signal, consume); requireSseData(parsedFrames); }
      emitFinalText(accText, st, onToken, kinds);
      if (stepIn || stepOut) {
        lastUsage = {
          inputTokens: stepIn || lastUsage?.inputTokens || 0,
          outputTokens: stepOut || lastUsage?.outputTokens || 0,
        };
      }
      if (lastStep) {
        mcpCalls.length = 0;
        if (!finalReplyResult(accText,kinds).text.trim()) return {...budgetFallbackResult(callsSoFar,onToken,budget.reason),usage:lastUsage};
      }
      if (!mcpCalls.length) {
        if (!mcpCalls.length && !lastStep && mcpArmed) {
          const fbRaw = keywordFallback(
            lastUserText(contents),
            mcpTools,
            callsSoFar,
            askUserAnswer(contents),
            accText,
          );
          const fb = fbRaw && dropDuplicateAlarms([fbRaw], callsSoFar)[0];
          if (fb) {
            console.log(
              `[mcp] keyword fallback: ${fb.qualified} ${JSON.stringify(fb.args)}`,
            );
            const batch = prepareToolBatch([fb],callsSoFar,signal,budget.policy);
            if (batch.reason) { budget.stop(batch.reason); continue; }
            budget.actionSteps++;
            assertToolDispatchActive(signal);
            callsSoFar.push(fb);
            textOnlySteps = 0;
            const output = await execMcpCall(fb.qualified, fb.args, signal, onPhase, onToolObservation);
            callsSoFar[callsSoFar.length - 1].resultReceived = true;
            contents = [
              ...contents,
              { role: "model", parts: [{ text: accText }] },
              {
                role: "user",
                parts: geminiToolResultParts(fb.qualified, output, goal),
              },
            ];
            continue;
          }
          // Capped: a goal no available tool can complete (missing detail
          // nobody asks about) would otherwise nudge forever, re-streaming
          // the same text into the bubble each step.
          if (!taskLooksComplete(goal, callsSoFar)) {
            if (textOnlySteps >= MCP_MAX_TEXT_STEPS) {
              console.log(
                `[mcp] step ${step + 1}: nudge cap reached, accepting the text reply`,
              );
            } else {
              textOnlySteps++;
              console.log(
                `[mcp] step ${step + 1}: task incomplete, nudging for next tool`,
              );
              contents = [
                ...contents,
                { role: "model", parts: [{ text: accText }] },
                {
                  role: "user",
                  parts: [
                    {
                      text: `${toolResultMessage("none", "No tool was called.", goal)} Keep working: call the next MCP tool now.`,
                    },
                  ],
                },
              ];
              continue;
            }
          }
        }
        console.log(`[mcp] step ${step + 1}: no tool call, replying direct`);
        const parsed = finalReplyResult(accText, kinds);
        const finalText = parsed.text || st.emitted;
        if (
          finalText &&
          finalText.length > st.emitted.length &&
          finalText.startsWith(st.emitted)
        ) {
          onToken?.(finalText.slice(st.emitted.length));
        }
        return {
          ...parsed,
          text: finalText,
          mcpCalls: callsSoFar.map((c) => c.qualified),
          usage: lastUsage,
        };
      }
      const batch = prepareToolBatch(mcpCalls,callsSoFar,signal,budget.policy);
      if (batch.reason) { budget.stop(batch.reason); continue; }
      const freshCalls = batch.calls;
      if (!freshCalls.length && !lastStep) {
        if (++textOnlySteps > MCP_MAX_TEXT_STEPS) { budget.stop("Repeated duplicate tool calls made no progress."); continue; }
        console.log(
          `[mcp] step ${step + 1}: only duplicate alarm calls, nudging to reply`,
        );
        contents = [
          ...contents,
          { role: "model", parts: [{ text: accText }] },
          {
            role: "user",
            parts: [
              {
                text: toolResultMessage(
                  "alarms__alarm_create",
                  "The alarm is already set — do not call alarms__alarm_create again. Now reply to the user confirming the alarm.",
                  goal,
                ),
              },
            ],
          },
        ];
        continue;
      }
      contents = [...contents, { role: "model", parts: [{ text: accText }] }];
      // Progress: real calls are about to run, so the text-only nudge
      // counter starts over.
      budget.actionSteps++;
      textOnlySteps = 0;
      for (const c of freshCalls) {
        console.log(`[mcp] step ${step + 1}: ${c.qualified}`);
        assertToolDispatchActive(signal);
        callsSoFar.push({ qualified: c.qualified, args: c.args });
        const output = await execMcpCall(c.qualified, c.args, signal, onPhase, onToolObservation);
        callsSoFar[callsSoFar.length - 1].resultReceived = true;
        contents = [
          ...contents,
          {
            role: "user",
            parts: geminiToolResultParts(c.qualified, output, goal),
          },
        ];
      }
    }
  }

  /** Plain completion for history compaction (net/compact.ts): no tools, no
   *  structured response schema — just the text. */
  async complete(messages: ChatMessage[], signal: AbortSignal): Promise<string> {
    const base = this.cfg.url.replace(/\/+$/, "").replace(/\/v1(beta)?$/, "");
    // systemInstruction carries a leading system message (compaction sends
    // one); the rest map to user/model contents like chat() does.
    const hasSystem = messages[0]?.role === "system";
    const rest = hasSystem ? messages.slice(1) : messages;
    const body: Record<string, unknown> = {
      contents: rest.map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: msgText(m) }],
      })),
    };
    if (hasSystem) {
      body.systemInstruction = {
        role: "system",
        parts: [{ text: msgText(messages[0]) }],
      };
    }
    const url = `${base}/v1beta/models/${encodeURIComponent(this.cfg.model)}:generateContent?key=${encodeURIComponent(this.cfg.apiKey)}`;
    let res = await doFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}: ${t.slice(0, 200)}`);
    }
    const selected = await selectResponseFormat(res,signal);
    res = selected.response;
    if (selected.sse) {
      let text = "", frames = 0;
      await readSse(res,signal,data=>{
        const chunk = JSON.parse(data);
        frames++;
        for (const part of chunk?.candidates?.[0]?.content?.parts ?? [])
          if (typeof part.text === "string" && !part.thought) text += part.text;
      });
      requireSseData(frames);
      return text;
    }
    const raw = await res.json();
    const parts = raw?.candidates?.[0]?.content?.parts ?? [];
    return parts
      .filter((p: any) => typeof p?.text === "string")
      .map((p: any) => p.text)
      .join("");
  }
}
