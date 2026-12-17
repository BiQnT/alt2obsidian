// Shared logic of the fake `claude` and `codex` executables used by the tests.
// They check the arguments the providers pass (so a wrong flag fails the
// test), read the prompt from stdin, and print canned output in the real
// CLI's format. No network, no tokens.
//
// Environment:
//   FAKE_CLI_LOG      append one JSON line per call {cli, argv, cwd, stdin, images}
//   FAKE_CLI_STATE    JSON file for per-test counters (retry scenarios)
//   FAKE_CLI_MODE     comma-separated: ok | drop:<page> | dropalways:<page> |
//                     short:<page> | hang | limit | badjson | textlimit |
//                     crash | loggedout | hangbig:<n> (hang when the batch has more than n slides) |
//                     dropsection:<n> | dropsectionalways:<n> (transcript section summaries) |
//                     streamhang (claude with --include-partial-messages: two text pieces, then hang) |
//                     slowstream:<ms> (claude with --include-partial-messages: a thinking piece every 100 ms
//                     for <ms>, then the answer; without the flag, silent for <ms>, then the answer) |
//                     streamretry (two text pieces of a first try, then a new message_start and the answer) |
//                     brieffail (the lecture brief's AI call crashes) | briefcopy (its answer also copies a
//                     candidate, names a slide past the deck and a time past the lecture)
//   FAKE_CLI_PIDFILE  (hang) the fake and its child write their pids here
//   FAKE_CLI_TEXT     the answer of a call without a schema (default: a short overview)
//   FAKE_CLAUDE_NO_PARTIAL=1  `claude --help` does not list --include-partial-messages
//
// claude with --include-partial-messages prints the answer as stream_event
// text_delta lines (a few characters each, the format of Claude Code
// 2.1.312) before the usual assistant and result events.

"use strict";
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

function fail(msg, code = 2) {
  process.stderr.write(`error: ${msg}\n`);
  process.exit(code);
}

function readState() {
  const f = process.env.FAKE_CLI_STATE;
  if (!f) return { calls: 0, seen: {} };
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return { calls: 0, seen: {} };
  }
}

function writeState(state) {
  if (process.env.FAKE_CLI_STATE) fs.writeFileSync(process.env.FAKE_CLI_STATE, JSON.stringify(state));
}

function modes() {
  return (process.env.FAKE_CLI_MODE || "ok").split(",").map((m) => m.trim()).filter(Boolean);
}

function readStdin() {
  return fs.readFileSync(0, "utf8");
}

function checkJobDir(cwd) {
  if (!path.basename(cwd).startsWith("alt-to-obs-")) fail(`cwd is not a per-job temp folder: ${cwd}`);
}

/** Answer for the prompt, as an object (structured) or text. */
function answer(stdin, schema) {
  const state = readState();
  state.calls = (state.calls || 0) + 1;
  state.seen = state.seen || {};
  const ms = modes();
  let result;
  if (schema && schema.properties && schema.properties.slides) {
    const slides = [];
    const re = /^### 슬라이드 (\d+) \((\w+)\)/gm;
    let m;
    while ((m = re.exec(stdin)) !== null) {
      const page = Number(m[1]);
      const kind = m[2];
      const seen = (state.seen[page] = (state.seen[page] || 0) + 1);
      if (ms.includes(`dropalways:${page}`)) continue;
      if (ms.includes(`drop:${page}`) && seen === 1) continue;
      const short = ms.includes(`short:${page}`) && seen === 1;
      const body = short ? "짧음" : `슬라이드 ${page} 해설. [[캐시]]를 설명합니다. ` + "가".repeat(kind === "visual" ? 400 : 250);
      slides.push({ slide: page, commentary: body, gist: `슬라이드 ${page}의 요지` });
    }
    result = { slides };
  } else if (schema && schema.properties && schema.properties.sections) {
    // Transcript section summaries (lectures without slides).
    const sections = [];
    const re = /^### 구간 (\d+)/gm;
    let m;
    while ((m = re.exec(stdin)) !== null) {
      const num = Number(m[1]);
      const seen = (state.seen[`s${num}`] = (state.seen[`s${num}`] || 0) + 1);
      if (ms.includes(`dropsectionalways:${num}`)) continue;
      if (ms.includes(`dropsection:${num}`) && seen === 1) continue;
      const summary = `- 구간 ${num}: [[캐시]]를 설명함 [00:00]\n- ` + "내용 ".repeat(40).trim() + "\n\n> [!definition] 캐시\n> 자주 쓰는 데이터를 가까이 두는 메모리";
      sections.push({ section: num, summary, gist: `구간 ${num}의 요지다` });
    }
    result = { sections };
  } else if ((schema && schema.properties && schema.properties.concepts) || /\nLecture summary:\n/.test(stdin)) {
    // Concepts: the 2.0 calls carry the schema; the lecture-level note's call
    // (prompts/concept-extraction.md) asks for the JSON in its own text.
    result = {
      concepts: [
        { name: "캐시", definition: "자주 쓰는 데이터를 가까이 두는 빠른 메모리. ".repeat(4), lectureContext: "p.2에서 소개.", example: "", caution: "", relatedConcepts: ["캐시 일관성"] },
        { name: "캐시 일관성", definition: "여러 캐시가 같은 주소에 대해 같은 값을 보게 하는 성질. ".repeat(3), lectureContext: "p.3", example: "MESI", caution: "", relatedConcepts: ["캐시"] },
      ],
      tags: ["cache", "memory"],
    };
  } else if (schema && schema.properties && schema.properties.emphasis) {
    // The lecture brief's AI part: one emphasis per candidate stretch (two at most), a question, a pitfall.
    const cands = [...stdin.matchAll(/^\[(\d+:\d{2}(?::\d{2})?)\](?: \(슬라이드 (\d+)\))? (.*)$/gm)];
    result = {
      one_line: "캐시와 캐시 일관성을 다루는 강의다",
      emphasis: cands.slice(0, 2).map((c, i) => ({ t: c[1], slide: c[2] ? Number(c[2]) : null, text: `강조점 ${i + 1}: 교수님이 짚은 내용을 바꿔 쓴 문장이다` })),
      qa: cands.length > 0 ? [{ t: cands[0][1], q: "캐시는 왜 빠른가?", a: "프로세서 가까이 있는 작은 메모리라서 빠르다." }] : [],
      pitfalls: ["캐시 일관성과 캐시 적중률을 헷갈리기 쉽다."],
    };
    // A pitfall with an inline query under Dataview's own prefix ("js:") and a Templater command.
    if (ms.includes("briefquery")) result.pitfalls.push("`js: dv.pages().length` 와 <% tp.file.title %> 를 헷갈린다");
    if (ms.includes("briefcopy") && cands.length > 0) {
      result.emphasis.push({ t: cands[0][1], slide: 999, text: "슬라이드 번호가 덱 밖이다" });
      result.emphasis.push({ t: "9:59:59", slide: null, text: "강의 길이를 넘는 시각이다" });
      result.emphasis.push({ t: cands[0][1], slide: null, text: cands[0][3].slice(0, 40) });
    }
  } else if (schema && schema.properties && schema.properties.parts) {
    // Alignment check: move every part to its first candidate that is not the current guess.
    const parts = [];
    for (const block of stdin.split(/\n(?=\[part \d+\])/)) {
      const head = block.match(/^\[part (\d+)\] current guess: slide (\d+)/m);
      if (!head) continue;
      const cands = [...block.matchAll(/^  - 슬라이드 (\d+):/gm)].map((x) => Number(x[1]));
      const other = cands.find((c) => c !== Number(head[2]));
      parts.push({ id: Number(head[1]), slide: other ?? Number(head[2]) });
    }
    result = { parts };
  } else if (schema && schema.properties && schema.properties.results) {
    // Note verification: "틀림" for claims that say 거짓, "전사 불확실" for 잡음, else "맞음".
    const results = [];
    const re = /^### 주장 (\d+)\n(.*)$/gm;
    let m;
    while ((m = re.exec(stdin)) !== null) {
      const id = Number(m[1]);
      const seen = (state.seen[`c${id}`] = (state.seen[`c${id}`] || 0) + 1);
      if (ms.includes(`dropclaim:${id}`) && seen === 1) continue;
      const v = /거짓/.test(m[2]) ? "틀림" : /잡음/.test(m[2]) ? "전사 불확실" : "맞음";
      results.push({ id, v, r: `근거와 비교함 (${v})` });
    }
    result = { results };
  } else if (schema && schema.properties && schema.properties.missing) {
    const first = stdin.match(/^- 슬라이드 (\d+):/m);
    result = { missing: first ? [{ s: Number(first[1]), r: "노트에 없음" }] : [] };
  } else if (schema) {
    result = { ok: true };
  } else {
    result = process.env.FAKE_CLI_TEXT ?? `## 개요\n- 요약 텍스트 (호출 ${state.calls})`;
  }
  writeState(state);
  const inputTokens = Math.ceil(stdin.length / 3);
  return {
    result,
    usage: { input: inputTokens, cached: state.calls > 1 ? Math.floor(inputTokens / 2) : 0, output: 100 },
    call: state.calls,
  };
}

/** hangbig:<n>: true when this prompt carries more than n slides. */
function hangsForBatch(stdin) {
  const m = modes().find((x) => x.startsWith("hangbig:"));
  if (!m) return false;
  const n = (stdin.match(/^### 슬라이드 \d+/gm) || []).length;
  return n > Number(m.split(":")[1]);
}

function hang() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  if (process.env.FAKE_CLI_PIDFILE) fs.writeFileSync(process.env.FAKE_CLI_PIDFILE, `${process.pid} ${child.pid}`);
  setInterval(() => {}, 1000);
}

function log(entry) {
  if (process.env.FAKE_CLI_LOG) fs.appendFileSync(process.env.FAKE_CLI_LOG, JSON.stringify(entry) + "\n");
}

// ---- claude ----

const CLAUDE_BOOL = new Set(["-p", "--verbose", "--no-session-persistence", "--strict-mcp-config", "--safe-mode", "--disable-slash-commands", "--include-partial-messages"]);
const CLAUDE_VALUE = new Set(["--input-format", "--output-format", "--setting-sources", "--system-prompt", "--tools", "--model", "--effort", "--permission-mode", "--allowedTools", "--disallowedTools", "--settings", "--mcp-config"]);

// Notion MCP (FAKE_NOTION_MCP=connected|connector|failed|none, default none).
function runClaudeMcpList() {
  const state = process.env.FAKE_NOTION_MCP || "none";
  log({ cli: "claude", argv: ["mcp", "list"], cwd: process.cwd(), stdin: "" });
  process.stdout.write("Checking MCP server health…\n\n");
  process.stdout.write("claude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1 - ✔ Connected\n");
  if (state === "connected") process.stdout.write("notion: https://mcp.notion.com/mcp (HTTP) - ✔ Connected\n");
  if (state === "connector") process.stdout.write("claude.ai Notion: https://mcp.notion.com/mcp - ✔ Connected\n");
  if (state === "failed") process.stdout.write("notion: https://mcp.notion.com/mcp (HTTP) - ✘ Failed to connect\n");
  if (state === "plugin") process.stdout.write("plugin:notion-tools:notion: https://mcp.notion.com/mcp (HTTP) - ✔ Connected\n");
}

function runClaudeMcpGet(name) {
  log({ cli: "claude", argv: ["mcp", "get", name], cwd: process.cwd(), stdin: "" });
  if (name !== "notion") fail(`No MCP server found with name: ${name}`, 1);
  process.stdout.write("notion:\n  Scope: User config (available in all your projects)\n  Status: ✔ Connected\n  Type: http\n  URL: https://mcp.notion.com/mcp\n\nTo remove this server, run: claude mcp remove notion -s user\n");
}

/** The Notion fetch call: only the Notion fetch tool, hooks and user settings off. */
function checkNotionFlags(flags) {
  if (flags["--safe-mode"]) fail("--safe-mode would switch the MCP servers off");
  if (flags["--tools"] !== "") fail("--tools must be \"\" (no built-in tools)");
  if (flags["--permission-mode"] !== "dontAsk") fail("--permission-mode dontAsk expected");
  const tool = flags["--allowedTools"];
  if (!/^mcp__[A-Za-z0-9_-]+__notion-fetch$/.test(tool)) fail(`only the Notion fetch tool may be allowed, got ${tool}`);
  const pluginTool = /^mcp__plugin_/.test(tool);
  // User settings only for a plugin's server that could not be restated (they enable the plugin).
  if (!(flags["--setting-sources"] === "" || (pluginTool && !flags["--strict-mcp-config"] && flags["--setting-sources"] === "user"))) fail(`--setting-sources ${JSON.stringify(flags["--setting-sources"])} not allowed here`);
  let settings;
  try {
    settings = JSON.parse(flags["--settings"] || "");
  } catch {
    fail("--settings must be JSON");
  }
  if (settings.disableAllHooks !== true) fail("hooks must be disabled");
  const prefix = tool.slice(0, tool.lastIndexOf("__") + 2);
  const denied = (flags["--disallowedTools"] || "").split(",");
  for (const t of ["notion-update-page", "notion-create-pages", "notion-move-pages", "notion-search"]) if (!denied.includes(prefix + t)) fail(`${prefix + t} must be denied`);
  if (denied.includes(tool)) fail("the fetch tool itself is denied");
  if (flags["--strict-mcp-config"]) {
    const cfg = JSON.parse(flags["--mcp-config"] || "{}");
    const names = Object.keys(cfg.mcpServers || {});
    if (names.length !== 1 || !/notion/.test(names[0]) || cfg.mcpServers[names[0]].url !== "https://mcp.notion.com/mcp") fail(`strict config must hold only the notion server: ${flags["--mcp-config"]}`);
  } else if (!denied.includes("mcp__claude_ai_Gmail")) fail("without a strict config every other MCP server must be denied");
}

/** stream-json events of a Notion fetch: the tool call and its result, then DONE. */
function notionEvents(tool, stdin) {
  const pageUrl = (stdin.match(/as its id: (\S+)/) || [])[1] || "";
  const edited = process.env.FAKE_NOTION_EDITED || "2026-09-20T10:00:00.000Z";
  const page = process.env.FAKE_NOTION_PAGE || "# 13강 노트\n\n- 캐시는 SRAM으로 만든다\n- DRAM은 SRAM보다 빠르다 (거짓)";
  const events = [];
  if (process.env.FAKE_NOTION_NO_TOOL !== "1") {
    if (process.env.FAKE_NOTION_WRONG_FIRST === "1") {
      // Another page first (a linked page, say): its result must not be used.
      events.push({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu_0", name: tool, input: { id: "ffffffffffffffffffffffffffffffff" } }] } });
      events.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_0", content: [{ type: "text", text: JSON.stringify({ text: "다른 페이지", page_last_edited_at: "2020-01-01T00:00:00Z" }) }] }] } });
    }
    events.push({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu_1", name: tool, input: { id: process.env.FAKE_NOTION_ID || pageUrl } }], stop_reason: "tool_use" } });
    const json = JSON.stringify({ title: "13강 노트", page_last_edited_at: edited, text: page, truncated: process.env.FAKE_NOTION_TRUNC === "1" });
    const body = process.env.FAKE_NOTION_ERROR
      ? process.env.FAKE_NOTION_ERROR
      : process.env.FAKE_NOTION_PERSISTED
        ? (process.env.FAKE_NOTION_PERSISTED_NOWRITE === "1" || fs.writeFileSync(process.env.FAKE_NOTION_PERSISTED, json),
          `<persisted-output>\nOutput too large (61.8KB). Full output saved to: ${process.env.FAKE_NOTION_PERSISTED}\n\nPreview (first 2KB):\n${json.slice(0, 40)}\n...\n</persisted-output>`)
        : json;
    events.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_1", is_error: !!process.env.FAKE_NOTION_ERROR, content: [{ type: "text", text: body }] }] } });
  }
  // The model's own text is never the page: a summary here must not reach the result.
  events.push({ type: "assistant", message: { content: [{ type: "text", text: "DONE (모델 요약은 쓰이지 않음)" }], stop_reason: "end_turn" } });
  return events;
}

function runClaude() {
  const argv = process.argv.slice(2);
  if (argv[0] === "--version") {
    process.stdout.write("2.1.283 (Claude Code)\n");
    return;
  }
  if (argv[0] === "--help") {
    process.stdout.write(
      "Usage: claude [options]\n  -p, --print\n  --safe-mode\n  --setting-sources <sources>\n  --strict-mcp-config\n  --mcp-config <configs...>\n" +
        "  --disable-slash-commands\n  --no-session-persistence\n  --system-prompt <prompt>\n  --effort <level>\n  --model <model>\n  --tools <tools...>\n" +
        '  --permission-mode <mode> (choices: "acceptEdits", "dontAsk", "plan")\n  --input-format <format> "text", "stream-json"\n  --output-format <format>\n' +
        "  --settings <file-or-json>\n  --allowedTools, --allowed-tools <tools...>\n  --disallowedTools, --disallowed-tools <tools...>\n  --verbose\n" +
        (process.env.FAKE_CLAUDE_NO_PARTIAL === "1" ? "" : "  --include-partial-messages  Include partial message chunks as they arrive\n")
    );
    return;
  }
  if (argv[0] === "mcp" && argv[1] === "list") return runClaudeMcpList();
  if (argv[0] === "mcp" && argv[1] === "get") return runClaudeMcpGet(argv[2]);
  if (argv[0] === "auth" && argv[1] === "status") {
    const loggedIn = process.env.FAKE_CLAUDE_LOGGED_OUT !== "1";
    process.stdout.write(JSON.stringify({ loggedIn, authMethod: loggedIn ? "claude.ai" : "none" }));
    return;
  }
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (CLAUDE_BOOL.has(a)) flags[a] = true;
    else if (CLAUDE_VALUE.has(a)) {
      if (i + 1 >= argv.length) fail(`option '${a}' argument missing`);
      flags[a] = argv[++i];
    } else fail(`unknown option '${a}'`);
  }
  const notion = flags["--allowedTools"] !== undefined;
  const required = notion ? ["-p", "--verbose", "--no-session-persistence", "--disable-slash-commands"] : ["-p", "--verbose", "--no-session-persistence", "--strict-mcp-config", "--safe-mode", "--disable-slash-commands"];
  if (notion) checkNotionFlags(flags);
  else if (flags["--permission-mode"] !== undefined) fail("--permission-mode is only for the Notion call");
  for (const req of required) {
    if (!flags[req]) fail(`missing ${req}`);
  }
  if (flags["--input-format"] !== "stream-json") fail("--input-format must be stream-json");
  if (flags["--output-format"] !== "stream-json") fail("--input-format=stream-json requires output-format=stream-json");
  if (!notion && flags["--setting-sources"] !== "") fail("--setting-sources must be empty");
  if (flags["--tools"] !== "") fail(`--tools must be "" (no tools), got ${flags["--tools"]}`);
  if (!flags["--system-prompt"]) fail("--system-prompt missing");
  if (flags["--effort"] !== undefined && !["low", "medium", "high", "xhigh", "max"].includes(flags["--effort"])) {
    fail(`invalid effort ${flags["--effort"]}`);
  }
  if (flags["--model"] !== undefined && flags["--model"].startsWith("-")) fail("model looks like a flag");
  const cwd = fs.realpathSync(process.cwd());
  checkJobDir(cwd);
  const raw = readStdin().trim();
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    fail("stdin must be one stream-json user message");
  }
  if (msg.type !== "user" || msg.message?.role !== "user" || !Array.isArray(msg.message.content)) fail("bad user message");
  const texts = msg.message.content.filter((c) => c.type === "text").map((c) => c.text);
  const images = msg.message.content.filter((c) => c.type === "image");
  for (const img of images) {
    if (img.source?.type !== "base64" || !/^image\/(png|jpeg)$/.test(img.source.media_type) || !img.source.data) fail("bad image block");
  }
  const stdin = texts[0] ?? "";
  // The JSON format is asked in the prompt: the schema is the last line.
  let schema = null;
  const marker = stdin.lastIndexOf("[출력 형식]");
  if (marker >= 0) schema = JSON.parse(stdin.slice(marker).split("\n").pop());
  log({ cli: "claude", argv, cwd, stdin, images: images.map((i) => i.source.media_type) });

  const ms = modes();
  if (ms.includes("hang") || hangsForBatch(stdin)) return hang();
  const emit = (ev) => process.stdout.write(JSON.stringify(ev) + "\n");
  // Like the real CLI, an alias runs as the full id it stands for and the result says which.
  const ALIASES = { fable: "claude-fable-5-1", opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5" };
  const modelName = ALIASES[flags["--model"]] ?? flags["--model"] ?? "claude-default";
  emit({ type: "system", subtype: "init", model: modelName });
  if (ms.includes("limit")) {
    emit({ type: "result", subtype: "success", is_error: true, result: "Claude usage limit reached. Your limit resets at 5pm." });
    process.exit(1);
  }
  if (ms.includes("loggedout")) {
    emit({ type: "result", subtype: "success", is_error: true, result: "Not logged in. Please run /login" });
    process.exit(1);
  }
  if (ms.includes("crash") || (ms.includes("brieffail") && schema && schema.properties && schema.properties.emphasis)) {
    process.stderr.write("internal error\n");
    process.exit(3);
  }
  const slow = ms.find((x) => x.startsWith("slowstream:"));
  if (slow) {
    const until = Date.now() + Number(slow.split(":")[1]);
    const nap = new Int32Array(new SharedArrayBuffer(4));
    while (Date.now() < until) {
      if (flags["--include-partial-messages"]) emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "생각 중" } } });
      Atomics.wait(nap, 0, 0, 100);
    }
  }
  // Every provider call streams when the CLI can (its output shows it is alive); the Notion fetch does not.
  if (flags["--include-partial-messages"] && notion) fail("--include-partial-messages is not for the Notion fetch");
  const a = answer(stdin, schema);
  if (notion) for (const ev of notionEvents(flags["--allowedTools"], stdin)) emit(ev);
  const text = notion
    ? "DONE"
    : ms.includes("badjson")
    ? "이건 JSON이 아님"
    : ms.includes("textlimit")
      ? "Sorry, I reached my usage limit on this topic."
    : typeof a.result === "string"
      ? a.result
      : "```json\n" + JSON.stringify(a.result) + "\n```";
  if (flags["--include-partial-messages"]) {
    const stream = (event) => emit({ type: "stream_event", event, session_id: "fake", parent_tool_use_id: null, uuid: "u", api_message_id: "m" });
    stream({ type: "message_start", message: { model: modelName } });
    stream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
    stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "생각 중" } });
    stream({ type: "content_block_stop", index: 0 });
    stream({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
    if (ms.includes("streamretry")) {
      for (const piece of ["첫 시도 ", "조각"]) stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: piece } });
      stream({ type: "message_start", message: { model: modelName } });
      stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    }
    const chars = Array.from(text);
    const pieces = [];
    for (let i = 0; i < chars.length; i += 4) pieces.push(chars.slice(i, i + 4).join(""));
    for (let i = 0; i < pieces.length; i++) {
      if (ms.includes("streamhang") && i === 2) return hang();
      stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: pieces[i] } });
    }
    stream({ type: "content_block_stop", index: 1 });
    stream({ type: "message_delta", delta: { stop_reason: "end_turn" } });
    stream({ type: "message_stop" });
  }
  emit({ type: "assistant", message: { content: [{ type: "text", text }] } });
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 1,
    result: text,
    total_cost_usd: 0.001,
    usage: { input_tokens: a.usage.input - a.usage.cached, cache_creation_input_tokens: 0, cache_read_input_tokens: a.usage.cached, output_tokens: a.usage.output },
    modelUsage: {
      [modelName]: { inputTokens: a.usage.input - a.usage.cached, outputTokens: a.usage.output, cacheReadInputTokens: a.usage.cached, cacheCreationInputTokens: 0 },
    },
  });
}

// ---- codex ----

function runCodex() {
  const argv = process.argv.slice(2);
  if (argv[0] === "--version") {
    process.stdout.write("codex-cli 0.155.1\n");
    return;
  }
  if (argv[0] === "login" && argv[1] === "status") {
    process.stderr.write("Logged in using ChatGPT\n");
    return;
  }
  if (argv[0] === "exec" && argv[1] === "--help") {
    process.stdout.write("Usage: codex exec [OPTIONS]\n  -c, --config\n  -i, --image\n  -m, --model\n  -s, --sandbox\n  -C, --cd\n  --skip-git-repo-check\n  --ephemeral\n  --ignore-user-config\n  --output-schema\n  --json\n  -o, --output-last-message\n");
    return;
  }
  if (argv[0] !== "exec") fail("expected exec subcommand");
  const flags = {};
  let images = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (["--json", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config"].includes(a)) flags[a] = true;
    else if (a === "-c") {
      if (i + 1 >= argv.length) fail("a value is required for '-c'");
      const kv = argv[++i];
      if (!/^[a-z_.]+=/.test(kv)) fail(`bad -c ${kv}`);
      if (kv.startsWith("model_reasoning_effort=")) flags["-c"] = kv;
      else (flags.trim = flags.trim || []).push(kv);
    } else if (["--sandbox", "-C", "-o", "-m", "--output-schema"].includes(a)) {
      if (i + 1 >= argv.length) fail(`a value is required for '${a}'`);
      flags[a] = argv[++i];
    } else if (a === "-i") {
      images = argv.slice(i + 1);
      if (images.length === 0) fail("-i needs files");
      break;
    } else fail(`unexpected argument '${a}'`);
  }
  for (const req of ["--json", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config"]) if (!flags[req]) fail(`missing ${req}`);
  if (flags["--sandbox"] !== "read-only") fail("--sandbox read-only expected");
  const cwd = fs.realpathSync(process.cwd());
  if (flags["-C"] !== cwd) fail(`-C must equal cwd ${cwd}`);
  checkJobDir(cwd);
  if (!flags["-o"]) fail("-o missing");
  if (flags["-c"] !== undefined && !/^model_reasoning_effort="(low|medium|high|xhigh|max)"$/.test(flags["-c"])) fail(`bad -c ${flags["-c"]}`);
  let schema = null;
  if (flags["--output-schema"] !== undefined) schema = JSON.parse(fs.readFileSync(flags["--output-schema"], "utf8"));
  for (const f of images) if (!fs.existsSync(f)) fail(`image missing: ${f}`);
  if (!(flags.trim || []).includes("project_doc_max_bytes=0")) fail("trim config missing");
  const stdin = readStdin();
  if (!stdin.startsWith("Use only the content in this message.")) fail("content-only instruction missing");
  log({ cli: "codex", argv, cwd, stdin, images });

  const ms = modes();
  if (ms.includes("hang")) return hang();
  const emit = (ev) => process.stdout.write(JSON.stringify(ev) + "\n");
  emit({ type: "thread.started", thread_id: "fake" });
  emit({ type: "turn.started" });
  if (ms.includes("limit")) {
    emit({ type: "turn.failed", error: { message: "You've hit your usage limit. Try again later." } });
    process.exit(1);
  }
  if (ms.includes("crash") || (ms.includes("brieffail") && schema && schema.properties && schema.properties.emphasis)) {
    process.stderr.write("internal error\n");
    process.exit(3);
  }
  const a = answer(stdin, schema);
  const text = ms.includes("badjson") ? "이건 JSON이 아님" : typeof a.result === "string" ? a.result : JSON.stringify(a.result);
  emit({ type: "item.completed", item: { id: "item_0", type: "reasoning", text: "thinking" } });
  emit({ type: "item.completed", item: { id: "item_1", type: "agent_message", text } });
  emit({ type: "turn.completed", usage: { input_tokens: a.usage.input, cached_input_tokens: a.usage.cached, output_tokens: a.usage.output, reasoning_output_tokens: 10 } });
  fs.writeFileSync(flags["-o"], text);
}

module.exports = { runClaude, runCodex };
