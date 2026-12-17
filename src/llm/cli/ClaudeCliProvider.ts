// Claude Code CLI provider (`claude -p`, spec 2.4 and 4.2).
//
// Flags, checked against `claude --help` 2.1.283 and smoke-tested:
//   -p --input-format stream-json   the prompt is one user message on stdin,
//                                   as API content blocks: text plus base64
//                                   images inline, so no tool is needed to
//                                   read slide images
//   --output-format stream-json --verbose
//                                   required with stream-json input; the last
//                                   line is the result event (`result`,
//                                   `usage`, `modelUsage`, `total_cost_usd`)
//   --system-prompt <text>          replaces the default coding-agent prompt:
//                                   the fixed instructions are ours and cacheable
//   --tools ""                      no tools at all, so every call is a single
//                                   model turn and the model cannot touch files
//   --no-session-persistence        nothing saved under ~/.claude
//   --setting-sources ""            no user/project/local settings
//   --strict-mcp-config             no MCP servers
//   --safe-mode                     no CLAUDE.md, skills, plugins, hooks;
//                                   auth and model selection work normally
//   --disable-slash-commands        no skill listing in the prompt
//   --model, --effort               per-task settings
//   --include-partial-messages      (question panel, 2.1.0 spec 7.1, only when
//                                   `claude --help` lists it) adds
//                                   `{"type":"stream_event","event":{"type":
//                                   "content_block_delta","delta":{"type":
//                                   "text_delta","text":...}}}` lines while the
//                                   answer is written (format of 2.1.312);
//                                   the result event at the end is unchanged.
//                                   A message_start after some text (the CLI
//                                   retried the turn) starts the answer over
// `--json-schema` is not used: Claude answers it through an extra tool turn
// that re-sends the whole prompt (measured: 2 turns instead of 1). The
// answer format is stated in the prompt and validated in code instead.

import { LLMUsage } from "../../types";
import { CliCall, CliCallResult, CliProviderBase } from "./CliProviderBase";
import { CliRunError, runCli, unknownOptionMessage } from "./CliRunner";
import { isSafeModelName } from "../../settings/llmSettings";

export interface ClaudeArgsInput {
  model: string;
  effort: string;
  systemPrompt?: string;
  /** Stream the answer (`--include-partial-messages`). */
  partialMessages?: boolean;
}

/** The streaming flag; used only when the CLI's help lists it (OPTIONAL_CLI_FEATURES). */
export const PARTIAL_MESSAGES_FLAG = "--include-partial-messages";

/**
 * With the streaming flag every call prints while the model thinks and
 * writes, so the per-call time limits silence, and a call that keeps
 * printing may run this many times longer before it is stopped. A long
 * batch that is still being written is then not thrown away and asked for
 * again in halves (it was: 300 s lost per batch on a slow model or effort).
 */
export const ACTIVE_TIMEOUT_FACTOR = 4;

export function buildClaudeArgs(input: ClaudeArgsInput): string[] {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--safe-mode",
    "--disable-slash-commands",
    "--system-prompt",
    input.systemPrompt?.trim() || "You are a helpful assistant.",
    "--tools",
    "",
  ];
  if (input.model) args.push("--model", input.model);
  if (input.effort) args.push("--effort", input.effort);
  if (input.partialMessages) args.push(PARTIAL_MESSAGES_FLAG);
  return args;
}

/**
 * The answer text of one stream-json line, when it is a text piece of a
 * partial message (`stream_event` with a `text_delta`); null for every other
 * line (thinking pieces, block starts and stops, the final events).
 */
export function streamTextDelta(line: string): string | null {
  return streamEvent(line)?.text ?? null;
}

/** True for the `message_start` stream event: a new model message begins. */
export function isMessageStart(line: string): boolean {
  return streamEvent(line)?.start === true;
}

/** A stream_event line read: its text piece, or that a message starts; null for any other line. */
function streamEvent(line: string): { text?: string; start?: boolean } | null {
  const t = line.trim();
  if (!t.startsWith("{") || !t.includes('"stream_event"')) return null;
  try {
    const ev = JSON.parse(t) as { type?: unknown; event?: { type?: unknown; delta?: { type?: unknown; text?: unknown } } } | null;
    if (ev?.type !== "stream_event") return null;
    if (ev.event?.type === "message_start") return { start: true };
    if (ev.event?.type !== "content_block_delta") return null;
    const delta = ev.event.delta;
    return delta?.type === "text_delta" && typeof delta.text === "string" ? { text: delta.text } : null;
  } catch {
    return null;
  }
}

/** Appended last (after the per-call content) so the cached prefix stays identical. */
export function schemaInstruction(schema: Record<string, unknown>): string {
  return (
    "\n\n[출력 형식] 다음 JSON 스키마를 따르는 JSON 객체 하나만 출력하시오. 코드 블록이나 설명 없이 JSON만.\n" +
    JSON.stringify(schema)
  );
}

/** One stream-json user message: the prompt text, then the images as base64 blocks. */
export function buildClaudeInput(call: Pick<CliCall, "prompt" | "schema" | "images">): string {
  const text = call.prompt + (call.schema ? schemaInstruction(call.schema) : "");
  const content: Array<Record<string, unknown>> = [{ type: "text", text }];
  for (const img of call.images ?? []) {
    content.push({ type: "text", text: `[슬라이드 ${img.pageNum} 이미지]` });
    content.push({ type: "image", source: { type: "base64", media_type: img.mimeType, data: img.base64 } });
  }
  return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
}

interface ModelUsageEntry {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

interface ClaudeJsonResult {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  total_cost_usd?: number;
  num_turns?: number;
  usage?: {
    input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    output_tokens?: number;
  };
  modelUsage?: Record<string, ModelUsageEntry>;
}

/** The result event: last `{"type":"result"}` line of stream-json (or a single JSON result). */
export function findClaudeResult(stdout: string): ClaudeJsonResult | null {
  const lines = stdout.trim().split("\n").reverse();
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const obj = JSON.parse(t) as { type?: unknown } | null;
      if (obj && obj.type === "result") return obj as ClaudeJsonResult;
    } catch {
      // not a JSON line
    }
  }
  return null;
}

/**
 * Usage of the whole call. `modelUsage` sums every turn and every model the
 * CLI used, so it is preferred; `usage` is the fallback when it is absent.
 */
export function claudeUsage(res: ClaudeJsonResult): LLMUsage {
  const models = Object.values(res.modelUsage ?? {});
  if (models.length > 0) {
    let input = 0;
    let cached = 0;
    let output = 0;
    for (const m of models) {
      input += (m.inputTokens ?? 0) + (m.cacheReadInputTokens ?? 0) + (m.cacheCreationInputTokens ?? 0);
      cached += m.cacheReadInputTokens ?? 0;
      output += m.outputTokens ?? 0;
    }
    return { calls: 1, inputTokens: input, cachedInputTokens: cached, outputTokens: output, imagesSent: 0, costUsd: res.total_cost_usd ?? 0 };
  }
  const u = res.usage ?? {};
  const cached = u.cache_read_input_tokens ?? 0;
  return {
    calls: 1,
    inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + cached,
    cachedInputTokens: cached,
    outputTokens: u.output_tokens ?? 0,
    imagesSent: 0,
    costUsd: res.total_cost_usd ?? 0,
  };
}

/**
 * The model the CLI used: the modelUsage entry with the most output (the
 * CLI can add small calls of another model), else the init event's model.
 * An alias such as "sonnet" comes back as the full id it resolved to.
 */
export function claudeResolvedModel(stdout: string, res: ClaudeJsonResult | null): string {
  const entries = Object.entries(res?.modelUsage ?? {}).filter(([id]) => isSafeModelName(id));
  if (entries.length > 0) {
    entries.sort((a, b) => (b[1].outputTokens ?? 0) - (a[1].outputTokens ?? 0));
    return entries[0][0];
  }
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{") || !t.includes('"init"')) continue;
    try {
      const ev = JSON.parse(t) as { type?: unknown; subtype?: unknown; model?: unknown } | null;
      if (ev?.type === "system" && ev.subtype === "init" && typeof ev.model === "string" && isSafeModelName(ev.model)) return ev.model;
    } catch {
      // not a JSON line
    }
  }
  return "";
}

/** Parse `claude -p --output-format stream-json` stdout. Throws on an error result. */
export function parseClaudeOutput(stdout: string): CliCallResult {
  const res = findClaudeResult(stdout);
  if (!res) throw new CliRunError("exit", "Claude CLI 출력에서 결과를 찾지 못했습니다", "", stdout);
  if (res.is_error || (res.subtype && res.subtype !== "success")) {
    const err = new CliRunError(
      "exit",
      `Claude CLI 오류 (${res.subtype ?? "error"}): ${String(res.result ?? "").slice(0, 300)}`,
      "",
      stdout
    );
    // With is_error the result field is the CLI's error message, not model text.
    err.cliError = String(res.result ?? res.subtype ?? "");
    throw err;
  }
  const model = claudeResolvedModel(stdout, res);
  return { text: typeof res.result === "string" ? res.result : "", usage: claudeUsage(res), ...(model ? { model } : {}) };
}

export class ClaudeCliProvider extends CliProviderBase {
  name = "Claude CLI";
  maxInputTokens = 200000;
  readonly providerId = "claude-cli" as const;
  protected usesFiles = false;

  protected async invoke(call: CliCall): Promise<CliCallResult> {
    const onDelta = call.onDelta;
    const canStream = (this.config.features ?? []).includes(PARTIAL_MESSAGES_FLAG);
    const stream = !!onDelta && canStream;
    /** Some text of the current message has arrived. */
    let started = false;
    // Every call streams when the CLI can: its output shows the call is alive (see ACTIVE_TIMEOUT_FACTOR).
    const args = buildClaudeArgs({ model: this.config.model, effort: this.config.effort, systemPrompt: call.systemPrompt, partialMessages: canStream });
    const perCallMs = Math.round(this.config.timeoutMs * Math.max(1, call.timeoutScale ?? 1));
    try {
      const out = await runCli({
        bin: this.config.bin,
        args,
        input: buildClaudeInput(call),
        cwd: this.config.workDir,
        timeoutMs: canStream ? perCallMs * ACTIVE_TIMEOUT_FACTOR : perCallMs,
        idleTimeoutMs: canStream ? perCallMs : undefined,
        signal: call.signal,
        onStdoutLine: stream
          ? (line) => {
              const piece = streamTextDelta(line);
              if (piece) {
                started = true;
                onDelta?.(piece);
              } else if (started && isMessageStart(line)) {
                started = false;
                call.onReset?.();
              }
            }
          : undefined,
      });
      return parseClaudeOutput(out.stdout);
    } catch (e) {
      const tooOld = e instanceof CliRunError && e.kind === "exit" ? unknownOptionMessage("claude", e.stderr) : null;
      if (tooOld) throw new CliRunError("spawn", tooOld, e instanceof CliRunError ? e.stderr : "");
      // A non-zero exit often still prints the result event with the reason.
      if (e instanceof CliRunError && e.kind === "exit" && e.stdout) {
        const res = findClaudeResult(e.stdout);
        if (res?.result) {
          e.message = `Claude CLI 오류: ${String(res.result).slice(0, 300)}`;
          e.cliError = String(res.result);
        }
      }
      throw e;
    }
  }
}
