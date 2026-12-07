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
  toAnthropicTools,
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
  emitDiff,
  emitFinalText,
  finalReplyResult,
  getReplyContribution,
  replyToolName,
  tagKinds,
} from "../reply";
import { doFetch, canStream, responseIsEventStream, throwIfHttpError } from "../fetch";
import { anthropicToolResultBlocks, anthropicAttachmentBlocks, convoHasMedia, stripConvoMedia, serverRejectionReason } from "../media-parts";
import { readSse, extractPartialText } from "../sse";

export class AnthropicProvider implements Provider {
  readonly kind = "anthropic" as const;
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
    const base = this.cfg.url.replace(/\/+$/, "").replace(/\/v1$/, "");
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    };
    if (this.cfg.apiKey) headers["x-api-key"] = this.cfg.apiKey;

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
    // The reply shape (schema/carrier tool) comes from whichever plugin
    // contributed a ReplyContribution — null = plain prose chat, no tool.
    const reply = getReplyContribution();
    const carrier = replyToolName(reply);
    const kinds = tagKinds(reply);
    const anthropicTools: Record<string, unknown>[] = [
      ...(reply
        ? [
            {
              name: carrier,
              description: "Emit a structured reply.",
              input_schema: reply.schema,
            },
          ]
        : []),
      ...toAnthropicTools(mcpTools),
    ];
    const built0 = buildMessages(messages, this.cfg.persona, memoryContext);
    const sysBase = msgText(built0[0]);
    // User turns with attachments become content blocks (text first, media
    // after) instead of a plain string.
    const convo: any[] = built0
      .filter((m) => m.role !== "system")
      .map((m) =>
        m.attachments?.length
          ? {
              role: m.role,
              content: [
                { type: "text", text: msgText(m) },
                ...anthropicAttachmentBlocks(m.attachments),
              ],
            }
          : { role: m.role, content: msgText(m) },
      );
    // The turn's request: the newest real user message, not the session's
    // oldest one (the wire carries up to 30 turns of history — see
    // lastUserText). Feeds the tool-result pinning and taskLooksComplete.
    const goal = lastUserText(convo);
    const callsSoFar: ToolAttempt[] = [];
    // Consecutive text-only steps nudged without progress (see
    // MCP_MAX_TEXT_STEPS); reset wherever a tool call actually runs.
    let textOnlySteps = 0;
    let streamDisabled = false;
    let replyToolDisabled = false;
    // Context-fill detection (net/compact.ts): see openai.ts. Anthropic puts
    // input tokens on message_start and cumulative output tokens on
    // message_delta.
    let lastUsage: ProviderUsage | undefined;

    // Every admitted nonempty batch consumes one action step; nudges and
    // compatibility retries have independent finite caps. Terminal returns.
    for (let step = 0; ; step++) {
      assertToolDispatchActive(signal);
      onPhase?.("model");
      const lastStep = budget.terminal(callsSoFar.length);
      if (lastStep && !synthesisNotified) {
        synthesisNotified = true;
        convo.push({role:"user",content:budget.notice(callsSoFar)});
      }
      const availableTools = lastStep
        ? (reply && !replyToolDisabled ? anthropicTools.filter((t) => t.name === carrier) : [])
        : anthropicTools;
      const body = {
        model: this.cfg.model,
        max_tokens: 1024,
        ...(typeof sysBase === "string"
          ? { system: step === 0 && hint ? `${sysBase}${hint}` : sysBase }
          : {}),
        messages: convo,
        stream: !streamDisabled,
        ...(availableTools.length ? {
          tools: availableTools,
          tool_choice: lastStep && reply && !replyToolDisabled
            ? { type: "tool", name: carrier }
            : { type: "auto" },
        } : {}),
      };

      let res = await doFetch(`${base}/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) {
        // Anthropic rejects image/document blocks whose format it can't
        // ingest (HTTP 400) or requests over limits (422). Strip media
        // blocks once and retry with notes so the turn still completes.
        if (convoHasMedia(convo) && (res.status === 400 || res.status === 422)) {
          const t = await res.text().catch(() => "");
          console.warn(
            `[llm] media blocks rejected (HTTP ${res.status}), retrying with media stripped${t ? `: ${t.slice(0, 160)}` : ""}`,
          );
          stripConvoMedia(convo, serverRejectionReason(t));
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
        if (lastStep && reply && !replyToolDisabled && (res.status === 400 || res.status === 422)) {
          replyToolDisabled = true;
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
      type Block = {
        kind: "avatar" | "mcp" | "text" | "thinking";
        id: string;
        name: string;
        json: string;
        text: string;
      };
      const blocks = new Map<number, Block>();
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
        if (chunk?.type === "message_start") {
          const n = Number(chunk.message?.usage?.input_tokens);
          if (Number.isFinite(n)) stepIn = n;
        } else if (chunk?.type === "message_delta") {
          const n = Number(chunk.usage?.output_tokens);
          if (Number.isFinite(n)) stepOut = n;
        }
        if (chunk?.type === "content_block_start") {
          const cb = chunk.content_block ?? {};
          const kind: Block["kind"] =
            cb.type === "tool_use"
              ? reply && cb.name === carrier
                ? "avatar"
                : "mcp"
              : cb.type === "thinking"
                ? "thinking"
                : "text";
          blocks.set(chunk.index, {
            kind,
            id: String(cb.id ?? ""),
            name: String(cb.name ?? ""),
            json: "",
            text: "",
          });
        } else if (chunk?.type === "content_block_delta") {
          const b = blocks.get(chunk.index);
          if (!b) return;
          const d = chunk.delta;
          if (
            d?.type === "input_json_delta" &&
            typeof d.partial_json === "string"
          ) {
            b.json += d.partial_json;
            if (b.kind === "avatar")
              emitDiff(extractPartialText(b.json), st, onToken);
          } else if (d?.type === "thinking_delta" && typeof d.thinking === "string") {
            b.text += d.thinking;
            if (b.kind === "thinking") onThinking?.(d.thinking);
          } else if (d?.type === "text_delta" && typeof d.text === "string") {
            b.text += d.text;
            if (b.kind === "text") emitDiff(b.text, st, onToken);
          }
        }
      };
      if (jsonResponse) {
        stepIn = Number(jsonResponse.usage?.input_tokens) || 0;
        stepOut = Number(jsonResponse.usage?.output_tokens) || 0;
        for (const [index, b] of (jsonResponse.content ?? []).entries()) {
          consume(JSON.stringify({ type: "content_block_start", index, content_block: b }));
          const delta = b.type === "tool_use"
            ? { type: "input_json_delta", partial_json: JSON.stringify(b.input ?? {}) }
            : b.type === "thinking"
              ? { type: "thinking_delta", thinking: b.thinking ?? "" }
              : { type: "text_delta", text: b.text ?? "" };
          consume(JSON.stringify({ type: "content_block_delta", index, delta }));
        }
      } else {
        await readSse(res, signal, consume);
        requireSseData(parsedFrames);
      }
      if (stepIn || stepOut) {
        lastUsage = {
          // A server that omits input tokens keeps the previous turn's
          // (larger) value — overestimating only makes compaction fire
          // earlier, which is the safe direction.
          inputTokens: stepIn || lastUsage?.inputTokens || 0,
          outputTokens: stepOut || lastUsage?.outputTokens || 0,
        };
      }
      const ordered = [...blocks.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, b]) => b);
      const mcpCalls: McpNativeCall[] = [];
      let avatarJson = "";
      for (const b of ordered) {
        if (b.kind === "mcp" && b.name) {
          let args: unknown = {};
          try {
            args = b.json ? JSON.parse(b.json) : {};
          } catch {
            args = {};
          }
          mcpCalls.push({
            id: b.id || `${step}-${b.name}`,
            qualified: b.name,
            args,
          });
        } else if (b.kind === "avatar") {
          avatarJson = b.json;
        }
      }
      // Stream any remaining reply text (falls back to plain text
      // when the model skips the reply JSON shape so TTS still speaks).
      emitFinalText(avatarJson, st, onToken, kinds);
      const replyText =
        extractPartialText(avatarJson) ||
        ordered.filter((b) => b.kind === "text").map((b) => b.text).join("") ||
        (() => {
          try {
            return finalReplyResult(avatarJson || "{}", kinds).text;
          } catch {
            return "";
          }
        })();
      if (lastStep) {
        mcpCalls.length = 0;
        if (!replyText.trim()) return {...budgetFallbackResult(callsSoFar,onToken,budget.reason),usage:lastUsage};
      }
      if (!mcpCalls.length) {
        if (!mcpCalls.length && !lastStep && mcpArmed) {
          // The model's step text (plain text blocks + the reply shape's
          // text) — the fallback checks whether it was itself a question.
          const stepText =
            ordered
              .filter((b) => b.kind === "text" && b.text)
              .map((b) => b.text)
              .join("\n") ||
            replyText ||
            avatarJson;
          const fbRaw = keywordFallback(
            lastUserText(convo),
            mcpTools,
            callsSoFar,
            askUserAnswer(convo),
            stepText,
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
            convo.push({
              role: "assistant",
              content: replyText || avatarJson,
            });
            convo.push({
              role: "user",
              content: anthropicToolResultBlocks(fb.qualified, output, goal),
            });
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
              convo.push({
                role: "assistant",
                content: replyText || avatarJson,
              });
              convo.push({
                role: "user",
                content: `${toolResultMessage("none", "No tool was called.", goal)} Keep working: call the next MCP tool now.`,
              });
              continue;
            }
          }
        }
        console.log(`[mcp] step ${step + 1}: no tool call, replying direct`);
        const parsed = finalReplyResult(avatarJson || "{}", kinds);
        const finalText = parsed.text || replyText;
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
      const freshIds = new Set(batch.calls.map(c=>c.id));
      if (!freshIds.size && !lastStep) {
        if (++textOnlySteps > MCP_MAX_TEXT_STEPS) { budget.stop("Repeated duplicate tool calls made no progress."); continue; }
        console.log(
          `[mcp] step ${step + 1}: only duplicate alarm calls, nudging to reply`,
        );
        convo.push({ role: "assistant", content: replyText || avatarJson });
        convo.push({
          role: "user",
          content: [
            {
              type: "text",
              text: toolResultMessage(
                "alarms__alarm_create",
                "The alarm is already set — do not call alarms__alarm_create again. Now reply to the user confirming the alarm.",
                goal,
              ),
            },
          ],
        });
        continue;
      }
      const assistantContent: any[] = [];
      for (const b of ordered) {
        if (b.kind === "text" && b.text)
          assistantContent.push({ type: "text", text: b.text });
        else if (b.kind === "avatar" && b.json) {
          let input: unknown = {};
          try {
            input = JSON.parse(b.json);
          } catch {
            input = {};
          }
          assistantContent.push({
            type: "tool_use",
            id: b.id,
            name: carrier,
            input,
          });
        } else if (b.kind === "mcp" && freshIds.has(b.id)) {
          let input: unknown = {};
          try {
            input = b.json ? JSON.parse(b.json) : {};
          } catch {
            input = {};
          }
          assistantContent.push({
            type: "tool_use",
            id: b.id,
            name: b.name,
            input,
          });
        }
      }
      const freshCalls = mcpCalls.filter((c) => freshIds.has(c.id));
      // Progress: real calls are about to run, so the text-only nudge
      // counter starts over.
      budget.actionSteps++;
      textOnlySteps = 0;
      convo.push({ role: "assistant", content: assistantContent });
      const results: any[] = [];
      for (const c of freshCalls) {
        console.log(`[mcp] step ${step + 1}: ${c.qualified}`);
        assertToolDispatchActive(signal);
        callsSoFar.push({ qualified: c.qualified, args: c.args });
        const output = await execMcpCall(c.qualified, c.args, signal, onPhase, onToolObservation);
        callsSoFar[callsSoFar.length - 1].resultReceived = true;
        results.push({
          type: "tool_result",
          tool_use_id: c.id,
          content: anthropicToolResultBlocks(c.qualified, output, goal),
        });
      }
      convo.push({ role: "user", content: results });
    }
  }

  /** Plain completion for history compaction (net/compact.ts): no tools, no
   *  reply shaping — just the text. */
  async complete(messages: ChatMessage[], signal: AbortSignal): Promise<string> {
    const base = this.cfg.url.replace(/\/+$/, "").replace(/\/v1$/, "");
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    };
    if (this.cfg.apiKey) headers["x-api-key"] = this.cfg.apiKey;
    // The Messages API rejects system roles inside messages — lift a leading
    // system message into the system field (compaction sends one).
    const hasSystem = messages[0]?.role === "system";
    const rest = hasSystem ? messages.slice(1) : messages;
    const body: Record<string, unknown> = {
      model: this.cfg.model,
      max_tokens: 1024,
      messages: rest.map((m) => ({ role: m.role, content: msgText(m) })),
      stream: false,
    };
    if (hasSystem) body.system = msgText(messages[0]);
    let res = await doFetch(`${base}/v1/messages`, {
      method: "POST",
      headers,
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
        if (chunk.type === "content_block_start" && chunk.content_block?.type === "text") text += chunk.content_block.text || "";
        if (chunk.type === "content_block_delta" && chunk.delta?.type === "text_delta") text += chunk.delta.text || "";
      });
      requireSseData(frames);
      return text;
    }
    const raw = await res.json();
    const blocks = Array.isArray(raw?.content) ? raw.content : [];
    return blocks
      .filter((b: any) => b?.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("");
  }
}
