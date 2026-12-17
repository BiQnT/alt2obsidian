/**
 * Test: the plugin's 2.0 CLI import wiring (src/main.ts) end to end, with an
 * in-memory vault, a stubbed PDF renderer and the fake claude (no tokens):
 * 1.x settings migration and CLI default, prepare + estimate, run, note and
 * concept files, usage frontmatter and totals, re-import reusing every
 * unchanged slide, and cancel leaving the vault untouched.
 * Run: node test/test-plugin-cli.mjs
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importTs, repo } from "./helpers/bundle-ts.mjs";
import { FAKE_CLAUDE, FAKE_CODEX, fakeSession } from "./helpers/fake-cli.mjs";

// pdfjs (bundled via PdfProcessor) warns about missing canvas polyfills on load.
const quiet = { log: console.log, warn: console.warn };
console.log = console.warn = () => {};
const { default: Plugin, MarkdownView, TFile, TFolder, insertFrontmatterLine, notices, SyncedViewerView, VIEW_TYPE_SYNCED_VIEWER } = await importTs("test/helpers/plugin-entry.ts");
Object.assign(console, quiet);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Runs fn with console.warn silenced (an expected failure logs one). */
async function quietWarn(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.warn = warn;
  }
}
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** Frontmatter of a stored note: `key: "value"` lines and the tags list. */
function frontmatterOf(content) {
  const block = (content ?? "").match(/^---\n([\s\S]*?)\n---/);
  if (!block) return null;
  const fm = {};
  for (const line of block[1].split("\n")) {
    const kv = line.match(/^(\w+): (.*)$/);
    if (!kv) continue;
    const v = kv[2].trim();
    fm[kv[1]] = kv[1] === "tags" ? v.replace(/^\[|\]$/g, "").split(",").map((t) => t.trim()) : v.replace(/^"(.*)"$/, "$1");
  }
  return fm;
}

function makeApp() {
  const files = new Map();
  const config = new Map();
  // Modification times of config files by path (adapter.stat).
  const mtimes = new Map();
  // Binary contents by path (PDFs); a path without one reads as 8 zero bytes.
  const binaries = new Map();
  // Paths moved to the trash.
  const trashed = [];
  const tfile = (path) => Object.assign(new TFile(), { path, basename: path.split("/").pop().replace(/\.md$/, "") });
  // A folder holds the files under it (VaultManager lists concept notes this way).
  const tfolder = (path) =>
    Object.assign(new TFolder(), {
      path,
      get children() {
        return [...new Set([...files.keys()].filter((k) => k.startsWith(path + "/")).map((k) => k.slice(path.length + 1).split("/")[0]))].map((name) => ({ name, path: `${path}/${name}` }));
      },
    });
  const app = {
    vault: {
      configDir: ".obsidian",
      on: () => ({}),
      getAbstractFileByPath: (p) => (files.has(p) ? tfile(p) : [...files.keys()].some((k) => k.startsWith(p + "/")) ? tfolder(p) : null),
      createFolder: async () => {},
      create: async (p, c) => void files.set(p, c),
      read: async (f) => files.get(f.path),
      modify: async (f, c) => void files.set(f.path, c),
      // Obsidian's atomic read-modify-write.
      process: async (f, fn) => {
        const next = fn(files.get(f.path));
        files.set(f.path, next);
        return next;
      },
      cachedRead: async (f) => files.get(f.path),
      readBinary: async (f) => binaries.get(f.path) ?? new ArrayBuffer(8),
      getMarkdownFiles: () => [...files.keys()].filter((p) => p.endsWith(".md")).map(tfile),
      createBinary: async (p, d) => void (files.set(p, "<binary>"), binaries.set(p, d)),
      modifyBinary: async (f, d) => void (files.set(f.path, "<binary>"), binaries.set(f.path, d)),
      // The vault's own trash ignores the user's "Deleted files" setting.
      trash: async () => {
        throw new Error("use fileManager.trashFile(file): the user's deletion setting");
      },
      adapter: {
        getResourcePath: (p) => p,
        exists: async (p) => config.has(p) || [...config.keys()].some((k) => k.startsWith(p + "/")),
        mkdir: async () => {},
        write: async (p, c) => void config.set(p, c),
        read: async (p) => config.get(p),
        // Modification times only for the paths a test gives one.
        stat: async (p) => (mtimes.has(p) ? { type: "file", ctime: 0, mtime: mtimes.get(p), size: 0 } : null),
      },
    },
    metadataCache: {
      on: () => ({}),
      getFileCache: (f) => {
        const fm = frontmatterOf(files.get(f.path));
        return fm ? { frontmatter: fm } : null;
      },
    },
    fileManager: {
      // Obsidian's trash (the user's "Deleted files" setting): gone from the vault.
      trashFile: async (f) => void (trashed.push(f.path), files.delete(f.path), binaries.delete(f.path)),
      renameFile: async (f, to) => {
        files.set(to, files.get(f.path));
        if (binaries.has(f.path)) binaries.set(to, binaries.get(f.path));
        files.delete(f.path);
        binaries.delete(f.path);
      },
      // Obsidian's processFrontMatter, enough for adding one key.
      processFrontMatter: async (f, fn) => {
        const content = files.get(f.path);
        const fm = frontmatterOf(content);
        const before = { ...fm };
        fn(fm);
        const added = Object.keys(fm).filter((k) => !(k in before)).map((k) => `${k}: ${JSON.stringify(fm[k])}`);
        files.set(f.path, content.replace(/\n---\n/, `\n${added.join("\n")}\n---\n`));
      },
    },
    workspace: { onLayoutReady: () => {} },
  };
  return { app, files, config, mtimes, binaries, trashed };
}

/** `setup(config, mtimes)` runs before onload (files in the vault's config folder); `dir` is the plugin's folder. */
async function makePlugin(saved, setup, dir = ".obsidian/plugins/alt2obsidian") {
  const { app, files, config, mtimes, binaries, trashed } = makeApp();
  setup?.(config, mtimes);
  const plugin = new Plugin();
  let stored = saved;
  let saves = 0;
  const commands = [];
  Object.assign(plugin, {
    app,
    manifest: { dir },
    loadData: async () => stored,
    saveData: async (d) => void (saves++, (stored = JSON.parse(JSON.stringify(d)))),
    registerView: () => {},
    registerEvent: () => {},
    addRibbonIcon: () => {},
    addCommand: (c) => void commands.push(c),
    addSettingTab: () => {},
    registerEditorExtension: () => {},
  });
  await plugin.onload();
  return { plugin, files, config, binaries, trashed, commands, stored: () => stored, saves: () => saves };
}

// Deck: cover, 6 content slides (one visual), closing slide.
const TEXTS = ["Lecture 7 Caches", ...[2, 3, 4, 5, 6, 7].map((i) => (i === 4 ? "" : `Slide ${i}: cache topic ${i} ${"details ".repeat(i)} ${i * 7919}`)), "Thank you"];
function grayFor(i) {
  const img = { width: 160, height: 120, data: new Uint8Array(160 * 120).fill(255) };
  if (i === 3) for (let y = 30; y < 110; y++) for (let x = 10; x < 150; x++) img.data[y * 160 + x] = 60;
  return img;
}
const pdfStub = {
  // A 3-byte "PDF" has no readable page (an unreadable Alt file).
  analyzeForPrep: async (data) => (data?.byteLength === 3 ? { layouts: [], grays: [] } : { layouts: TEXTS.map((text) => ({ text, boxes: [] })), grays: TEXTS.map((_, i) => grayFor(i)) }),
  renderPageJpeg: async (_d, page) => ({ pageNum: page, mimeType: "image/png", base64: PNG_1PX }),
  openJpegRenderer: () => ({ render: async (page) => ({ pageNum: page, mimeType: "image/png", base64: PNG_1PX }), close: async () => undefined }),
  extractLectureMaterialContext: async () => null,
  getPageTexts: async () => TEXTS,
  getPageLayouts: async () => TEXTS.map((text) => ({ text, boxes: [] })),
  renderPagesToImages: async (_d, pages) => pages.map((pageNum) => ({ pageNum, base64Png: PNG_1PX })),
  getPageCount: async () => TEXTS.length,
};
const preview = () => ({
  altData: {
    title: "Lec7 Caches",
    summary: "Alt 요약입니다.",
    pdfUrl: null,
    transcript: "음 오늘은 캐시를 배웁니다. 그러니까 캐시 일관성이 중요합니다. ".repeat(50),
    metadata: { noteId: "note-7", createdAt: null, visibility: null },
    parseQuality: "full",
  },
  pdfData: new ArrayBuffer(8),
  pdfUrl: null,
  suggestedSubject: "CSED311",
});

// Linking adds one frontmatter line as text; everything else stays byte for byte.
assert.equal(insertFrontmatterLine('---\ntitle: "x"\ntags: [a,  b]   # kept\n---\nbody\n', 'alt_local_id: "id"'), '---\ntitle: "x"\ntags: [a,  b]   # kept\nalt_local_id: "id"\n---\nbody\n');
assert.equal(insertFrontmatterLine("body only\n", 'k: "v"'), '---\nk: "v"\n---\nbody only\n');
assert.equal(insertFrontmatterLine("---\n---\nbody", 'k: "v"'), '---\nk: "v"\n---\nbody');
assert.equal(insertFrontmatterLine('---\r\na: 1\r\n---\r\nb', 'k: "v"'), '---\r\na: 1\r\nk: "v"\r\n---\r\nb', "the file's CRLF is reused");
assert.equal(insertFrontmatterLine('\uFEFF---\na: 1\n---\nb', 'k: "v"'), '\uFEFF---\na: 1\nk: "v"\n---\nb', "BOM kept in front");
assert.equal(insertFrontmatterLine('---\na: 1\nalt_local_id:\nb: 2\n---\nx', 'alt_local_id: "id"'), '---\na: 1\nalt_local_id: "id"\nb: 2\n---\nx', "an empty key is filled, not duplicated");
assert.equal(insertFrontmatterLine('---\nalt_local_id: ""\n---\nx', 'alt_local_id: "id"'), '---\nalt_local_id: "id"\n---\nx');
assert.equal(insertFrontmatterLine('---\r\nalt_local_id:\r\nb: 2\r\n---\r\nx', 'alt_local_id: "id"'), '---\r\nalt_local_id: "id"\r\nb: 2\r\n---\r\nx', "CRLF empty key filled");
assert.equal(insertFrontmatterLine('---\nalt_local_id: null\n---\nx', 'alt_local_id: "id"'), '---\nalt_local_id: "id"\n---\nx', "null is empty");
assert.equal(insertFrontmatterLine('---\nalt_local_id: ~\n---\nx', 'alt_local_id: "id"'), '---\nalt_local_id: "id"\n---\nx', "~ is empty");
console.log("PASS: frontmatter line insert keeps the YAML text as it is");

// 2.0.1 is back on the directory id alt2obsidian (spec D13): 2.0.0's data (id alt-to-obs) is imported once, read only.
{
  const OTHER_DATA = ".obsidian/plugins/alt-to-obs/data.json";
  const OWN_DATA = ".obsidian/plugins/alt2obsidian/data.json";
  const altToObs = {
    // 1.x and beta.3 API keys in the old data are left behind.
    settings: { baseFolderPath: "Lectures", settingsVersion: 3, apiKey: "old-key", geminiApiKey: "g-key", claudeApiKey: "c-key", tasks: { commentary: { provider: "codex-cli", model: "", effort: "high" } } },
    recentImports: [{ url: "", title: "L1", subject: "S", path: "Lectures/S/Lectures/L1.md", date: "2026-10-01", parseQuality: "full", altLocalId: "n1" }],
    cliDetection: { codex: { path: "/opt/codex", version: "0.155.1", detectedAt: "2026-10-01T00:00:00.000Z", featuresOk: true } },
    attachedCopies: [{ path: "Lectures/S/Lectures/L1.pdf", size: 3, sha1: "abc" }],
    // 2.0.0's own flags for its import from the alt2obsidian folder.
    pendingRenameNotice: true,
    legacyImportRetry: true,
  };
  const altToObsText = JSON.stringify(altToObs, null, 2);
  const withAltToObs = (config) => config.set(OTHER_DATA, altToObsText);
  // Data of a 1.x or beta install in this plugin's own folder.
  const beta = { settings: { baseFolderPath: "Beta", settingsVersion: 3 }, recentImports: [{ url: "", title: "B1", subject: "S", path: "Beta/S/Lectures/B1.md", date: "2026-09-01", parseQuality: "full", altLocalId: "b1" }] };

  // A 2.0.0 user without data in this folder (it was removed, or never there): 2.0.0's data comes along.
  const imported = await makePlugin(undefined, withAltToObs);
  const d = imported.plugin.data;
  assert.equal(d.settings.baseFolderPath, "Lectures", "settings come along");
  assert.deepEqual(d.settings.tasks.commentary, { provider: "codex-cli", model: "", effort: "high" });
  assert.equal(d.recentImports[0].altLocalId, "n1");
  assert.equal(d.cliDetection.codex.path, "/opt/codex");
  assert.deepEqual(d.attachedCopies, altToObs.attachedCopies, "attach records come along (the copies stay recoverable)");
  assert.equal(imported.stored().settings.baseFolderPath, "Lectures", "saved right away, so the import happens once");
  assert.equal(imported.stored().pendingAltToObsNotice, true);
  assert.equal(imported.stored().altToObsImport, "done");
  for (const k of ["apiKey", "geminiApiKey", "claudeApiKey"]) {
    assert.equal(d.settings[k], undefined, `${k} is not imported`);
    assert.equal(imported.stored().settings[k], undefined, `${k} is not saved`);
  }
  for (const k of ["pendingRenameNotice", "legacyImportRetry"]) assert.equal(imported.stored()[k], undefined, `2.0.0's ${k} is dropped`);
  assert.equal(imported.config.get(OTHER_DATA), altToObsText, "2.0.0's data.json is not changed");
  assert.deepEqual([...imported.config.keys()], [OTHER_DATA], "nothing written to the config folder");
  // Once only: 2.0.0's data changed later (still enabled and used) does not come along again.
  const again = await makePlugin(imported.stored(), (config, mtimes) => {
    config.set(OTHER_DATA, JSON.stringify({ settings: { baseFolderPath: "Later" } }));
    mtimes.set(OTHER_DATA, 9000);
    mtimes.set(OWN_DATA, 1000);
  });
  assert.equal(again.plugin.data.settings.baseFolderPath, "Lectures", "imported once");

  // 2.0.0 still enabled: one notice that says what came along and to remove 2.0.0, then a warning per start.
  imported.config.set(".obsidian/community-plugins.json", JSON.stringify(["alt-to-obs", "alt2obsidian"]));
  imported.config.set(".obsidian/plugins/alt-to-obs/manifest.json", JSON.stringify({ id: "alt-to-obs", name: "Alt2Obs", version: "2.0.0" }));
  let n = notices.length;
  await imported.plugin.showAltToObsNotices();
  assert.equal(notices.length, n + 1);
  assert.ok(notices[n].includes("가져왔습니다") && notices[n].includes("버전이 2.0.0인 Alt2Obs를 끄고 삭제하세요") && notices[n].includes("따르지 마세요"), notices[n]);
  assert.equal(imported.stored().pendingAltToObsNotice, undefined, "told once");
  n = notices.length;
  await imported.plugin.showAltToObsNotices();
  assert.ok(notices.length === n + 1 && notices[n].includes("아직 켜져 있습니다") && notices[n].includes("따르지 마세요"), "2.0.0 enabled: warned on start");
  // While it is enabled, lecture PDFs are not redirected (no race on one tab) and its tabs are not taken over.
  const ws = imported.plugin.app.workspace;
  ws.getMostRecentLeaf = ws.getLeavesOfType = () => {
    throw new Error("no redirect while 2.0.0 is enabled");
  };
  await imported.plugin.onPdfOpened(Object.assign(new TFile(), { path: "Lectures/S/Lectures/L1.pdf" }));
  assert.equal(await imported.plugin.adoptAltToObsLeaves(), 0);
  imported.config.set(".obsidian/community-plugins.json", JSON.stringify(["alt2obsidian"]));
  n = notices.length;
  await imported.plugin.showAltToObsNotices();
  assert.equal(notices.length, n, "disabled: nothing to say");
  // Disabled: tabs Obsidian kept under 2.0.0's view types become this plugin's views with the same state.
  const viewStates = [];
  const oldLeaf = (type, state) => ({ getViewState: () => ({ type, state, pinned: true }), setViewState: async (vs) => void viewStates.push(vs) });
  const oldLeaves = { "alt-to-obs-sidebar": [oldLeaf("alt-to-obs-sidebar", {})], "alt-to-obs-synced-viewer": [oldLeaf("alt-to-obs-synced-viewer", { mdPath: "L/a.md", pdfPath: "L/a.pdf" })] };
  ws.getLeavesOfType = (type) => oldLeaves[type] ?? [];
  assert.equal(await imported.plugin.adoptAltToObsLeaves(), 2);
  assert.deepEqual(viewStates, [
    { type: "alt2obsidian-sidebar", state: {}, pinned: true, active: false },
    { type: "alt2obsidian-synced-viewer", state: { mdPath: "L/a.md", pdfPath: "L/a.pdf" }, pinned: true, active: false },
  ]);
  assert.equal(VIEW_TYPE_SYNCED_VIEWER, "alt2obsidian-synced-viewer", "the view types of 1.x and the betas again");
  // 2.0.1 files copied into 2.0.0's folder: that folder is not 2.0.0 any more.
  imported.config.set(".obsidian/community-plugins.json", JSON.stringify(["alt-to-obs"]));
  imported.config.set(".obsidian/plugins/alt-to-obs/manifest.json", JSON.stringify({ id: "alt2obsidian", name: "Alt2Obs" }));
  await imported.plugin.showAltToObsNotices();
  assert.equal(notices.length, n, "no warning for a folder that holds this plugin");
  // This plugin installed in that folder: its data there is its own, nothing to import or to remove.
  const inOtherFolder = await makePlugin(altToObs, withAltToObs, ".obsidian/plugins/alt-to-obs");
  assert.equal(inOtherFolder.plugin.data.settings.baseFolderPath, "Lectures");
  assert.equal(inOtherFolder.plugin.data.pendingAltToObsNotice, undefined, "never told to remove its own folder");
  assert.equal(inOtherFolder.stored(), altToObs, "nothing saved at load");

  // 1.x or beta data in this folder and no 2.0.0: kept as it is, nothing saved at load.
  const ownOnly = await makePlugin(beta);
  assert.equal(ownOnly.plugin.data.settings.baseFolderPath, "Beta");
  assert.equal(ownOnly.plugin.data.recentImports[0].altLocalId, "b1");
  assert.equal(ownOnly.plugin.data.altToObsImport, "done", "checked, saved with the next save");
  assert.equal(ownOnly.stored(), beta, "nothing saved at load");
  // 1.1.0 updated in place (1.x data, no 2.0.0 anywhere): nothing to say, and the next save keeps the check as done.
  const v110 = { settings: { apiKey: "old-key", provider: "gemini", geminiModel: "gemma-3-27b-it", baseFolderPath: "Alt2Obsidian", language: "ko" }, recentImports: [] };
  const inPlace = await makePlugin(v110);
  assert.equal(inPlace.stored(), v110, "nothing saved at load");
  n = notices.length;
  await inPlace.plugin.showAltToObsNotices();
  assert.equal(notices.length, n, "nothing to say");
  await inPlace.plugin.savePluginData();
  assert.equal(inPlace.stored().altToObsImport, "done", "the next save keeps the check as done");
  assert.equal(inPlace.stored().settings.apiKey, "old-key", "1.x values stay in its own data (rollback)");
  // 1.x or beta data used after 2.0.0 (its data.json is newer): kept, and 2.0.0's older data stays out for good.
  const ownNewer = await makePlugin(beta, (config, mtimes) => {
    withAltToObs(config);
    mtimes.set(OTHER_DATA, 1000);
    mtimes.set(OWN_DATA, 2000);
  });
  assert.equal(ownNewer.plugin.data.settings.baseFolderPath, "Beta", "the newer own data is kept");
  assert.equal(ownNewer.plugin.data.pendingAltToObsNotice, undefined);
  assert.equal(ownNewer.stored().altToObsImport, "done", "saved right away: the decision holds");
  assert.equal(ownNewer.stored().settings.baseFolderPath, "Beta");
  // The user is told once which file was left out, and how to import it anyway.
  assert.equal(ownNewer.stored().pendingAltToObsKeptNotice, true);
  n = notices.length;
  await ownNewer.plugin.showAltToObsNotices();
  assert.equal(notices.length, n + 1);
  assert.ok(notices[n].includes(".obsidian/plugins/alt-to-obs/data.json") && notices[n].includes("가져오지 않았습니다") && notices[n].includes("'Import settings from version 2.0.0 (alt-to-obs)'"), notices[n]);
  assert.equal(ownNewer.stored().pendingAltToObsKeptNotice, undefined, "told once");
  await ownNewer.plugin.showAltToObsNotices();
  assert.equal(notices.length, n + 1, "not again");
  const command = ownNewer.commands.find((c) => c.id === "import-alt-to-obs-settings");
  assert.equal(command?.name, "Import settings from version 2.0.0 (alt-to-obs)", "the command the notice names");
  // The command (after its confirmation) imports now: the same import as a start, told once, done for good.
  n = notices.length;
  await ownNewer.plugin.importAltToObsNow();
  assert.equal(ownNewer.plugin.data.settings.baseFolderPath, "Lectures", "2.0.0's data replaces this data");
  assert.equal(ownNewer.plugin.vaultManager.getBasePath(), "Lectures", "the vault manager follows the imported folder");
  assert.equal(ownNewer.plugin.data.recentImports[0].altLocalId, "n1");
  assert.equal(ownNewer.stored().altToObsImport, "done");
  assert.equal(ownNewer.stored().pendingAltToObsNotice, undefined, "told right away");
  assert.equal(ownNewer.stored().settings.apiKey, undefined, "old API keys are not imported");
  assert.ok(notices.length === n + 1 && notices[n].includes("가져왔습니다"), notices[n]);
  assert.equal(ownNewer.config.get(OTHER_DATA), altToObsText, "2.0.0's data.json is not changed");
  // Nothing there, or unreadable: said so; an unreadable one is retried on the next starts.
  const nothing = await makePlugin(beta);
  n = notices.length;
  await nothing.plugin.importAltToObsNow();
  assert.ok(notices.length === n + 1 && notices[n].includes("가져올 것이 없습니다"), notices[n]);
  assert.equal(nothing.plugin.data.settings.baseFolderPath, "Beta");
  assert.equal(nothing.stored().altToObsImport, "done");
  const quietWarn = console.warn;
  console.warn = () => {};
  const unreadable = await makePlugin(beta, (config, mtimes) => {
    config.set(OTHER_DATA, "{ not json");
    mtimes.set(OTHER_DATA, 1000);
    mtimes.set(OWN_DATA, 2000);
  });
  n = notices.length;
  await unreadable.plugin.importAltToObsNow();
  console.warn = quietWarn;
  assert.ok(notices.length === n + 1 && notices[n].includes("읽지 못해"), notices[n]);
  assert.equal(unreadable.plugin.data.settings.baseFolderPath, "Beta");
  assert.equal(unreadable.stored().altToObsImport, "retry");
  // A 1.x or beta user who went on in 2.0.0 (its data.json is newer, or the times are unknown): 2.0.0's data comes along.
  const otherNewer = await makePlugin(beta, (config, mtimes) => {
    withAltToObs(config);
    mtimes.set(OTHER_DATA, 2000);
    mtimes.set(OWN_DATA, 1000);
  });
  assert.equal(otherNewer.plugin.data.settings.baseFolderPath, "Lectures", "2.0.0 went on from the beta data");
  assert.equal(otherNewer.plugin.data.recentImports[0].altLocalId, "n1");
  assert.equal(otherNewer.stored().pendingAltToObsNotice, true);
  const noTimes = await makePlugin(beta, withAltToObs);
  assert.equal(noTimes.plugin.data.settings.baseFolderPath, "Lectures", "an unknown time counts as newer");
  const sameTime = await makePlugin(beta, (config, mtimes) => {
    withAltToObs(config);
    mtimes.set(OTHER_DATA, 1500);
    mtimes.set(OWN_DATA, 1500);
  });
  assert.equal(sameTime.plugin.data.settings.baseFolderPath, "Lectures", "the same time counts as newer");
  assert.equal(sameTime.stored().pendingAltToObsKeptNotice, undefined);
  // No data at all: a fresh install.
  const fresh = await makePlugin(undefined);
  assert.equal(fresh.plugin.data.settings.baseFolderPath, "Alt2Obsidian", "default folder unchanged");
  assert.equal(fresh.stored(), undefined, "nothing imported, nothing saved at load");

  // A 2.0.0 data.json that cannot be read: not a fresh install. The user is told, and every
  // start tries again until it reads (then its data replaces what was saved meanwhile) or is gone.
  const warn = console.warn;
  const warned = [];
  console.warn = (...args) => warned.push(args.join(" "));
  const broken = await makePlugin(undefined, (config) => config.set(OTHER_DATA, "{ not json"));
  assert.ok(warned.some((w) => w.includes("could not be read")), "an unreadable 2.0.0 data.json is reported in the console");
  assert.equal(broken.plugin.data.pendingAltToObsNotice, undefined);
  assert.deepEqual(broken.plugin.data.recentImports, []);
  assert.equal(broken.stored(), undefined, "nothing saved at load");
  assert.equal(broken.plugin.data.altToObsImport, "retry");
  n = notices.length;
  await broken.plugin.showAltToObsNotices();
  assert.ok(notices.length === n + 1 && notices[n].includes("읽지 못해") && notices[n].includes("다시 시도"), notices[n]);
  broken.plugin.data.settings.language = "en";
  await broken.plugin.savePluginData();
  assert.equal(broken.stored().altToObsImport, "retry", "a later save keeps asking for another try");
  const stillBroken = await makePlugin(broken.stored(), (config, mtimes) => {
    config.set(OTHER_DATA, "{ not json");
    // Saved after the broken file: the retry still stands.
    mtimes.set(OTHER_DATA, 1000);
    mtimes.set(OWN_DATA, 2000);
  });
  assert.equal(stillBroken.plugin.data.settings.language, "en", "until then the saved data is used");
  assert.equal(stillBroken.plugin.data.altToObsImport, "retry");
  const readable = await makePlugin(broken.stored(), (config, mtimes) => {
    withAltToObs(config);
    mtimes.set(OTHER_DATA, 1000);
    mtimes.set(OWN_DATA, 2000);
  });
  assert.equal(readable.plugin.data.settings.baseFolderPath, "Lectures", "readable now: imported");
  assert.equal(readable.plugin.data.recentImports[0].altLocalId, "n1");
  assert.equal(readable.stored().altToObsImport, "done");
  assert.equal(readable.stored().pendingAltToObsNotice, true);
  assert.equal(readable.stored().settings.apiKey, undefined);
  const gone = await makePlugin(broken.stored());
  assert.equal(gone.plugin.data.settings.language, "en");
  assert.equal(gone.stored().altToObsImport, "done", "2.0.0 data gone: nothing left to retry");
  // Unreadable but older than this folder's 1.x or beta data: that data is kept, no retry.
  const staleBroken = await makePlugin(beta, (config, mtimes) => {
    config.set(OTHER_DATA, "{ not json");
    mtimes.set(OTHER_DATA, 1000);
    mtimes.set(OWN_DATA, 2000);
  });
  console.warn = warn;
  assert.equal(staleBroken.plugin.data.settings.baseFolderPath, "Beta");
  assert.equal(staleBroken.stored().altToObsImport, "done");
  n = notices.length;
  await staleBroken.plugin.showAltToObsNotices();
  assert.equal(notices.length, n, "nothing to say about older data that stays out");
  console.log("PASS: 2.0.1 on the id alt2obsidian: 2.0.0's alt-to-obs data.json is imported once (read only, without old API keys) when it is newer than this folder's 1.x or beta data, which is kept otherwise (told once, with a command that imports it anyway); 1.1.0 in place saves the check with its next save; the user is told once; an unreadable one is retried on every start; while 2.0.0 is enabled it is warned about and no lecture PDF is redirected; its view tabs are converted once it is off");
}

// 2.0.2 raised the per-slide transcript cap default from 600 to 1200: a saved 600 (the old default) moves once.
{
  const OTHER_DATA = ".obsidian/plugins/alt-to-obs/data.json";
  // Settings as 2.0.0 and 2.0.1 save them: every generation option written out.
  const dataWith = (cap) => ({
    settings: { baseFolderPath: "Lectures", settingsVersion: 3, generation: { batchSize: 8, imageRule: "auto", transcriptCapChars: cap, tokenCapPerLecture: 0, saveKeyDiagrams: true, onlyChangedSlides: true } },
    recentImports: [],
  });
  const v201 = (cap) => ({ ...dataWith(cap), altToObsImport: "done" });
  const cap = (p) => p.plugin.data.settings.generation.transcriptCapChars;

  // 2.0.1 data at the old default: 1200, saved once at load, marked as done.
  const moved = await makePlugin(v201(600));
  assert.equal(cap(moved), 1200, "the old default moves to the new one");
  assert.equal(moved.saves(), 1, "saved once at load");
  assert.equal(moved.stored().settings.generation.transcriptCapChars, 1200);
  assert.equal(moved.stored().transcriptCapChecked, true);
  assert.equal(moved.stored().settings.baseFolderPath, "Lectures", "nothing else changes");
  assert.equal(moved.stored().settings.generation.batchSize, 8);
  // Once only: a 600 the user sets afterwards stays on every later start.
  moved.plugin.data.settings.generation.transcriptCapChars = 600;
  await moved.plugin.savePluginData();
  const chosen = moved.stored();
  const later = await makePlugin(chosen);
  assert.equal(cap(later), 600, "a 600 set after the move is the user's");
  assert.equal(later.saves(), 0, "nothing saved at load");
  assert.equal(later.stored(), chosen);
  // Any other saved value stays; the check is saved with the next save.
  const own = v201(800);
  const kept = await makePlugin(own);
  assert.equal(cap(kept), 800, "any other value stays");
  assert.equal(kept.saves(), 0, "nothing saved at load");
  assert.equal(kept.stored(), own);
  kept.plugin.data.settings.generation.transcriptCapChars = 600;
  await kept.plugin.savePluginData();
  assert.equal(kept.stored().transcriptCapChecked, true, "the next save keeps the check as done");
  assert.equal(cap(await makePlugin(kept.stored())), 600, "so a 600 chosen then stays too");
  // A fresh install: the new default, nothing saved at load.
  const fresh = await makePlugin(undefined);
  assert.equal(cap(fresh), 1200);
  assert.equal(fresh.stored(), undefined);
  // 1.x data (no generation options): the default.
  assert.equal(cap(await makePlugin({ settings: { provider: "gemini", baseFolderPath: "Alt2Obsidian" }, recentImports: [] })), 1200);

  // 2.0.0's data (its default was 600) imported on the first start: moved in the import's one save.
  const imported = await makePlugin(undefined, (config) => config.set(OTHER_DATA, JSON.stringify(dataWith(600))));
  assert.equal(cap(imported), 1200, "2.0.0's old default moves too");
  assert.equal(imported.saves(), 1, "one save at load: the import and the move together");
  assert.equal(imported.stored().settings.generation.transcriptCapChars, 1200);
  assert.equal(imported.stored().transcriptCapChecked, true);
  assert.equal(imported.stored().altToObsImport, "done");
  const imported800 = await makePlugin(undefined, (config) => config.set(OTHER_DATA, JSON.stringify(dataWith(800))));
  assert.equal(cap(imported800), 800, "2.0.0's own value stays");
  // 2.0.0's data.json unreadable (retried on every start) and this data at 600: the move is saved at load, the retry stands.
  const quietWarn = console.warn;
  console.warn = () => {};
  const unreadableOther = (config) => config.set(OTHER_DATA, "{ not json");
  const unreadable = await makePlugin(dataWith(600), unreadableOther);
  assert.equal(cap(unreadable), 1200);
  assert.equal(unreadable.saves(), 1, "saved at load, so the move happens once");
  assert.equal(unreadable.stored().settings.generation.transcriptCapChars, 1200);
  assert.equal(unreadable.stored().transcriptCapChecked, true);
  assert.equal(unreadable.stored().altToObsImport, "retry", "2.0.0's data is still tried on the next start");
  unreadable.plugin.data.settings.generation.transcriptCapChars = 600;
  await unreadable.plugin.savePluginData();
  const stillUnreadable = await makePlugin(unreadable.stored(), unreadableOther);
  assert.equal(cap(stillUnreadable), 600, "a 600 set after the move stays on the next start");
  assert.equal(stillUnreadable.saves(), 0, "nothing saved at load");
  assert.equal(stillUnreadable.plugin.data.altToObsImport, "retry");
  const unreadable800 = await makePlugin(dataWith(800), unreadableOther);
  assert.equal(cap(unreadable800), 800);
  assert.equal(unreadable800.saves(), 0, "nothing moved, nothing saved at load");
  console.warn = quietWarn;
  // The import command on data already checked (a 600 chosen since): 2.0.0's data replaces it and gets its own check.
  const command = await makePlugin(chosen, (config) => config.set(OTHER_DATA, JSON.stringify(dataWith(600))));
  assert.equal(cap(command), 600, "2.0.0 not read: this data was checked for it");
  const quietNotice = notices.length;
  await command.plugin.importAltToObsNow();
  assert.ok(notices.length === quietNotice + 1 && notices[quietNotice].includes("가져왔습니다"), notices[quietNotice]);
  assert.equal(cap(command), 1200, "2.0.0's 600 is its old default");
  assert.equal(command.stored().settings.generation.transcriptCapChars, 1200);
  assert.equal(command.stored().transcriptCapChecked, true);
  console.log("PASS: 2.0.2 transcript cap: a saved 600 (the old default, also in 2.0.0's imported data) becomes 1200 once and is saved right away; other values, a 600 set later and 1.x data stay; a fresh install gets 1200");
}

const s = fakeSession("ok");
const cacheRoot = mkdtempSync(join(tmpdir(), "alt-to-obs-cache-test-"));
try {
  // Fresh install: the Claude CLI table stays when Claude is logged in; no notice.
  {
    const fresh = await makePlugin(undefined);
    fresh.plugin.data.settings.claudePath = FAKE_CLAUDE;
    fresh.plugin.data.settings.codexPath = FAKE_CODEX;
    await fresh.plugin.applyCliDefaultOnce();
    assert.deepEqual(fresh.plugin.data.settings.tasks.commentary, { provider: "claude-cli", model: "sonnet", effort: "medium" });
    assert.equal(fresh.plugin.data.pendingCliDefault, undefined);
    // Claude logged out, Codex installed: the tasks move to Codex.
    process.env.FAKE_CLAUDE_LOGGED_OUT = "1";
    const loggedOut = await makePlugin(undefined);
    loggedOut.plugin.data.settings.claudePath = FAKE_CLAUDE;
    loggedOut.plugin.data.settings.codexPath = FAKE_CODEX;
    const before = notices.length;
    await loggedOut.plugin.applyCliDefaultOnce();
    assert.deepEqual(loggedOut.plugin.data.settings.tasks.commentary, { provider: "codex-cli", model: "", effort: "medium" });
    assert.deepEqual(loggedOut.plugin.data.settings.tasks.concepts, { provider: "codex-cli", model: "", effort: "low" });
    assert.ok(notices.slice(before).some((n) => n.includes("Codex CLI로 설정했습니다")), "the user is told about Codex");
    // Beta data: an Ollama task moves, the task the user set to the Claude CLI stays, and the user hears about the cloud.
    const ollama = await makePlugin({
      settings: {
        settingsVersion: 2,
        tasks: {
          commentary: { provider: "claude-cli", model: "opus", effort: "high" },
          concepts: { provider: "ollama", model: "gemma3:4b", effort: "" },
          alignment: { provider: "none", model: "", effort: "" },
          verification: { provider: "claude-cli", model: "", effort: "" },
        },
      },
    });
    ollama.plugin.data.settings.claudePath = FAKE_CLAUDE;
    ollama.plugin.data.settings.codexPath = FAKE_CODEX;
    const n0 = notices.length;
    await ollama.plugin.applyCliDefaultOnce();
    assert.deepEqual(ollama.plugin.data.settings.tasks.commentary, { provider: "claude-cli", model: "opus", effort: "high" }, "explicit Claude task untouched");
    assert.deepEqual(ollama.plugin.data.settings.tasks.concepts, { provider: "codex-cli", model: "", effort: "low" }, "the Ollama task moved to Codex");
    assert.deepEqual(ollama.plugin.data.settings.tasks.verification, { provider: "claude-cli", model: "sonnet", effort: "medium" }, "empty values filled, provider kept");
    const told = notices.slice(n0);
    assert.ok(told.some((n) => n.includes("Ollama 지원이 끝났습니다") && n.includes("Codex CLI로 옮겼습니다") && n.includes("클라우드")), "Ollama users hear their text goes to a cloud CLI");
    assert.ok(told.some((n) => n.includes("작업 기본값으로 바꿨습니다") && n.includes("노트 검증: 모델 sonnet, effort medium")), "the filled defaults are listed once");
    assert.equal(ollama.stored().pendingFilledNotice, undefined);
    await ollama.plugin.applyCliDefaultOnce();
    assert.equal(notices.length, n0 + 2, "each told once");
    // Data written by beta.4: the flag is `true`, no pendingMovedTasks. Claude logged out, Codex found:
    // nothing moves, so the Notice must not claim a move to Codex.
    const beta4 = await makePlugin({
      settings: {
        settingsVersion: 3,
        tasks: {
          commentary: { provider: "claude-cli", model: "sonnet", effort: "medium" },
          concepts: { provider: "claude-cli", model: "haiku", effort: "low" },
          alignment: { provider: "none", model: "", effort: "" },
          verification: { provider: "claude-cli", model: "sonnet", effort: "medium" },
        },
      },
      pendingCliDefault: true,
      removedProviderNotice: true,
    });
    beta4.plugin.data.settings.claudePath = FAKE_CLAUDE;
    beta4.plugin.data.settings.codexPath = FAKE_CODEX;
    const n1 = notices.length;
    await beta4.plugin.applyCliDefaultOnce();
    assert.equal(beta4.plugin.data.settings.tasks.commentary.provider, "claude-cli", "nothing moved");
    const said = notices.slice(n1).join("\n");
    assert.ok(!said.includes("Codex CLI로 옮겼습니다") && said.includes("Claude CLI로 옮겼습니다") && said.includes("Codex CLI로 바꾸세요"), said);
    // Data before version 4 saved with a CLI default still pending: chat and brief go to Codex with the commentary task.
    const pendingV3 = await makePlugin({
      settings: {
        settingsVersion: 3,
        tasks: {
          commentary: { provider: "claude-cli", model: "sonnet", effort: "medium" },
          concepts: { provider: "claude-cli", model: "haiku", effort: "low" },
          alignment: { provider: "none", model: "", effort: "" },
          verification: { provider: "claude-cli", model: "sonnet", effort: "medium" },
        },
      },
      pendingCliDefault: true,
      pendingMovedTasks: ["commentary", "concepts"],
    });
    assert.deepEqual(pendingV3.plugin.data.pendingMovedTasks, ["commentary", "concepts", "chat", "brief"]);
    pendingV3.plugin.data.settings.claudePath = FAKE_CLAUDE;
    pendingV3.plugin.data.settings.codexPath = FAKE_CODEX;
    await pendingV3.plugin.applyCliDefaultOnce();
    assert.deepEqual([pendingV3.plugin.data.settings.tasks.chat, pendingV3.plugin.data.settings.tasks.brief], [{ provider: "codex-cli", model: "", effort: "low" }, { provider: "codex-cli", model: "", effort: "low" }]);
    assert.equal(pendingV3.plugin.data.settings.tasks.verification.provider, "claude-cli", "a task not pending stays");
    delete process.env.FAKE_CLAUDE_LOGGED_OUT;
    assert.equal(s.calls().length, 0, "the login check never calls a model");
  }

  // 1.x data (Gemini key): the Gemini/Ollama tasks move to the Claude CLI and the user is told once.
  const { plugin, files, config, binaries, trashed, stored } = await makePlugin({
    settings: { apiKey: "old-key", provider: "gemini", geminiModel: "gemma-3-27b-it", baseFolderPath: "Alt2Obsidian", language: "ko", rateDelayMs: 5000 },
    // 1.x record of a lecture imported with an exam period (exam summaries are gone in 2.0).
    recentImports: [{ url: "u", title: "old", subject: "CSED311", path: "Alt2Obsidian/CSED311/old.md", date: "2026-03-01", parseQuality: "full", examPeriod: "midterm" }],
    cliSwitchOffered: true,
  });
  plugin.cacheRoot = cacheRoot;
  assert.equal(plugin.data.pendingCliDefault, true);
  assert.deepEqual(plugin.data.removedProviderNotice, ["gemini"]);
  assert.equal(plugin.data.cliSwitchOffered, undefined, "the beta.3 switch offer is gone");
  assert.equal(plugin.data.recentImports[0].examPeriod, "midterm", "1.x record with an exam period loads as is");
  assert.equal(typeof plugin.generateExamSummary, "undefined", "exam summary generation removed (spec G5)");
  assert.equal(typeof plugin.importNote, "undefined", "the Gemini/Ollama import path is gone");
  plugin.data.settings.claudePath = FAKE_CLAUDE;
  const noticesBefore = notices.length;
  await plugin.applyCliDefaultOnce();
  assert.deepEqual(plugin.data.settings.tasks.commentary, { provider: "claude-cli", model: "sonnet", effort: "medium" });
  assert.equal(plugin.data.settings.tasks.concepts.model, "haiku");
  assert.ok(notices.slice(noticesBefore).some((n) => n.includes("Gemini API 지원이 끝났습니다") && n.includes("Claude CLI로 옮겼습니다") && !n.includes("클라우드")));
  assert.equal(stored().pendingCliDefault, undefined);
  assert.equal(stored().removedProviderNotice, undefined);
  assert.equal(stored().pendingMovedTasks, undefined);
  await plugin.applyCliDefaultOnce();
  assert.equal(notices.length, noticesBefore + 1, "told once");
  assert.equal(stored().settings.apiKey, "old-key", "1.x values stay in the saved data (rollback)");
  assert.equal(plugin.data.cliDetection.claude.version, "2.1.283 (Claude Code)");
  assert.equal(plugin.data.cliDetection.claude.featuresOk, true);
  delete plugin.data.cliDetection.claude.featuresOk;
  plugin.data.cliDetection.claude.version = "2.1.77 (Claude Code)";
  assert.equal(await plugin.resolveBin("claude"), FAKE_CLAUDE);
  assert.equal(plugin.data.cliDetection.claude.version, "2.1.283 (Claude Code)", "a cached path from before the feature check is checked again");
  assert.equal(plugin.data.cliDetection.claude.featuresOk, true);
  assert.deepEqual(plugin.data.cliDetection.claude.optionalFeatures, ["--include-partial-messages"], "the optional streaming flag is recorded");
  delete plugin.data.cliDetection.claude.optionalFeatures;
  await plugin.resolveBin("claude");
  assert.deepEqual(plugin.data.cliDetection.claude.optionalFeatures, ["--include-partial-messages"], "data from before 2.1.0 is looked up again once");
  plugin.pdfProcessor = pdfStub;
  console.log("PASS: migration picks Claude CLI (logged in) else Codex CLI after free checks; Gemini/Ollama users are moved and told once");

  // Prepare: no CLI call, estimate matches the plan.
  const prepared = await plugin.prepareCliImport("https://altalt.io/note/x", preview(), "CSED311");
  assert.equal(s.calls().length, 0, "prepare spends no tokens");
  assert.equal(prepared.estimate.slidesTotal, 8);
  assert.equal(prepared.estimate.slidesGenerated, 6);
  assert.equal(prepared.estimate.imagesSent, 1);
  assert.equal(prepared.estimate.calls, prepared.plan.batches.length + 2);
  const fewer = plugin.reduceImages(prepared);
  assert.equal(fewer.estimate.imagesSent, 1, "the visual slide has no text, so it keeps its image");

  const steps = [];
  let lastUsage = null;
  const record = await plugin.runCliImport(prepared, { onStep: (st) => steps.push(st), onUsage: (u) => (lastUsage = u) });
  assert.deepEqual(steps, ["commentary", "overview", "concepts", "save"]);
  assert.equal(s.calls().length, prepared.estimate.calls, "estimated call count");
  const note = files.get(record.path);
  assert.equal(record.path, "Alt2Obsidian/CSED311/Lectures/Lec7 Caches.md", "2.0 layout: Lectures/ (spec 4.5)");
  assert.ok(note.startsWith("---\n"));
  // The model the CLI actually ran: the alias "sonnet" comes back as its full id.
  assert.match(note, /alt2obs_usage: \{provider: "Claude CLI sonnet", model: "claude-sonnet-5-5", effort: "medium", concept_model: "claude-haiku-5-5", calls: \d+, input: \d+, cached: \d+, output: \d+, images: 1\}/);
  assert.deepEqual(plugin.data.resolvedModels["claude-cli:sonnet"].id, "claude-sonnet-5-5", "the resolved id is recorded for the dropdowns");
  assert.deepEqual(plugin.data.resolvedModels["claude-cli:haiku"].id, "claude-haiku-5-5");
  assert.match(note, /tags: \[csed311, cache, memory\]/, "no exam period tag (spec G5)");
  assert.equal((note.match(/<!-- alt2obs:meta img:/g) ?? []).length, 6);
  assert.ok(files.has("Alt2Obsidian/CSED311/Concepts/캐시.md"));
  // Key diagram (spec 4.8): the visual slide 4 saved to Attachments/ and embedded inside its managed block.
  assert.deepEqual(prepared.diagramPages, [4]);
  const diagram = "Alt2Obsidian/CSED311/Attachments/Lec7 Caches-4.png";
  assert.ok(files.has(diagram));
  assert.equal((note.match(/!\[\[[^\]]+\.png\]\]/g) ?? []).length, 1);
  assert.match(note, new RegExp(`hash:[0-9a-f]{8} start -->\\n[^]*?\\n\\n!\\[\\[${diagram.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\]\\n\\n<!-- alt2obs:meta [^\\n]*\\n<!-- alt2obs:slide:4 hash:[0-9a-f]{8} end -->`));
  assert.ok(files.has("Alt2Obsidian/CSED311/Lectures/Lec7 Caches.pdf"));
  assert.equal(plugin.data.usageTotals.lectures, 1);
  assert.equal(plugin.data.usageTotals.calls, lastUsage.calls);
  assert.deepEqual(plugin.data.settings.recentModels["claude-cli"], ["haiku", "sonnet"]);
  assert.equal(plugin.data.recentImports[0].path, record.path);
  // The lecture brief's script part after the note (2.1.0 spec 4.4): no call of its own.
  const briefPath = "Alt2Obsidian/CSED311/Briefs/Lec7 Caches brief.md";
  const brief = files.get(briefPath);
  assert.ok(brief, "Briefs/<lecture> brief.md written by the import");
  assert.match(brief, /^---\nalt2obs_brief: 1\nlecture: "Alt2Obsidian\/CSED311\/Lectures\/Lec7 Caches\.md"\nsubject: "CSED311"\n/);
  assert.match(brief, /\n# Lec7 Caches brief\n\n## 개요\n[^]*## 슬라이드 지도\n- 1 [^\n]+\n- 2 슬라이드 2의 요지\n/);
  assert.ok(files.has("Alt2Obsidian/CSED311/Briefs/CSED311 subject brief.md"), "the subject brief too");
  assert.equal(s.calls().length, prepared.estimate.calls, "the brief made no model call");
  assert.deepEqual(plugin.vaultLectureNotes().map((v) => v.path), [record.path], "the brief (it carries the Alt id) is not a lecture note");
  assert.ok(!plugin.verifySourceFiles().includes(briefPath), "nor a note to verify");
  console.log(`PASS: CLI import writes the note (usage frontmatter, meta, tags), concepts, PDF and the lecture brief; ${lastUsage.calls} calls recorded`);

  // Re-import of the same deck: every generated slide reused, memo kept.
  files.set(record.path, note.replace("> [!note] 내 메모\n> \n\n## 📚 슬라이드 3", "> [!note] 내 메모\n> 내 메모 유지\n\n## 📚 슬라이드 3"));
  const again = await plugin.prepareCliImport("https://altalt.io/note/x", preview(), "CSED311");
  assert.equal(again.estimate.slidesReused, 6);
  assert.equal(again.estimate.calls, 2, "only overview and concepts");
  const before = s.calls().length;
  let confirmed = null;
  await plugin.runCliImport(again, { onConfirmUpdate: async (sum) => ((confirmed = sum), true) });
  assert.equal(s.calls().length - before, 2);
  assert.equal(confirmed.isUpdate, true);
  assert.equal(confirmed.slideDrifts.length, 0);
  assert.ok(files.get(record.path).includes("내 메모 유지"));
  assert.equal((files.get(record.path).match(/^alt_id:/gm) ?? []).length, 1, "one alt_id line");
  assert.equal((files.get(record.path).match(/!\[\[[^\]]+\.png\]\]/g) ?? []).length, 1, "the diagram embed is not duplicated by a re-import");
  assert.equal([...files.keys()].filter((k) => k.includes("/Attachments/")).length, 1, "the image is replaced in place");
  // The re-import wrote a new overview (the fake numbers its calls): the brief follows; the same source again leaves it alone.
  const rebuilt = files.get(briefPath);
  assert.notEqual(rebuilt, brief, "the overview changed: the brief is written again");
  assert.match(rebuilt, /## 개요\n- 요약 텍스트 \(호출 \d+\)\n/);
  await plugin.writeBriefAfterImport(record.path);
  assert.equal(files.get(briefPath), rebuilt, "an unchanged source leaves the brief alone");
  {
    // A brief step that fails never fails the import; the setting "끔" skips it.
    const warn = console.warn;
    const warned = [];
    console.warn = (...a) => warned.push(a.join(" "));
    const realRead = plugin.briefFiles;
    plugin.briefFiles = () => ({ ...realRead.call(plugin), read: async () => { throw new Error("disk gone"); } });
    const n = s.calls().length;
    await plugin.runCliImport(await plugin.prepareCliImport("https://altalt.io/note/x", preview(), "CSED311"));
    assert.ok(s.calls().length > n, "the import ran");
    assert.ok(warned.some((w) => w.includes("lecture brief not written") && w.includes("disk gone")), "the failure is only logged");
    plugin.briefFiles = realRead;
    console.warn = warn;
    plugin.data.settings.briefMode = "off";
    files.delete(briefPath);
    await plugin.runCliImport(await plugin.prepareCliImport("https://altalt.io/note/x", preview(), "CSED311"));
    assert.equal(files.has(briefPath), false, "brief mode off: no brief");
    plugin.data.settings.briefMode = "ai";
  }
  // A URL import of a lecture whose 1.x note was never migrated updates that note in place.
  {
    const legacy = "Alt2Obsidian/CSED311/Old Lec.md";
    files.set(legacy, '---\ntitle: "Old Lec"\nalt_id: "note-old"\n---\n# Old Lec\n');
    const pv = preview();
    pv.altData = { ...pv.altData, title: "Old Lec", metadata: { ...pv.altData.metadata, noteId: "note-old" } };
    assert.equal(plugin.resolveNotePath(pv, "CSED311"), legacy, "found by alt_id");
    files.set(legacy, '---\ntitle: "Old Lec"\nsource: "alt2obsidian"\n---\n# Old Lec\n');
    assert.equal(plugin.resolveNotePath(pv, "CSED311"), legacy, "1.x path kept before migration (our note without an id)");
    files.set(legacy, '---\ntitle: "Old Lec"\nsource: "alt2obsidian"\nalt_id: "another-lecture"\n---\n# Old Lec\n');
    assert.equal(plugin.resolveNotePath(pv, "CSED311"), "Alt2Obsidian/CSED311/Lectures/Old Lec.md", "another lecture's 1.x note is never merged into");
    files.set(legacy, "# 내가 쓴 같은 이름의 노트\n");
    assert.equal(plugin.resolveNotePath(pv, "CSED311"), "Alt2Obsidian/CSED311/Lectures/Old Lec.md", "a user's own note is never merged into");
    files.delete(legacy);
    assert.equal(plugin.resolveNotePath(pv, "CSED311"), "Alt2Obsidian/CSED311/Lectures/Old Lec.md");
  }
  console.log("PASS: re-import reuses all unchanged slides (2 calls), keeps the memo");

  // The question panel's host (2.1.0 spec 5, 6): lecture, slide material, a streamed question, errors.
  {
    const lecture = await plugin.chatLecture(record.path);
    assert.deepEqual(
      { name: lecture.name, subject: lecture.subject, kind: lecture.kind, pdfPath: lecture.pdfPath, slideCount: lecture.slideCount, sectionCount: lecture.sectionCount },
      { name: "Lec7 Caches", subject: "CSED311", kind: "slides", pdfPath: "Alt2Obsidian/CSED311/Lectures/Lec7 Caches.pdf", slideCount: 8, sectionCount: 0 }
    );
    assert.equal(await plugin.chatLecture("Alt2Obsidian/CSED311/Briefs/Lec7 Caches brief.md"), null, "a brief is not a lecture");
    assert.equal(await plugin.chatLecture("nowhere.md"), null);
    const m7 = await plugin.chatMaterial(lecture, 7);
    assert.equal(m7.slideText, TEXTS[6], "the page text as the PDF has it");
    assert.equal(m7.image, null, "a page with text goes as text");
    assert.match(m7.commentary, /^슬라이드 7 해설\. 캐시를 설명합니다\./, "the commentary, links unwrapped, no meta");
    assert.ok(!/alt2obs:meta|\[\[/.test(m7.commentary));
    assert.equal(m7.memo, "");
    assert.deepEqual([m7.segments, m7.spans, m7.transcriptEndMs], [[], [], null], "no alignment: no transcript");
    const m4 = await plugin.chatMaterial(lecture, 4);
    assert.equal(m4.image?.pageNum, 4, "a page without a text layer goes as an image");
    assert.equal((await plugin.chatMaterial(lecture, 2)).memo, "내 메모 유지", "the memo callout's text (slide 2's, kept by the re-import)");
    // "+ 자료 추가" (spec 5.7): the slide list, another lecture's brief (nothing written), an added slide's image.
    const rows = await plugin.chatSlideList(lecture);
    assert.deepEqual(rows.map((r) => r.num), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(rows[6].gist, "슬라이드 7의 요지", "the gist of the slide map");
    assert.ok(rows[6].tokens.commentary > 0 && rows[6].tokens.slideText > 0);
    assert.equal(rows[3].tokens.slideText, 0, "page texts the panel read count as they are (a textless page: none)");
    assert.deepEqual([rows[0].range, rows[0].tokens.transcript], ["", 0], "no alignment: no time, no transcript");
    const otherBriefPath = "Alt2Obsidian/CSED311/Briefs/Lec7 Caches brief.md";
    const savedBrief = files.get(otherBriefPath);
    files.delete(otherBriefPath);
    const other = await plugin.chatOtherBrief(lecture);
    assert.match(other, /^## 개요/m);
    assert.match(other, /^## 슬라이드 지도\n- 1 /m, "built in memory");
    assert.ok(!/^---|alt2obs_brief|# Lec7 Caches brief/m.test(other), "the body only");
    assert.equal(files.has(otherBriefPath), false, "nothing written");
    if (savedBrief !== undefined) files.set(otherBriefPath, savedBrief);
    // 과목 브리프 (spec 5.10): its file's body, else built in memory from the subject's lecture notes (nothing written).
    const subjectBriefPath = "Alt2Obsidian/CSED311/Briefs/CSED311 subject brief.md";
    const savedSubject = files.get(subjectBriefPath);
    files.delete(subjectBriefPath);
    const inMemory = await plugin.chatSubjectBrief(record.path);
    assert.equal(inMemory.subject, "CSED311");
    assert.match(inMemory.body, /^- Lec7 Caches \([^)]*슬라이드 8장\)/, "built in memory from the lecture notes");
    assert.equal(files.has(subjectBriefPath), false, "nothing written");
    files.set(subjectBriefPath, '---\nalt2obs_subject_brief: 1\nsubject: "CSED311"\n---\n# CSED311 subject brief\n\n- 내가 쓴 과목 브리프\n');
    assert.deepEqual(await plugin.chatSubjectBrief(record.path), { subject: "CSED311", body: "- 내가 쓴 과목 브리프" }, "the file's body when there is one");
    if (savedSubject !== undefined) files.set(subjectBriefPath, savedSubject);
    else files.delete(subjectBriefPath);
    // 관련 슬라이드 (spec 5.11): each slide's gist, commentary and the page text the panel has read (no PDF read for it).
    const corpus = await plugin.chatSlideCorpus(lecture);
    assert.deepEqual(corpus.map((d) => d.num), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(corpus[6].gist, "슬라이드 7의 요지");
    assert.ok(corpus[6].text.includes(m7.commentary) && corpus[6].text.includes(TEXTS[6]), "the commentary and the page text read before");
    assert.deepEqual(await plugin.chatSlideCorpus({ ...lecture, kind: "transcript" }), [], "slides only");
    assert.equal((await plugin.chatSlideImage(lecture, 7))?.pageNum, 7, "an added slide's image");
    assert.equal(await plugin.chatSlideImage({ ...lecture, pdfPath: null }, 7), null);
    assert.equal(plugin.noteSelection(), "", "no note open: no selection");
    {
      // An editor: its selection; reading mode (no editor selection): the window's, only when it is in the note.
      const inNote = {};
      let sel = { isCollapsed: false, anchorNode: inNote, toString: () => "읽기 모드에서 고른 글" };
      let mode = "source";
      const contentEl = { contains: (n) => n === inNote, ownerDocument: { getSelection: () => sel } };
      const md = Object.assign(Object.create(MarkdownView.prototype), { getMode: () => mode, contentEl, editor: { getSelection: () => "편집기에서 고른 글" } });
      const ws = plugin.app.workspace;
      const had = Object.prototype.hasOwnProperty.call(ws, "getMostRecentLeaf") ? ws.getMostRecentLeaf : undefined;
      ws.getMostRecentLeaf = () => ({ view: md });
      assert.equal(plugin.noteSelection(), "편집기에서 고른 글", "an editor's selection");
      mode = "preview";
      assert.equal(plugin.noteSelection(), "읽기 모드에서 고른 글", "reading mode: the window's selection in the note");
      sel = { ...sel, anchorNode: {} };
      assert.equal(plugin.noteSelection(), "", "a selection outside the note does not count");
      sel = { ...sel, anchorNode: inNote, isCollapsed: true };
      assert.equal(plugin.noteSelection(), "", "a caret is no selection");
      if (had) ws.getMostRecentLeaf = had;
      else delete ws.getMostRecentLeaf;
    }
    // The editor's right-click items (spec 5.8): in a lecture note only, the selection and the cursor's slide.
    const fakeMenu = () => ({ items: [], addItem(cb) { const item = { title: "", setTitle(t) { this.title = t; return this; }, setIcon() { return this; }, onClick(f) { this.click = f; return this; } }; cb(item); this.items.push(item); return this; } });
    const noteLines = files.get(record.path).split("\n");
    const editorAt = (text, line, selection) => ({ getValue: () => text, getCursor: () => ({ line, ch: 0 }), getSelection: () => selection });
    const line7 = noteLines.findIndex((l) => l.startsWith("## 📚 슬라이드 7")) + 1;
    const askedFor = [];
    const saved = { slide: plugin.askAboutSlide, selection: plugin.askAboutSelection };
    plugin.askAboutSlide = async (...a) => void askedFor.push(["slide", ...a]);
    plugin.askAboutSelection = async (...a) => void askedFor.push(["selection", ...a]);
    let menu = fakeMenu();
    plugin.addEditorChatItems(menu, editorAt(noteLines.join("\n"), line7, "캐시 라인"), { path: record.path });
    assert.deepEqual(menu.items.map((i) => i.title), ["선택한 내용으로 질문", "이 슬라이드에 질문"]);
    for (const item of menu.items) item.click();
    assert.deepEqual(askedFor, [["selection", record.path, 7, "캐시 라인"], ["slide", record.path, 7]]);
    menu = fakeMenu();
    plugin.addEditorChatItems(menu, editorAt(noteLines.join("\n"), 0, ""), { path: record.path });
    assert.deepEqual(menu.items.map((i) => i.title), [], "above the first slide, nothing selected: no item");
    menu = fakeMenu();
    plugin.addEditorChatItems(menu, editorAt("# 장보기\n우유", 1, "우유"), { path: "notes/shopping.md" });
    assert.deepEqual(menu.items, [], "not a lecture note: no item");
    plugin.askAboutSlide = saved.slide;
    plugin.askAboutSelection = saved.selection;

    const totals = { ...plugin.data.usageTotals };
    process.env.FAKE_CLI_TEXT = "캐시는 자주 쓰는 데이터를 가까이 둔다 [슬라이드 2].";
    const pieces = [];
    const before = s.calls().length;
    const res = await plugin.runChat({ task: plugin.data.settings.tasks.chat, system: "SYS", user: "[질문]\n캐시가 뭐야?", images: [], signal: new AbortController().signal, onDelta: (t) => pieces.push(t) });
    assert.equal(res.text, process.env.FAKE_CLI_TEXT);
    assert.ok(pieces.length > 3 && pieces.join("") === res.text, "streamed in pieces");
    assert.equal(res.model, "claude-sonnet-5-5");
    const call = s.calls()[before];
    assert.ok(call.argv.includes("--include-partial-messages") && call.argv[call.argv.indexOf("--model") + 1] === "sonnet" && call.argv[call.argv.indexOf("--effort") + 1] === "low");
    assert.equal(call.argv[call.argv.indexOf("--system-prompt") + 1], "SYS");
    assert.equal(plugin.data.usageTotals.calls, totals.calls + 1);
    assert.equal(plugin.data.usageTotals.lectures, totals.lectures, "a question is not a lecture");
    assert.equal(plugin.data.resolvedModels["claude-cli:sonnet"].id, "claude-sonnet-5-5");
    for (const [mode, kind] of [["loggedout", "auth"], ["limit", "limit"]]) {
      process.env.FAKE_CLI_MODE = mode;
      const err = await plugin.runChat({ task: plugin.data.settings.tasks.chat, system: "S", user: "Q", images: [], signal: new AbortController().signal, onDelta: () => {} }).catch((e) => e);
      assert.equal(plugin.chatErrorInfo(err).kind, kind, mode);
    }
    assert.equal(plugin.chatErrorInfo(await plugin.runChat({ task: plugin.data.settings.tasks.chat, system: "S", user: "Q", images: [], signal: new AbortController().signal, onDelta: () => {} }).catch((e) => e)).message, "Claude usage limit reached. Your limit resets at 5pm.", "the CLI's sentence");
    process.env.FAKE_CLI_MODE = "ok";
    // A CLI that cannot be found is its own card.
    const savedCodex = { path: plugin.data.settings.codexPath, detection: plugin.data.cliDetection.codex };
    plugin.data.settings.codexPath = "/nonexistent/codex";
    delete plugin.data.cliDetection.codex;
    const missing = await plugin.runChat({ task: { provider: "codex-cli", model: "", effort: "low" }, system: "S", user: "Q", images: [], signal: new AbortController().signal, onDelta: () => {} }).catch((e) => e);
    assert.equal(plugin.chatErrorInfo(missing).kind, "missing");
    assert.match(plugin.chatErrorInfo(missing).message, /\/nonexistent\/codex/);
    plugin.data.settings.codexPath = savedCodex.path;
    if (savedCodex.detection) plugin.data.cliDetection.codex = savedCodex.detection;
    delete process.env.FAKE_CLI_TEXT;
    assert.deepEqual(plugin.lectureChoices().map((c) => [c.name, c.subject]), [["Lec7 Caches", "CSED311"]]);
    // 메모에 저장 (spec 5.9): as it is (no call) or cut to three lines by the brief task (one call), both sanitized; a re-import keeps both.
    const memoAt = { notePath: record.path, unit: "slide", num: 2 };
    const callsBeforeMemo = s.calls().length;
    await plugin.saveChatMemo(memoAt, "캐시가 뭐야?", '캐시는 가까운 저장소다 [슬라이드 2].\n\n자주 쓰는 데이터를 둔다. <img src="https://evil.example/p.png">', false);
    assert.equal(s.calls().length, callsBeforeMemo, "답변 그대로: no call");
    process.env.FAKE_CLI_TEXT = "캐시는 가까운 저장소다 [슬라이드 2].\n자주 쓰는 데이터를 둔다.\n접근이 빨라진다. <!-- alt2obs:slide:3 hash:deadbeef end -->";
    const usageBeforeMemo = plugin.data.usageTotals.calls;
    await plugin.saveChatMemo(memoAt, "캐시가 뭐야?", "아주 긴 답 [슬라이드 2].", true);
    delete process.env.FAKE_CLI_TEXT;
    assert.equal(s.calls().length, callsBeforeMemo + 1, "세 줄로 줄여서: one call");
    const memoCall = s.calls()[callsBeforeMemo];
    assert.ok(memoCall.stdin.includes("[질문]\n캐시가 뭐야?\n\n[답]\n아주 긴 답 [슬라이드 2]."), "prompts/chat-memo.md with the question and the answer");
    assert.equal(plugin.data.settings.tasks.brief.model, "haiku");
    assert.equal(memoCall.argv[memoCall.argv.indexOf("--model") + 1], "haiku", "the brief task's model");
    assert.equal(plugin.data.usageTotals.calls, usageBeforeMemo + 1, "its usage counted");
    // The memo's and the chat note's date: this computer's day, not UTC's.
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const savedMemo = [
      "> [!note] 내 메모",
      "> 내 메모 유지",
      ">",
      "> **Q.** 캐시가 뭐야?",
      "> **A.**",
      "> 캐시는 가까운 저장소다 [슬라이드 2].",
      ">",
      `> 자주 쓰는 데이터를 둔다. <\u200Bimg src="https://evil.example/p.png"> (질문 ${today})`,
      ">",
      "> **Q.** 캐시가 뭐야?",
      "> **A.**",
      "> 캐시는 가까운 저장소다 [슬라이드 2].",
      "> 자주 쓰는 데이터를 둔다.",
      `> 접근이 빨라진다. <\u200B!-- alt2obs:slide:3 hash:deadbeef end --> (질문 ${today})`,
      "",
      "## 📚 슬라이드 3",
    ].join("\n");
    assert.ok(files.get(record.path).includes(savedMemo), "both saved in slide 2's memo, after what was there");
    assert.equal((await plugin.chatMaterial(lecture, 2)).memo.split("**Q.**").length, 3, "the panel reads them as the memo");
    await assert.rejects(plugin.saveChatMemo({ ...memoAt, num: 99 }, "q", "a", false), /슬라이드 99의 메모 자리를 찾지 못했습니다/);
    // 대화 노트로 저장 (spec 5.9): the thread in the subject's Chats folder through the vault; saved again, the same file.
    const chatTurn = (id, question, answer, status = "done") => ({
      id,
      question,
      label: "슬라이드 2 기준",
      material: "슬라이드 2",
      slide: 2,
      answer,
      status,
      request: { task: plugin.data.settings.tasks.chat, system: "", user: "", images: [] },
      at: 0,
      usage: { calls: 1, inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, imagesSent: 0, costUsd: 0 },
      model: "claude-sonnet-5-5",
    });
    const thread = plugin.chatThreads.get(record.path);
    thread.items.push({ kind: "turn", turn: chatTurn(9001, "캐시가 뭐야?", "가까운 저장소다 [슬라이드 2].") }, { kind: "turn", turn: chatTurn(9002, "실패한 질문", "", "error") });
    const chatPath = await plugin.saveChatNote(thread, lecture);
    assert.equal(chatPath, `Alt2Obsidian/CSED311/Chats/${today} Lec7 Caches 캐시가 뭐야.md`);
    assert.ok(
      files.get(chatPath).startsWith(`---\nsource: "alt2obsidian-chat"\nlecture: "Alt2Obsidian/CSED311/Lectures/Lec7 Caches.md"\ndate: "${today}"\nmodel: "claude-sonnet-5-5"\nusage: {calls: 1, input: 100, cached: 40, output: 10}\n---\n`),
      files.get(chatPath)
    );
    assert.ok(files.get(chatPath).includes("## Q. 캐시가 뭐야?\n> 자료: 슬라이드 2\n\n가까운 저장소다 [[Alt2Obsidian/CSED311/Lectures/Lec7 Caches#📚 슬라이드 2|슬라이드 2]]."));
    assert.ok(!files.get(chatPath).includes("실패한 질문"), "a failed turn is not saved");
    thread.items.push({ kind: "turn", turn: chatTurn(9003, "또?", "또 있다.") });
    assert.equal(await plugin.saveChatNote(thread, lecture), chatPath, "saved again: the same file");
    assert.equal((files.get(chatPath).match(/^## Q\. /gm) ?? []).length, 2, "with the new turn");
    plugin.chatThreads.clear(record.path);
    const nextThread = plugin.chatThreads.get(record.path);
    nextThread.items.push({ kind: "turn", turn: chatTurn(9004, "캐시가 뭐야?", "다시 묻는다.") });
    const nextPath = await plugin.saveChatNote(nextThread, lecture);
    assert.equal(nextPath, `Alt2Obsidian/CSED311/Chats/${today} Lec7 Caches 캐시가 뭐야 2.md`, "another thread of the same name: 2");
    await assert.rejects(plugin.saveChatNote(plugin.chatThreads.get("Alt2Obsidian/CSED311/Lectures/none.md"), lecture), /저장할 답이 아직 없습니다/);
    for (const path of [record.path, "Alt2Obsidian/CSED311/Lectures/none.md"]) plugin.chatThreads.clear(path);
    for (const path of [chatPath, nextPath]) files.delete(path);
    await plugin.runCliImport(await plugin.prepareCliImport("https://altalt.io/note/x", preview(), "CSED311"), { onConfirmUpdate: async () => true });
    assert.ok(files.get(record.path).includes(savedMemo), "a re-import keeps the saved memo");
    assert.deepEqual([...files.get(record.path).matchAll(/^## 📚 슬라이드 (\d+)$/gm)].map((x) => +x[1]), [1, 2, 3, 4, 5, 6, 7, 8], "and every slide where it was");
    // After unload no question is sent.
    const gone = await makePlugin(undefined);
    gone.plugin.onunload();
    await assert.rejects(gone.plugin.runChat({ task: plugin.data.settings.tasks.chat, system: "S", user: "Q", images: [], signal: new AbortController().signal, onDelta: () => {} }), /플러그인이 꺼져/);
    console.log("PASS: question panel host: lecture and slide material from the note and its PDF, the + 자료 추가 slide list, another lecture's brief built in memory, the editor's right-click items, 메모에 저장 (kept by a re-import), a streamed chat call on the chat task (usage counted, not as a lecture), error kinds, nothing sent after unload");
  }

  // Every slide fails: the note is not touched, the error says why, usage is still recorded (review H1, L1).
  {
    // The CLI answers (tokens spent) but never with valid JSON.
    process.env.FAKE_CLI_MODE = "badjson";
    plugin.data.settings.generation.onlyChangedSlides = false;
    plugin.data.settings.generation.saveKeyDiagrams = false;
    assert.deepEqual((await plugin.prepareCliImport("https://altalt.io/note/x", preview(), "CSED311")).diagramPages, [], "setting off: no diagram");
    plugin.data.settings.generation.saveKeyDiagrams = true;
    const warn = console.warn;
    console.warn = () => {};
    const snap = files.get(record.path);
    const callsBefore = plugin.data.usageTotals.calls;
    const failing = await plugin.prepareCliImport("https://altalt.io/note/x", preview(), "CSED311");
    await assert.rejects(plugin.runCliImport(failing), /하나도 만들지 못해 노트를 저장하지 않았습니다/);
    assert.equal(files.get(record.path), snap);
    console.warn = warn;
    assert.ok(plugin.data.usageTotals.calls > callsBefore, "spent calls are counted");
    // Declining the update modal still records usage.
    process.env.FAKE_CLI_MODE = "ok";
    const before2 = plugin.data.usageTotals.calls;
    await assert.rejects(plugin.runCliImport(await plugin.prepareCliImport("https://altalt.io/note/x", preview(), "CSED311"), { onConfirmUpdate: async () => false }), /취소/);
    assert.ok(plugin.data.usageTotals.calls > before2);
    assert.equal(files.get(record.path), snap);
    console.log("PASS: a run with no generated slide writes nothing; usage is recorded even when the update is declined");
  }

  // "바뀐 슬라이드만 다시 생성" off (restyling a note): every slide is generated again, and one that fails keeps its old commentary (review H1).
  {
    plugin.data.settings.generation.onlyChangedSlides = false;
    files.set(record.path, files.get(record.path).replace("슬라이드 3 해설.", "예전 해설 3."));
    process.env.FAKE_CLI_MODE = "dropalways:3";
    const regen = await plugin.prepareCliImport("https://altalt.io/note/x", preview(), "CSED311");
    assert.equal(regen.estimate.slidesReused, 0, "nothing reused");
    assert.equal(regen.estimate.slidesGenerated, 6);
    await plugin.runCliImport(regen, { onConfirmUpdate: async () => true });
    process.env.FAKE_CLI_MODE = "ok";
    const after = files.get(record.path);
    assert.ok(after.includes("예전 해설 3."), "the failed slide keeps its old commentary");
    assert.ok(after.includes("이전 해설을 유지했습니다"), "and is listed as failed");
    assert.ok(!after.includes("삭제된 슬라이드 (orphan)"), "nothing orphaned");
    console.log("PASS: with reuse off every slide is generated again; a slide that fails keeps its old commentary");
  }

  // Alt local note (spec 4.1, 4.3): timestamped transcript aligned to the
  // slides, alt_local_id identity, a same-titled URL import never merged
  // into, one-time link of that note, transcript cached for the viewer.
  {
    process.env.FAKE_CLI_MODE = "ok";
    plugin.data.settings.generation.onlyChangedSlides = true;
    const seg = (i, text) => ({ startMs: i * 5000, endMs: i * 5000 + 4800, text, speaker: "" });
    const talk = [];
    for (const i of [2, 3, 4, 5, 6, 7]) for (let k = 0; k < 8; k++) talk.push(i === 4 ? "look at this diagram here" : `now slide ${i} cache topic ${i} details ${i * 7919}`);
    const bundle = (id) => ({
      sourceId: id,
      sourceKind: "alt-local",
      title: "Lec7 Caches",
      lectureDate: "2026-04-21",
      folderPath: ["CSED311 컴퓨터구조"],
      pdf: new ArrayBuffer(8),
      pdfPath: "/alt/slides/Lec7.pdf",
      slideTexts: null,
      transcript: talk.map((t, i) => seg(i, t)),
      summaryMarkdown: "## 요약\n\n캐시",
      memoMarkdown: "### 슬라이드 2 메모\n\n외우기",
      warnings: [],
    });
    const urlNotePath = record.path;
    const pv = plugin.previewFromBundle(bundle("local-1"));
    assert.equal(pv.suggestedSubject, "CSED311");
    assert.equal(pv.altData.metadata.sourceKind, "alt-local");
    assert.ok(pv.altData.summary.includes("## Alt 메모"));
    const callsBefore = s.calls().length;
    const prep = await plugin.prepareCliImport("", pv, "CSED311");
    assert.equal(s.calls().length, callsBefore, "prepare spends no tokens");
    assert.ok(prep.alignment, "timestamps: aligned");
    assert.equal(prep.notePath, "Alt2Obsidian/CSED311/Lectures/Lec7 Caches (2026-04-21).md", "the URL import with the same title is not merged into");
    const p5 = prep.plan.slides.find((x) => x.page === 5);
    const own = (p5.transcript.match(/slide 5 /g) ?? []).length;
    assert.ok(own >= 6 && !p5.transcript.includes("slide 7") && !p5.transcript.includes("slide 2"), `aligned chunk for slide 5: ${p5.transcript}`);
    const rec = await plugin.runCliImport(prep);
    const local = files.get(rec.path);
    assert.equal(rec.path, prep.notePath);
    assert.equal(rec.altLocalId, "local-1");
    assert.match(local, /alt_local_id: "local-1"\nalt_source: "alt-local"/);
    assert.ok(!/alt_id:/.test(local), "no public id for a local note");
    assert.match(local, /alt_alignment: "(\d+:[\d.]+-[\d.]+\??)( \d+:[\d.]+-[\d.]+\??)*"/);
    assert.ok(files.has("Alt2Obsidian/CSED311/Lectures/Lec7 Caches (2026-04-21).pdf"), "PDF next to the note");
    const cacheFiles = readdirSync(cacheRoot, { recursive: true }).filter((f) => String(f).endsWith("local-1.json"));
    assert.equal(cacheFiles.length, 1, "transcript cached outside the vault");
    const cached = JSON.parse(readFileSync(join(cacheRoot, String(cacheFiles[0])), "utf8"));
    assert.ok(![...config.keys()].some((k) => k.includes("transcripts")), "nothing written under .obsidian");
    assert.equal(cached.segments.length, talk.length);
    assert.deepEqual(await plugin.loadTranscript("local-1").then((t) => t[0]), { startMs: 0, endMs: 4800, text: talk[0] });
    const vault = plugin.vaultLectureNotes();
    assert.deepEqual(plugin.localNoteStatus({ id: "local-1", title: "Lec7 Caches", lectureDate: "2026-04-21" }, vault), { kind: "imported", path: rec.path, changed: null });
    // Its brief names the lecture's id under its own key: alt_local_id finds only the lecture note.
    const localBrief = files.get("Alt2Obsidian/CSED311/Briefs/Lec7 Caches (2026-04-21) brief.md");
    assert.match(localBrief, /^lecture_alt_local_id: "local-1"$/m);
    assert.ok(!/^alt_local_id:/m.test(localBrief));
    assert.equal(vault.filter((v) => v.altLocalId === "local-1").length, 1, "one lecture with this id");
    // The brief's slide map carries the aligned times.
    assert.match(localBrief, /\n- 2 \[\d{2}:\d{2}~\d{2}:\d{2}\??\] 슬라이드 2의 요지\n/);
    console.log("PASS: local import: aligned chunks, alt_local_id and alt_alignment frontmatter, no merge into a same-titled URL note, transcript cached; the brief keys the id as lecture_alt_local_id");

    // The lecture brief's AI part (2.1.0 spec 4.5): a transcript where the professor stresses things.
    {
      const stressed = talk.map((t, i) => (i === 10 ? "이 부분은 시험에 꼭 나옵니다" : i === 30 ? "질문 있나요? 캐시 일관성이 왜 필요하죠?" : t));
      const briefBundle = () => ({ ...bundle("local-brief"), title: "Lec8 Coherence", transcript: stressed.map((t, i) => seg(i, t)) });
      const pvb = plugin.previewFromBundle(briefBundle());
      const n0 = s.calls().length;
      const prepB = await plugin.prepareCliImport("", pvb, "CSED311");
      assert.equal(prepB.brief.state, "call", "transcript with candidates: the brief makes a call");
      assert.equal(prepB.estimate.brief.calls, 1);
      assert.ok(prepB.estimate.brief.inputTokens > 300 && prepB.estimate.brief.outputTokens === Math.round(800 * 0.78), "input from the real prompt, output 800 times the low effort factor");
      const withoutBrief = plugin.withRunChoice(prepB, "brief", { provider: "codex-cli", model: "", effort: "high" });
      assert.equal(withoutBrief.estimate.brief.outputTokens, Math.round(800 * 1.3), "the brief model picker changes the estimate");
      const totals = { ...plugin.data.usageTotals };
      const recB = await plugin.runCliImport(prepB);
      assert.equal(s.calls().length - n0, prepB.estimate.calls, "the estimate counted the brief call");
      const briefCall = s.calls().slice(n0).find((c) => c.stdin.includes("[후보 문장]"));
      assert.ok(briefCall, "one brief call");
      assert.equal(briefCall.argv[briefCall.argv.indexOf("--model") + 1], "haiku", "the brief task's model");
      assert.match(briefCall.stdin, /\n\[00:45\] \(슬라이드 \d+\) [^\n]*시험에 꼭 나옵니다\n/, "the candidate with the sentence before it, its time and slide");
      const b = files.get("Alt2Obsidian/CSED311/Briefs/Lec8 Coherence brief.md");
      assert.match(b, /^ai_part: \{status: "ok", model: "claude-haiku-5-5", input: \d+, output: \d+\}$/m);
      assert.match(b, /^ai_hash: "[0-9a-f]{8}"$/m);
      assert.match(b, /^one_line: "캐시와 캐시 일관성을 다루는 강의다"$/m);
      assert.match(b, /\n## 강조점\n- \[00:4\d\] (슬라이드 \d+: )?강조점 1: /);
      assert.match(b, /\n## 강의 중 질문\n- \[\d\d:\d\d\] Q\. 캐시는 왜 빠른가\? A\. /);
      assert.match(b, /\n## 헷갈리기 쉬운 점\n- 캐시 일관성과/);
      assert.ok(!files.get(recB.path).includes("[후보 문장]") && !/alt2obs_usage: [^\n]*calls: (\d+)/.exec(files.get(recB.path))[1].includes("x"), "the note's usage is the note's");
      assert.equal(/alt2obs_usage: \{[^}]*calls: (\d+)/.exec(files.get(recB.path))[1], String(prepB.estimate.calls - 1), "alt2obs_usage counts the note's calls, not the brief's");
      assert.equal(plugin.data.usageTotals.calls, totals.calls + prepB.estimate.calls, "the plugin totals count the brief call");
      assert.match(files.get("Alt2Obsidian/CSED311/Briefs/CSED311 subject brief.md"), /- Lec8 Coherence \(2026-04-21, 슬라이드 8장\): 캐시와 캐시 일관성을 다루는 강의다/, "one_line in the subject brief");
      // Re-import: every slide unchanged, the AI input the same: no call, the brief untouched.
      const again = await plugin.prepareCliImport("", plugin.previewFromBundle(briefBundle()), "CSED311");
      assert.equal(again.brief.state, "unchanged");
      assert.equal(again.estimate.brief, undefined);
      const n1 = s.calls().length;
      await plugin.runCliImport(again, { onConfirmUpdate: async () => true });
      assert.ok(!s.calls().slice(n1).some((c) => c.stdin.includes("[후보 문장]")), "no brief call");
      // The overview changed (the fake numbers its calls): the script part is written again, the AI part carried as it was.
      const aiPart = (t) => [/^ai_hash: .*$/m.exec(t)[0], /^ai_part: .*$/m.exec(t)[0], /^one_line: .*$/m.exec(t)[0], t.slice(t.indexOf("## 강조점"))];
      assert.deepEqual(aiPart(files.get("Alt2Obsidian/CSED311/Briefs/Lec8 Coherence brief.md")), aiPart(b), "the AI part stays");
      // The brief call fails: the import still succeeds, the script part is written with ai_part failed and one warning.
      process.env.FAKE_CLI_MODE = "brieffail";
      const warnings = [];
      const failing = await plugin.prepareCliImport("", plugin.previewFromBundle({ ...briefBundle(), sourceId: "local-brief-2", title: "Lec9 Fail" }), "CSED311");
      const recF = await quietWarn(() => plugin.runCliImport(failing, { onWarning: (w) => warnings.push(w) }));
      assert.ok(files.has(recF.path), "the import succeeded");
      const fb = files.get("Alt2Obsidian/CSED311/Briefs/Lec9 Fail brief.md");
      assert.match(fb, /^ai_part: \{status: "failed"\}$/m);
      assert.ok(!/## 강조점/.test(fb) && /## 슬라이드 지도/.test(fb), "the script part only");
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /챗봇 브리프의 강조점을 만들지 못해 스크립트 부분만 썼습니다/);
      // Its next import tries the AI part again (a failed part is not reused).
      process.env.FAKE_CLI_MODE = "ok";
      const retry = await plugin.prepareCliImport("", plugin.previewFromBundle({ ...briefBundle(), sourceId: "local-brief-2", title: "Lec9 Fail" }), "CSED311");
      assert.equal(retry.brief.state, "call");
      await plugin.runCliImport(retry, { onConfirmUpdate: async () => true });
      assert.match(files.get("Alt2Obsidian/CSED311/Briefs/Lec9 Fail brief.md"), /^ai_part: \{status: "ok"/m);
      // Dataview's own inline query prefix ("js:") and Templater commands are made safe in the AI part: on import and from the panel.
      {
        const zw = String.fromCharCode(0x200b);
        const hadPlugins = Object.prototype.hasOwnProperty.call(plugin.app, "plugins") ? plugin.app.plugins : undefined;
        plugin.app.plugins = { plugins: { dataview: { settings: { inlineQueryPrefix: "js:" } } } };
        process.env.FAKE_CLI_MODE = "briefquery";
        const queryImport = await plugin.prepareCliImport("", plugin.previewFromBundle({ ...briefBundle(), sourceId: "local-brief-q", title: "Lec11 Query" }), "CSED311");
        const recQ = await plugin.runCliImport(queryImport);
        const qPath = "Alt2Obsidian/CSED311/Briefs/Lec11 Query brief.md";
        const pitfall = `- \`${zw}js: dv.pages().length\` 와 <${zw}% tp.file.title %> 를 헷갈린다`;
        assert.ok(files.get(qPath).includes(pitfall), "import: Dataview's prefix and <% broken");
        files.delete(qPath);
        await plugin.buildChatBrief(recQ.path, false, true);
        assert.ok(files.get(qPath).includes(pitfall), "the panel's 강조점까지 만들기 too");
        process.env.FAKE_CLI_MODE = "ok";
        if (hadPlugins === undefined) delete plugin.app.plugins;
        else plugin.app.plugins = hadPlugins;
        files.delete(qPath);
        files.delete(recQ.path);
      }
      // "스크립트만": no call, the script part.
      plugin.data.settings.briefMode = "script";
      const scriptOnly = await plugin.prepareCliImport("", plugin.previewFromBundle({ ...briefBundle(), sourceId: "local-brief-3", title: "Lec10 Script" }), "CSED311");
      assert.equal(scriptOnly.brief.state, "script");
      const n2 = s.calls().length;
      await plugin.runCliImport(scriptOnly);
      assert.equal(s.calls().length - n2, scriptOnly.estimate.calls);
      assert.match(files.get("Alt2Obsidian/CSED311/Briefs/Lec10 Script brief.md"), /^ai_part: \{status: "none"\}$/m);
      plugin.data.settings.briefMode = "ai";
      // "모든 강의 브리프 만들기" (spec 4.6): a missing brief is made (with the AI part), an edited one skipped,
      // a current brief without its AI part (Lec10, made by "스크립트만") gets one with 강조점 포함 only.
      const lec8Brief = "Alt2Obsidian/CSED311/Briefs/Lec8 Coherence brief.md";
      const lec10Brief = "Alt2Obsidian/CSED311/Briefs/Lec10 Script brief.md";
      files.delete(lec8Brief);
      const failPath = "Alt2Obsidian/CSED311/Briefs/Lec9 Fail brief.md";
      files.set(failPath, files.get(failPath) + "\n내가 고친 줄\n");
      const allPlan = await plugin.planAllBriefs();
      const lec8 = allPlan.todo.find((t) => t.notePath.endsWith("Lec8 Coherence.md"));
      assert.deepEqual(lec8 && lec8.hasTranscript, true, "the lecture without a brief, with its cached transcript");
      assert.ok(allPlan.edited.some((p) => p.endsWith("Lec9 Fail.md")), "the edited brief is counted to skip");
      assert.deepEqual(allPlan.aiOnly.map((p) => p.split("/").pop()), ["Lec10 Script.md"], "the current brief without its AI part, with a cached transcript");
      assert.ok(!allPlan.todo.some((t) => t.notePath.endsWith("Lec10 Script.md")), "it is not built again by 스크립트만");
      assert.ok(allPlan.aiEstimate && allPlan.aiEstimate.calls >= 2, "its call is in the estimate");
      const lec10Before = files.get(lec10Brief);
      const n2b = s.calls().length;
      const scriptRun = await plugin.buildAllBriefs({ ...allPlan, todo: [] }, false, { signal: new AbortController().signal, onProgress: () => {} });
      assert.deepEqual([scriptRun.made, scriptRun.skipped, s.calls().length - n2b, files.get(lec10Brief)], [0, 0, 0, lec10Before], "스크립트만: nothing for a current brief");
      const progress = [];
      const n3 = s.calls().length;
      const built = await plugin.buildAllBriefs(allPlan, true, { signal: new AbortController().signal, onProgress: (d, t) => progress.push(`${d}/${t}`) });
      const total = allPlan.todo.length + allPlan.aiOnly.length;
      assert.equal(built.made + built.failed, total);
      assert.deepEqual([built.scriptOnly, built.skipped, built.edited], [0, 0, allPlan.edited.length], "the edited briefs have their own count");
      assert.equal(s.calls().length - n3, allPlan.aiEstimate.calls, "one call per lecture with candidates");
      assert.match(files.get(lec8Brief), /^ai_part: \{status: "ok"/m);
      assert.match(files.get(lec10Brief), /^ai_part: \{status: "ok"/m, "강조점 포함 made the AI part of the current brief");
      assert.match(files.get(failPath), /내가 고친 줄/, "the edited brief is left alone");
      assert.equal(progress[progress.length - 1], `${total}/${total}`);
      // The AI part fails: the script part is still written (스크립트만 씀 (강조점 실패), not 실패), and the next 강조점 포함 offers it again.
      files.delete(lec8Brief);
      process.env.FAKE_CLI_MODE = "brieffail";
      const failRun = await quietWarn(async () => plugin.buildAllBriefs(await plugin.planAllBriefs(), true, { signal: new AbortController().signal, onProgress: () => {} }));
      process.env.FAKE_CLI_MODE = "ok";
      assert.deepEqual([failRun.scriptOnly, failRun.failed], [1, 0]);
      assert.match(files.get(lec8Brief), /^ai_part: \{status: "failed"\}$/m);
      const retryPlan = await plugin.planAllBriefs();
      assert.ok(retryPlan.aiOnly.some((p) => p.endsWith("Lec8 Coherence.md")), "a current brief whose AI part failed is offered again");
      await plugin.buildAllBriefs(retryPlan, true, { signal: new AbortController().signal, onProgress: () => {} });
      assert.match(files.get(lec8Brief), /^ai_part: \{status: "ok"/m);
      const stopped = new AbortController();
      stopped.abort();
      assert.equal((await plugin.buildAllBriefs(allPlan, false, { signal: stopped.signal, onProgress: () => {} })).cancelled, true, "cancel stops between lectures");
      // The panel's 강조점까지 만들기: its estimate, then the build with the AI part.
      files.delete("Alt2Obsidian/CSED311/Briefs/Lec8 Coherence brief.md");
      assert.ok((await plugin.briefAiEstimate("Alt2Obsidian/CSED311/Lectures/Lec8 Coherence.md")) > 500);
      await plugin.buildChatBrief("Alt2Obsidian/CSED311/Lectures/Lec8 Coherence.md", false, true);
      assert.match(files.get("Alt2Obsidian/CSED311/Briefs/Lec8 Coherence brief.md"), /^ai_part: \{status: "ok"/m);
      assert.equal(await plugin.briefAiEstimate(recB.path.replace("Lec8 Coherence", "nowhere")), null);
      // An import's brief step reads no transcript but the one its estimate planned with (none here),
      // though Lec8's is in the cache: no call the estimate and the cap did not count.
      files.delete(lec8Brief);
      const n4 = s.calls().length;
      await plugin.writeBriefAfterImport(recB.path, { task: plugin.data.settings.tasks.brief, transcript: null });
      assert.equal(s.calls().length, n4, "no brief call");
      assert.match(files.get(lec8Brief), /^ai_part: \{status: "none"\}$/m, "the script part only");
      // An unexpected error in the brief estimate never stops the prepare step: the script part only, and no brief call at the run.
      const realFiles = plugin.briefFiles;
      plugin.briefFiles = () => ({
        ...realFiles.call(plugin),
        read: async (p) => {
          if (p.includes("/Briefs/")) throw new Error("brief disk gone");
          return realFiles.call(plugin).read(p);
        },
      });
      const odd = await quietWarn(() => plugin.prepareCliImport("", plugin.previewFromBundle({ ...briefBundle(), sourceId: "local-brief-4", title: "Lec11 Estimate" }), "CSED311"));
      plugin.briefFiles = realFiles;
      assert.deepEqual([odd.brief.state, odd.estimate.brief], ["script", undefined]);
      const n5 = s.calls().length;
      await plugin.runCliImport(odd);
      assert.equal(s.calls().length - n5, odd.estimate.calls, "the estimated calls only");
      assert.ok(!s.calls().slice(n5).some((c) => c.stdin.includes("[후보 문장]")), "no brief call");
      assert.match(files.get("Alt2Obsidian/CSED311/Briefs/Lec11 Estimate brief.md"), /^ai_part: \{status: "none"\}$/m);
      // Leave the vault and the transcript cache as the tests below expect them.
      for (const k of [...files.keys()]) if (/Lec(8 Coherence|9 Fail|10 Script|11 Estimate)/.test(k)) files.delete(k);
      for (const f of readdirSync(cacheRoot, { recursive: true })) if (/local-brief/.test(String(f))) rmSync(join(cacheRoot, String(f)), { force: true });
      console.log("PASS: brief AI part on import: candidates from the transcript, one call of the brief task counted in the estimate (row and model picker), sections and one_line written, usage in the totals not in the note; unchanged input reused; a failed call leaves the script part and one warning and is tried again; script mode makes no call; 모든 강의 브리프 만들기 builds missing briefs, with 강조점 포함 also the AI part of current briefs without one, counts edited ones and a failed AI part (script part written) on their own; the panel's 강조점까지 만들기; an import makes no brief call its estimate did not plan (no other transcript, none after the estimate failed and fell back to the script part)");
    }

    // Opening the lecture PDF opens the Synced Viewer for the pair (setting on by default).
    {
      const pdfPath = rec.path.replace(/\.md$/, ".pdf");
      const leaves = [];
      let revealed = null;
      const leaf = (viewType, file = null) => {
        const l = {
          view: { getViewType: () => viewType, file },
          detached: false,
          state: null,
          async setViewState(st) {
            l.state = st;
            l.view = { getViewType: () => st.type };
          },
          detach() {
            l.detached = true;
          },
          async openFile(f) {
            l.view = { getViewType: () => "pdf", file: f };
            await plugin.onPdfOpened(f);
          },
        };
        leaves.push(l);
        return l;
      };
      let active = null;
      const ws = plugin.app.workspace;
      Object.assign(ws, {
        getMostRecentLeaf: () => active,
        getLeavesOfType: (t) => leaves.filter((l) => !l.detached && l.view.getViewType() === t),
        getLeaf: () => (active = leaf("empty")),
        revealLeaf: (l) => (revealed = l),
      });
      const pdf = Object.assign(new TFile(), { path: pdfPath, extension: "pdf" });
      assert.equal(plugin.data.settings.openPdfInViewer, true, "on by default");
      // A lecture PDF opened in a tab: that tab becomes the viewer.
      active = leaf("pdf", pdf);
      await plugin.onPdfOpened(pdf);
      assert.deepEqual(active.state, { type: VIEW_TYPE_SYNCED_VIEWER, active: true, state: { mdPath: rec.path, pdfPath, replacesPdf: true } }, "the PDF step is kept out of the tab history");
      // "PDF만 보기": a plain PDF tab that is not turned back into the viewer.
      await plugin.openNativePdf(pdfPath);
      assert.equal(active.view.getViewType(), "pdf", "the PDF-only tab stays a PDF (no loop)");
      assert.equal(active.state, null);
      // Another lecture PDF opened in that tab is still redirected.
      const otherPdf = Object.assign(new TFile(), { path: "Alt2Obsidian/CSED311/Lectures/Lec7 Caches.pdf" });
      assert.ok(files.has(otherPdf.path) && files.has("Alt2Obsidian/CSED311/Lectures/Lec7 Caches.md"));
      await active.openFile(otherPdf);
      assert.deepEqual(active.state?.state, { mdPath: "Alt2Obsidian/CSED311/Lectures/Lec7 Caches.md", pdfPath: otherPdf.path, replacesPdf: true });
      // A PDF of no lecture note opens as usual.
      files.set("Alt2Obsidian/misc/paper.pdf", "<binary>");
      active = leaf("pdf", Object.assign(new TFile(), { path: "Alt2Obsidian/misc/paper.pdf" }));
      await plugin.onPdfOpened(active.view.file);
      assert.equal(active.state, null, "any other PDF stays a PDF");
      // The pair is already open in a viewer: that tab is shown and the new PDF tab closed.
      const viewerLeaf = leaf("x");
      const viewer = new SyncedViewerView(viewerLeaf);
      viewer.mdPath = rec.path;
      viewer.pdfPath = pdfPath;
      viewerLeaf.view = viewer;
      viewer.getViewType = () => VIEW_TYPE_SYNCED_VIEWER;
      active = leaf("pdf", pdf);
      await plugin.onPdfOpened(pdf);
      assert.equal(active.detached, true, "a tab opened just for this PDF is closed");
      assert.equal(revealed, viewerLeaf);
      // The PDF replaced a note in the user's tab: that tab goes back to the note, it is not closed.
      revealed = null;
      active = leaf("pdf", pdf);
      const prevNote = Object.assign(new TFile(), { path: rec.path });
      active.history = {
        backHistory: [{ state: { type: "markdown", state: { file: rec.path } } }],
        back: async () => {
          active.history.backHistory.pop();
          active.view = { getViewType: () => "markdown", file: prevNote };
          active.wentBack = true;
        },
      };
      await plugin.onPdfOpened(pdf);
      assert.deepEqual([active.detached, active.wentBack, active.view.getViewType()], [false, true, "markdown"], "the tab and its history are kept");
      assert.equal(revealed, viewerLeaf);
      // Turning the setting on later leaves the PDF tabs already open as they are.
      const openBefore = leaf("pdf", pdf);
      plugin.keepOpenPdfTabsPlain();
      active = openBefore;
      await plugin.onPdfOpened(pdf);
      assert.deepEqual([openBefore.state, openBefore.detached], [null, false], "a PDF tab open when the redirect started stays a PDF");
      // Setting off: nothing changes.
      plugin.data.settings.openPdfInViewer = false;
      active = leaf("pdf", pdf);
      await plugin.onPdfOpened(pdf);
      assert.deepEqual([active.state, active.detached], [null, false]);
      plugin.data.settings.openPdfInViewer = true;
      files.delete("Alt2Obsidian/misc/paper.pdf");
      console.log("PASS: opening a lecture PDF opens the Synced Viewer (reusing an open one), PDF-only tabs and other PDFs stay PDFs, setting off does nothing");
    }

    // Note verification of a user note against this lecture (spec 4.6).
    {
      plugin.data.settings.tasks.verification = { provider: "claude-cli", model: "sonnet", effort: "medium" };
      const src = "노션/7강 정리.md";
      const mine = "# 7강 정리\n- slide 3 cache topic 3 details 23757 (거짓)\n- cache topic 5 details 39595\n- 양자 얽힘은 이 강의와 무관하다\n\n## 내 생각\n- cache topic 6 details 47514 잡음\n";
      files.set(src, mine);
      assert.ok(plugin.verifySourceFiles().includes(src));
      assert.ok(!plugin.verifySourceFiles().includes(rec.path), "lecture notes are targets, not sources");
      assert.ok(plugin.verifyTargets().some((t) => t.path === rec.path));
      files.set("Alt2Obsidian/CSED311/Lectures/Upper.PDF", "<binary>");
      assert.equal(plugin.siblingPdf("Alt2Obsidian/CSED311/Lectures/Upper.md").path, "Alt2Obsidian/CSED311/Lectures/Upper.PDF", "a .PDF sibling is found");
      files.delete("Alt2Obsidian/CSED311/Lectures/Upper.PDF");
      await assert.rejects(plugin.prepareVerification({ targetPath: rec.path, markdown: local, source: "x", sourcePath: rec.path }), /고를 수 없습니다/);
      const n0 = s.calls().length;
      const pv = await plugin.prepareVerification({ targetPath: rec.path, markdown: mine, source: `[[노션/7강 정리]]`, sourcePath: src });
      assert.equal(s.calls().length, n0, "prepare spends no tokens");
      assert.equal(pv.outPath, "Alt2Obsidian/CSED311/Verification/Lec7 Caches (2026-04-21) verification.md");
      assert.equal(pv.estimate.claims, 4);
      assert.equal(pv.estimate.unmatched, 0);
      assert.equal(pv.estimate.contextEvidence, 1, "the off-topic claim is judged with its neighbours' slides");
      assert.ok(pv.plan.hasTranscript, "the cached timestamped transcript and alt_alignment are used");
      const totalsBefore = { ...plugin.data.usageTotals };
      const vr = await plugin.runVerification(pv);
      assert.equal(s.calls().length - n0, pv.estimate.calls, "estimated call count");
      assert.equal(vr.path, pv.outPath);
      assert.equal(files.get(src), mine, "the checked note is never modified");
      assert.equal(vr.counts["틀림"], 1);
      assert.equal(vr.counts["전사 불확실"], 1);
      assert.equal(vr.counts["맞음"], 2);
      const out = files.get(pv.outPath);
      assert.match(out, /verified_source: "\[\[노션\/7강 정리\]\]"/);
      assert.match(out, /\[\[Alt2Obsidian\/CSED311\/Lectures\/Lec7 Caches \(2026-04-21\)#📚 슬라이드 3\|Lec7 Caches \(2026-04-21\) · 슬라이드 3\]\]/, "path-qualified slide link with alias");
      assert.match(out, /근거: .*\[\d\d:\d\d\] \(슬라이드 \d\)/);
      assert.equal(plugin.data.usageTotals.lectures, totalsBefore.lectures, "a verification is not counted as a lecture");
      assert.ok(plugin.data.usageTotals.calls > totalsBefore.calls);
      // Re-run: the user's section below the block is kept.
      files.set(pv.outPath, out.replace("## 내 메모\n", "## 내 메모\n다시 볼 것\n"));
      await plugin.runVerification(await plugin.prepareVerification({ targetPath: rec.path, markdown: mine, source: `[[노션/7강 정리]]`, sourcePath: src }));
      assert.ok(files.get(pv.outPath).includes("다시 볼 것"));
      // Another model for this verification only (the panel's picker).
      const saved = JSON.stringify(plugin.data.settings.tasks.verification);
      const base = await plugin.prepareVerification({ targetPath: rec.path, markdown: mine, source: `[[노션/7강 정리]]`, sourcePath: src });
      assert.deepEqual(base.task, plugin.data.settings.tasks.verification, "the saved model by default");
      const pvOpus = plugin.withVerifyChoice(base, { provider: "claude-cli", model: "claude-opus-5-5", effort: "low" });
      assert.ok(pvOpus.estimate.outputTokens < base.estimate.outputTokens, "low effort: less output expected");
      const n1 = s.calls().length;
      let ran = "";
      await plugin.runVerification(pvOpus, { onModel: (m) => (ran = m) });
      const vcalls = s.calls().slice(n1);
      assert.ok(vcalls.length > 0 && vcalls.every((c) => c.argv[c.argv.indexOf("--model") + 1] === "claude-opus-5-5"), "the chosen model judges");
      assert.equal(ran, "claude-opus-5-5");
      assert.match(files.get(pv.outPath), /alt2obs_usage: \{provider: "Claude CLI claude-opus-5-5", model: "claude-opus-5-5", effort: "low", /);
      assert.equal(JSON.stringify(plugin.data.settings.tasks.verification), saved, "the setting is unchanged");
      // Nothing judged (usage limit): the previous result note stays as it is.
      const kept = files.get(pv.outPath);
      process.env.FAKE_CLI_MODE = "limit";
      await assert.rejects(plugin.runVerification(await plugin.prepareVerification({ targetPath: rec.path, markdown: mine, source: "x", sourcePath: src })), /하나도 판정하지 못해/);
      process.env.FAKE_CLI_MODE = "ok";
      assert.equal(files.get(pv.outPath), kept);
      files.delete(src);
      console.log("PASS: verification: sources and targets, estimate without tokens, Verification/<lecture> verification.md written, source untouched, re-run keeps the user's section");
    }

    // Another Alt local note with the URL note's title: offered as a link, linked on confirmation.
    const st = plugin.localNoteStatus({ id: "local-2", title: "Lec7 Caches", lectureDate: "2026-04-21" }, vault);
    assert.equal(st.kind, "link");
    assert.deepEqual(st.candidates.map((c) => c.path), [urlNotePath]);
    const beforeLink = files.get(urlNotePath);
    await plugin.linkLocalNote(urlNotePath, "local-2");
    const linked = files.get(urlNotePath);
    assert.equal(linked.replace('alt_local_id: "local-2"\n', ""), beforeLink, "only alt_local_id added");
    const pv2 = plugin.previewFromBundle(bundle("local-2"));
    assert.equal(plugin.resolveNotePath(pv2, "CSED311"), urlNotePath, "the linked note is updated from now on");
    // With the alignment check on, uncertain spans cost one more (small) call.
    plugin.data.settings.tasks.alignment = { provider: "claude-cli", model: "haiku", effort: "low" };
    const prep2 = await plugin.prepareCliImport("", pv2, "CSED311");
    const low = prep2.alignment.lowSpans.length;
    const n0 = s.calls().length;
    const rec2 = await plugin.runCliImport(prep2, { onConfirmUpdate: async () => true });
    assert.equal(s.calls().length - n0, prep2.estimate.calls, "estimate includes the check call");
    assert.equal(low > 0 ? 1 : 0, s.calls().slice(n0).filter((c) => c.stdin.includes("current guess")).length);
    const updated = files.get(rec2.path);
    assert.match(updated, /alt_id: "note-7"/, "the public id is kept");
    assert.equal((updated.match(/^alt_id:/gm) ?? []).length, 1, "one alt_id line");
    assert.equal((updated.match(/^alt_local_id:/gm) ?? []).length, 1, "one alt_local_id line");
    assert.match(updated, /alt_local_id: "local-2"/);
    assert.ok(updated.includes("내 메모 유지"), "memo kept");
    plugin.data.settings.tasks.alignment = { provider: "none", model: "", effort: "" };
    // A URL re-import of the linked note keeps its local identity and alignment.
    const beforeUrl = files.get(urlNotePath);
    const alignLine = beforeUrl.match(/^alt_alignment: .*$/m)[0];
    const urlPrep = await plugin.prepareCliImport("https://altalt.io/note/x", preview(), "CSED311");
    const urlRec = await plugin.runCliImport(urlPrep, { onConfirmUpdate: async () => true });
    const afterUrl = files.get(urlRec.path);
    assert.equal(urlRec.path, urlNotePath);
    assert.match(afterUrl, /^alt_id: "note-7"$/m);
    assert.match(afterUrl, /^alt_local_id: "local-2"$/m, "local id kept");
    assert.ok(afterUrl.includes(alignLine), "alignment kept");

    // Sidebar change count on the linked note: the textless slide was hashed
    // with the public id at the URL import; compared by position, it is unchanged.
    const pdfDir = mkdtempSync(join(tmpdir(), "alt-to-obs-pdf-test-"));
    const pdfFile = join(pdfDir, "deck.pdf");
    writeFileSync(pdfFile, "%PDF stub");
    assert.equal(await plugin.slideChanges(urlNotePath, pdfFile, "local-2"), 0, "textless slide not counted as changed");
    assert.equal(await plugin.localPdfPageCount(pdfFile), TEXTS.length);
    rmSync(pdfDir, { recursive: true, force: true });

    // Transcript cache pruning: ids no longer in the vault go, recent files and kept ids stay.
    const cacheDir = join(cacheRoot, String(readdirSync(cacheRoot)[0]), "transcripts");
    const oldTime = (Date.now() - 2 * 3600 * 1000) / 1000;
    writeFileSync(join(cacheDir, "gone-id.json"), "{}");
    utimesSync(join(cacheDir, "gone-id.json"), oldTime, oldTime);
    utimesSync(join(cacheDir, "local-1.json"), oldTime, oldTime);
    writeFileSync(join(cacheDir, "recent-id.json"), "{}");
    assert.equal(await plugin.pruneTranscriptCache(), 1);
    assert.deepEqual(readdirSync(cacheDir).sort(), ["local-1.json", "local-2.json", "recent-id.json"]);
    assert.equal(statSync(join(cacheDir, "local-1.json")).mode & 0o777, 0o600);
    console.log("PASS: URL re-import keeps alt_local_id and alt_alignment; transcript cache lives outside the vault (0600) and is pruned");

    console.log(`PASS: link offer and confirmed link keep the note and its public id; the optional alignment check (${low} uncertain spans) is estimated and run once`);
  }

  // Lectures without slides (spec 4.10): kind, no silent fallback, the
  // summary note and its re-import, verification against the transcript,
  // a PDF attached from the vault (the note becomes a slide note, the memo
  // kept) and from disk.
  {
    process.env.FAKE_CLI_MODE = "ok";
    plugin.data.settings.generation.onlyChangedSlides = true;
    const enc = (t) => new TextEncoder().encode(t).buffer;
    const bytes = (b) => Array.from(new Uint8Array(b));
    // 30 minutes, three topics of ten minutes, a segment every 6 s.
    const talk = [];
    for (let t = 0, i = 0; t < 30 * 60000; t += 6000, i++) {
      const topic = t < 10 * 60000 ? "cache line tag" : t < 20 * 60000 ? "write back policy" : "coherence protocol snooping";
      talk.push({ startMs: t, endMs: t + 4800, text: `음 오늘은 ${topic} 설명 ${i}번입니다.`, speaker: "" });
    }
    const noSlides = (id) => ({ sourceId: id, sourceKind: "alt-local", title: "L9", lectureDate: "2026-09-30", folderPath: ["CSED423: 컴파일러설계"], pdf: null, pdfPath: null, slideTexts: null, transcript: talk, warnings: [] });
    const pv = plugin.previewFromBundle(noSlides("local-9"));
    const notePath = plugin.notePathForLocal({ id: "local-9", title: "L9", lectureDate: "2026-09-30" }, "CSED423");
    assert.equal(notePath, "Alt2Obsidian/CSED423/Lectures/L9.md");
    assert.equal(plugin.lectureKindFor({ altType: "note", hasSlides: false, hasTranscript: true, notePath }), "transcript");
    assert.equal(plugin.lectureKindFor({ altType: "slide", hasSlides: false, hasTranscript: true, notePath }), "slides-missing");
    assert.equal(plugin.lectureKindFor({ altType: "slide", hasSlides: true, hasTranscript: true, notePath }), "slides");
    const n0 = s.calls().length;
    await assert.rejects(plugin.prepareCliImport("", pv, "CSED423"), (e) => e.name === "MissingPdfError" && e.notePath === notePath && e.hasTranscript === true, "no silent fallback without a PDF");
    const prep = await plugin.prepareCliImport("", pv, "CSED423", undefined, { withoutPdf: "summary" });
    assert.equal(s.calls().length, n0, "prepare spends no tokens");
    assert.equal(prep.plan, null);
    assert.equal(prep.pdfSource, null);
    assert.deepEqual(prep.transcriptPlan.sections.map((x) => Math.round(x.startMs / 60000)), [0, 10, 20], "cut where the topic changes");
    assert.equal(prep.estimate.calls, 3);
    const steps = [];
    const rec = await plugin.runCliImport(prep, { onStep: (st) => steps.push(st) });
    assert.deepEqual(steps, ["commentary", "overview", "concepts", "save"]);
    assert.equal(s.calls().length - n0, prep.estimate.calls, "estimated call count");
    const note = files.get(rec.path);
    assert.equal(rec.path, notePath);
    assert.match(note, /^alt_kind: "transcript"$/m);
    assert.match(note, /^alt_local_id: "local-9"$/m);
    assert.ok(!/alt_alignment|slide_count/.test(note), "no alignment, no slides");
    assert.match(note, /\n## ⏱ 구간 1 \[00:00~09:5\d\]\n\n<!-- alt2obs:section:1 hash:[0-9a-f]{8} start -->/);
    assert.match(note, /alt2obs_usage: \{provider: "Claude CLI sonnet", model: "claude-sonnet-5-5"/);
    assert.ok(files.has("Alt2Obsidian/CSED423/Concepts/캐시.md"), "concepts from the section gists");
    assert.equal(rec.pdfPath, undefined);
    assert.ok(!files.has("Alt2Obsidian/CSED423/Lectures/L9.pdf"));
    assert.equal(plugin.vaultLectureNotes().find((v) => v.path === notePath).kind, "transcript");
    // Its brief: kind transcript, a section map with the heading times.
    const summaryBrief = files.get(notePath.replace("/Lectures/", "/Briefs/").replace(/\.md$/, " brief.md"));
    assert.match(summaryBrief, /^kind: "transcript"$/m);
    assert.match(summaryBrief, /\n## 구간 지도\n- 구간 1 \[00:00~09:5\d\] 구간 1의 요지다\n/);
    // The panel's chips in a summary note (spec 5.5): a section or a time goes to the section's heading.
    {
      const opened = [];
      const ws = plugin.app.workspace;
      Object.assign(ws, { openLinkText: async (t) => void opened.push(t), getLeavesOfType: () => [] });
      const lec = await plugin.chatLecture(notePath);
      assert.equal(lec.kind, "transcript");
      // The panel's focus in a summary note (spec 9): a section's summary, memo and the transcript of its heading's range.
      const clock = (t) => t.split(":").reduce((a, x) => a * 60 + Number(x), 0) * 1000;
      const heads = [...files.get(notePath).matchAll(/^## ⏱ 구간 (\d+) \[([\d:]+)~([\d:]+)\]$/gm)].map((x) => ({ num: +x[1], startMs: clock(x[2]), endMs: clock(x[3]) }));
      assert.equal(lec.sectionCount, heads.length);
      assert.equal(lec.lengthMs, heads[heads.length - 1].endMs, "its length: the last section's end");
      const sec = await plugin.chatMaterial(lec, 2);
      assert.deepEqual(sec.spans, [{ slide: 2, startMs: heads[1].startMs, endMs: heads[1].endMs, low: false }]);
      assert.ok(sec.commentary && !/alt2obs/.test(sec.commentary), "the section's summary without its meta and markers");
      assert.deepEqual([sec.slideText, sec.image], ["", null]);
      assert.ok(sec.segments.length > 0 && sec.segments.every((x) => x.startMs >= heads[1].startMs && x.startMs < heads[1].endMs), "the transcript of the range");
      await plugin.gotoSection(lec, 2);
      await plugin.gotoTime(lec, 30_000);
      await plugin.gotoSlide({ ...lec, kind: "slides" }, 3);
      assert.match(opened[0], new RegExp(`^${notePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}#⏱ 구간 2 \\d{2} \\d{2} \\d{2} \\d{2}$`), "the section's heading, as Obsidian links it");
      assert.match(opened[1], /#⏱ 구간 1 00 00 /, "a time: the section that holds it");
      assert.ok(opened[2].endsWith("#📚 슬라이드 3"), "no viewer: the slide's heading");
      // A slide lecture without its PDF (no viewer): a time goes to the heading of the slide aligned to it.
      const bare = "Alt2Obsidian/CSED423/Lectures/L10 Bare.md";
      files.set(bare, '---\nalt_alignment: "1:0-20 2:20-40 3:45-60"\n---\n# L10 Bare\n\n## 📚 슬라이드 1\n\n## 📚 슬라이드 2\n\n## 📚 슬라이드 3\n');
      const bareLec = { ...lec, notePath: bare, kind: "slides", pdfPath: null };
      for (const ms of [30_000, 42_000, 600_000]) await plugin.gotoTime(bareLec, ms);
      assert.deepEqual(opened.slice(3), [`${bare}#📚 슬라이드 2`, `${bare}#📚 슬라이드 2`, `${bare}#📚 슬라이드 3`], "the span that holds the time, else the last one that started before it");
      files.set(bare, "---\nalt_kind: slides\n---\n# L10 Bare\n");
      const noticesBefore = notices.length;
      await plugin.gotoTime(bareLec, 30_000);
      assert.equal(opened.length, 6, "no alignment: nowhere to go");
      assert.deepEqual(notices.slice(noticesBefore), ["이 강의에는 슬라이드와 전사의 정렬이 없어 그 시각의 슬라이드를 찾지 못했습니다."], "said in a notice");
      files.delete(bare);
      delete ws.openLinkText;
      delete ws.getLeavesOfType;
    }
    // Re-import: every section unchanged (2 calls), the memo kept.
    files.set(notePath, note.replace(/(<!-- alt2obs:section:2 hash:[0-9a-f]{8} end -->\n\n> \[!note\] 내 메모\n> )/, "$1구간 2 메모"));
    const again = await plugin.prepareCliImport("", pv, "CSED423", undefined, { withoutPdf: "summary" });
    assert.deepEqual([again.estimate.sectionsReused, again.estimate.calls], [3, 2]);
    let confirmed = null;
    const n1 = s.calls().length;
    await plugin.runCliImport(again, { onConfirmUpdate: async (sum) => ((confirmed = sum), true) });
    assert.equal(s.calls().length - n1, 2);
    assert.equal(confirmed.unit, "section");
    assert.deepEqual([confirmed.slideDrifts.length, confirmed.slideDeletions.length], [0, 0]);
    assert.ok(files.get(notePath).includes("구간 2 메모"));
    console.log("PASS: a lecture without slides stops before any token unless the user chose 요약 노트; the summary note (3 calls, sections, concepts) and its re-import (2 calls, memo kept)");

    // A PDF put next to the summary note by hand (not attached, so not marked):
    // "요약 노트 다시 만들기" stays a summary import, and a plain import does not use it.
    files.set("Alt2Obsidian/CSED423/Lectures/L9.pdf", "<binary>");
    binaries.set("Alt2Obsidian/CSED423/Lectures/L9.pdf", enc("%PDF-1.7 stray"));
    const keepSummary = await plugin.prepareCliImport("", pv, "CSED423", undefined, { withoutPdf: "summary" });
    assert.deepEqual([keepSummary.plan, keepSummary.pdfSource, !!keepSummary.transcriptPlan], [null, null, true], "the user's choice: a summary note");
    await assert.rejects(plugin.prepareCliImport("", pv, "CSED423"), (e) => e.name === "MissingPdfError", "an unmarked PDF next to a summary note is not the slides");
    files.delete("Alt2Obsidian/CSED423/Lectures/L9.pdf");
    binaries.delete("Alt2Obsidian/CSED423/Lectures/L9.pdf");

    // Verification against the transcript sections (no PDF).
    const vsrc = "노트/L9 정리.md";
    files.set(vsrc, "# L9\n- write back policy를 설명했다\n- coherence protocol snooping은 다루지 않았다 (거짓)\n");
    const vprep = await plugin.prepareVerification({ targetPath: notePath, markdown: files.get(vsrc), source: "[[노트/L9 정리]]", sourcePath: vsrc });
    assert.equal(vprep.plan.unit, "section");
    assert.equal(vprep.plan.sections.length, 3);
    const vres = await plugin.runVerification(vprep);
    const vout = files.get(vprep.outPath);
    assert.match(vout, /\[\[Alt2Obsidian\/CSED423\/Lectures\/L9#⏱ 구간 \d \d\d \d\d \d\d \d\d\|L9 · 구간 \d\]\] \[\d\d:\d\d\]/, "links to the section heading and the time");
    assert.equal(vres.counts["틀림"], 1);
    files.delete(vsrc);
    console.log("PASS: verification of a summary note: transcript sections as evidence, links to 구간 headings with [mm:ss]");

    // Attach from the vault: a non-PDF is refused; a PDF is copied next to the note and the note marked.
    files.set("자료/readme.pdf", "<binary>");
    binaries.set("자료/readme.pdf", enc("hello"));
    await assert.rejects(plugin.attachPdf(notePath, { kind: "vault", path: "자료/readme.pdf" }), /PDF 파일이 아닙니다/);
    assert.ok(!files.has("Alt2Obsidian/CSED423/Lectures/L9.pdf"));
    const pdfBytes = enc("%PDF-1.7\nL9 slides");
    files.set("자료/compiler-L9.pdf", "<binary>");
    binaries.set("자료/compiler-L9.pdf", pdfBytes);
    const beforeAttach = files.get(notePath);
    const att = await plugin.attachPdf(notePath, { kind: "vault", path: "자료/compiler-L9.pdf" });
    assert.deepEqual(att, { pdfPath: "Alt2Obsidian/CSED423/Lectures/L9.pdf", replaced: false, marked: true });
    assert.deepEqual(bytes(binaries.get(att.pdfPath)), bytes(pdfBytes), "the picked PDF's bytes");
    assert.equal(files.get(notePath).replace('alt_pdf_source: "attached"\n', ""), beforeAttach, "one frontmatter line added, nothing else");
    assert.ok(files.has("자료/compiler-L9.pdf"), "the source stays where it was");
    assert.equal(plugin.lectureKindFor({ altType: "note", hasSlides: false, hasTranscript: true, notePath }), "attached");
    // The next import treats it as a slide lecture; the summary note becomes a slide note, nothing lost.
    const conv = await plugin.prepareCliImport("", pv, "CSED423");
    assert.equal(conv.pdfSource, "attached");
    assert.ok(conv.plan && !conv.transcriptPlan);
    assert.ok(conv.alignment, "the timestamped transcript is aligned to the attached slides");
    let convSummary = null;
    const convRec = await plugin.runCliImport(conv, { onConfirmUpdate: async (sum) => ((convSummary = sum), true) });
    const converted = files.get(notePath);
    const convFm = converted.slice(0, converted.indexOf("\n---\n", 4));
    assert.match(convFm, /\nalt_pdf_source: "attached"(\n|$)/);
    assert.match(convFm, /\nalt_alignment: "/);
    assert.ok(!/\nalt_kind:/.test(convFm), "no longer a summary note");
    assert.match(converted, /\n## 📚 슬라이드 2\n/);
    assert.ok(converted.includes("## 이전 노트 백업") && converted.includes("구간 2 메모"), "the old note and the memo kept");
    assert.ok(convSummary.notes.some((x) => x.includes("전사 구간 요약 노트를 슬라이드별 노트로")));
    assert.equal(convRec.pdfPath, "Alt2Obsidian/CSED423/Lectures/L9.pdf");
    assert.deepEqual(bytes(binaries.get(convRec.pdfPath)), bytes(pdfBytes), "still the attached PDF");
    assert.equal((await plugin.prepareCliImport("", pv, "CSED423")).pdfSource, "attached", "remembered for later imports");
    // Verification of the converted note compares with the slides (its old summary note sits in the backup).
    files.set(vsrc, "# L9\n- slide 3 cache topic 3 details 23757\n");
    const vconv = await plugin.prepareVerification({ targetPath: notePath, markdown: files.get(vsrc), source: "x", sourcePath: vsrc });
    assert.equal(vconv.plan.unit, "slide", "a slide note is checked against its slides");
    files.delete(vsrc);
    // Alt gets the slides later: the attached PDF still wins, the estimate says so,
    // and "Alt 슬라이드로 바꾸기" (only the frontmatter line goes) switches the next import to Alt's.
    const withAlt = plugin.previewFromBundle({ ...noSlides("local-9"), pdf: new ArrayBuffer(8), pdfPath: "/alt/L9.pdf" });
    const still = await plugin.prepareCliImport("", withAlt, "CSED423");
    assert.deepEqual([still.pdfSource, still.altPdfIgnored], ["attached", true]);
    assert.equal(plugin.lectureKindFor({ altType: "slide", hasSlides: true, hasTranscript: true, notePath }), "attached");
    const beforeSwitch = files.get(notePath);
    const sw = await plugin.useAltSlides(notePath);
    assert.equal(files.get(notePath), beforeSwitch.replace('alt_pdf_source: "attached"\n', ""), "only the mark is removed");
    assert.deepEqual(sw, { pdfPath: "Alt2Obsidian/CSED423/Lectures/L9.pdf", trashed: true, keptAt: null }, "the attached copy goes to the trash before Alt's PDF is written there");
    assert.ok(trashed.includes("Alt2Obsidian/CSED423/Lectures/L9.pdf") && files.has("자료/compiler-L9.pdf"), "the user's original stays");
    const switched = await plugin.prepareCliImport("", withAlt, "CSED423");
    assert.deepEqual([switched.pdfSource, switched.altPdfIgnored], ["alt", false], "the next import uses Alt's slides");
    assert.equal(plugin.lectureKindFor({ altType: "slide", hasSlides: true, hasTranscript: true, notePath }), "slides");
    // "첨부 해제": the attached PDF to the trash and the mark gone; the lecture has no slides again.
    await plugin.attachPdf(notePath, { kind: "disk", name: "again.pdf", data: pdfBytes });
    assert.match(files.get(notePath).slice(0, files.get(notePath).indexOf("\n---\n", 4)), /\nalt_pdf_source: "attached"(\n|$)/);
    await plugin.detachPdf(notePath);
    assert.ok(!files.has("Alt2Obsidian/CSED423/Lectures/L9.pdf") && trashed.filter((p) => p.endsWith("/L9.pdf")).length === 2, "the attached copy is trashed");
    const fmText = (t) => t.slice(0, t.indexOf("\n---\n", 4));
    assert.ok(!/alt_pdf_source/.test(fmText(files.get(notePath))), "the mark is gone from the frontmatter (the backed-up old note may still mention it)");
    assert.equal(plugin.lectureKindFor({ altType: "note", hasSlides: false, hasTranscript: true, notePath }), "transcript");
    await assert.rejects(plugin.prepareCliImport("", pv, "CSED423"), (e) => e.name === "MissingPdfError");
    // The user's own vault file already at <note>.pdf, attached in place (no copy): never trashed.
    const own = "Alt2Obsidian/CSED423/Lectures/L9.pdf";
    files.set(own, "<binary>");
    binaries.set(own, enc("%PDF-1.7 my own scan"));
    await plugin.attachPdf(notePath, { kind: "vault", path: own });
    assert.equal(await plugin.attachedPdfIsCopy(notePath), false, "no copy was made: not a plugin copy");
    const before = trashed.length;
    assert.deepEqual(await plugin.detachPdf(notePath), { pdfPath: own, trashed: false, keptAt: own }, "only the mark goes");
    assert.ok(files.has(own) && trashed.length === before, "the user's file stays where it is");
    // "Alt 슬라이드로 바꾸기" with the user's own file: renamed out of the way, never overwritten or trashed.
    await plugin.attachPdf(notePath, { kind: "vault", path: own });
    const kept = await plugin.useAltSlides(notePath);
    assert.deepEqual(kept, { pdfPath: own, trashed: false, keptAt: "Alt2Obsidian/CSED423/Lectures/L9 (첨부한 PDF).pdf" });
    assert.ok(!files.has(own) && bytes(binaries.get(kept.keptAt)).length === enc("%PDF-1.7 my own scan").byteLength && trashed.length === before);
    // Only a recorded, unchanged plugin copy is ever trashed (size and SHA-1 at copy time).
    const copyPath = "Alt2Obsidian/CSED423/Lectures/L9.pdf";
    // A copy the user changed afterwards (annotations): kept.
    await plugin.attachPdf(notePath, { kind: "disk", name: "c1.pdf", data: pdfBytes });
    assert.equal(await plugin.attachedPdfIsCopy(notePath), true);
    binaries.set(copyPath, enc("%PDF-1.7\nL9 slides, with my highlights"));
    assert.equal(await plugin.attachedPdfIsCopy(notePath), false, "hash mismatch");
    assert.deepEqual(await plugin.detachPdf(notePath), { pdfPath: copyPath, trashed: false, keptAt: copyPath }, "a modified copy is kept");
    assert.ok(files.has(copyPath));
    // The user's own file moved into the PDF's place (no record for it): never trashed.
    files.delete(copyPath);
    binaries.delete(copyPath);
    await plugin.attachPdf(notePath, { kind: "disk", name: "c2.pdf", data: pdfBytes });
    files.delete(copyPath);
    files.set("내 자료/L9 원본.pdf", "<binary>");
    binaries.set("내 자료/L9 원본.pdf", enc("%PDF-1.7 my original"));
    await plugin.app.fileManager.renameFile({ path: "내 자료/L9 원본.pdf" }, copyPath);
    await plugin.onVaultRename({ path: copyPath }, "내 자료/L9 원본.pdf");
    assert.deepEqual(await plugin.useAltSlides(notePath), { pdfPath: copyPath, trashed: false, keptAt: "Alt2Obsidian/CSED423/Lectures/L9 (첨부한 PDF 2).pdf" }, "renamed out of the way (a free name), never trashed");
    assert.deepEqual(bytes(binaries.get("Alt2Obsidian/CSED423/Lectures/L9 (첨부한 PDF 2).pdf")), bytes(enc("%PDF-1.7 my original")));
    // A recorded copy moved with its note (a folder rename) is still recognised there, and trashed.
    files.delete("Alt2Obsidian/CSED423/Lectures/L9 (첨부한 PDF).pdf");
    files.delete("Alt2Obsidian/CSED423/Lectures/L9 (첨부한 PDF 2).pdf");
    await plugin.attachPdf(notePath, { kind: "disk", name: "c3.pdf", data: pdfBytes });
    const movedNote = "Alt2Obsidian/CSED423/Moved/L9.md";
    for (const [from, to] of [[notePath, movedNote], [copyPath, "Alt2Obsidian/CSED423/Moved/L9.pdf"]]) {
      files.set(to, files.get(from));
      if (binaries.has(from)) binaries.set(to, binaries.get(from));
      files.delete(from);
      binaries.delete(from);
    }
    await plugin.onVaultRename({ path: "Alt2Obsidian/CSED423/Moved" }, "Alt2Obsidian/CSED423/Lectures");
    const n3 = trashed.length;
    assert.deepEqual(await plugin.detachPdf(movedNote), { pdfPath: "Alt2Obsidian/CSED423/Moved/L9.pdf", trashed: true, keptAt: null });
    assert.equal(trashed.length, n3 + 1);
    // Data from an earlier beta.6 build: its in-place list means "never trash", even with a matching record.
    await plugin.attachPdf(movedNote, { kind: "disk", name: "c4.pdf", data: pdfBytes });
    plugin.data.attachedInPlace = ["Alt2Obsidian/CSED423/Moved/L9.pdf"];
    assert.equal((await plugin.detachPdf(movedNote)).trashed, false);
    // Records of files that are gone are pruned.
    plugin.data.attachedCopies.push({ path: "gone/x.pdf", size: 1, sha1: "00" });
    await plugin.pruneAttachRecords();
    assert.ok(!plugin.data.attachedCopies.some((c) => c.path === "gone/x.pdf"));
    for (const [from, to] of [[movedNote, notePath], ["Alt2Obsidian/CSED423/Moved/L9.pdf", copyPath]]) {
      files.set(to, files.get(from));
      binaries.set(to, binaries.get(from));
      files.delete(from);
      binaries.delete(from);
    }
    plugin.data.attachedInPlace = [];
    await plugin.detachPdf(notePath);
    files.delete(copyPath);
    // Before the first import, a PDF attached next to the future note wins over Alt's and the estimate says so.
    const fresh = plugin.previewFromBundle({ ...noSlides("local-10"), title: "L10", pdf: new ArrayBuffer(8), pdfPath: "/alt/L10.pdf" });
    await plugin.attachPdf("Alt2Obsidian/CSED423/Lectures/L10.md", { kind: "disk", name: "l10.pdf", data: pdfBytes });
    const pre = await plugin.prepareCliImport("", fresh, "CSED423");
    assert.deepEqual([pre.pdfSource, pre.altPdfIgnored], ["attached", true], "the user's file, not silently overwritten by Alt's");
    // "요약 노트 만들기" is the user's explicit choice: no PDF, attached or Alt's.
    const chosen = await plugin.prepareCliImport("", fresh, "CSED423", undefined, { withoutPdf: "summary" });
    assert.deepEqual([chosen.plan, chosen.pdfSource, !!chosen.transcriptPlan], [null, null, true]);
    console.log("PASS: PDF attached from the vault: copied as <lecture>.pdf, alt_pdf_source marked; the next import is a slide import and keeps the summary note under 이전 노트 백업");

    // A URL lecture without a PDF: the same choice; a PDF from disk (read into memory) makes it a slide lecture.
    const urlPv = preview();
    urlPv.pdfData = null;
    urlPv.altData = { ...urlPv.altData, title: "Lec8 Disk", metadata: { ...urlPv.altData.metadata, noteId: "note-8" } };
    urlPv.bundle = { sourceId: "note-8", sourceKind: "alt-url", title: "Lec8 Disk", pdf: null, slideTexts: null, transcript: urlPv.altData.transcript.split(/(?<=다\.) /).map((text) => ({ startMs: null, endMs: null, text, speaker: "" })) };
    const urlNote = "Alt2Obsidian/CSED311/Lectures/Lec8 Disk.md";
    await assert.rejects(plugin.prepareCliImport("u8", urlPv, "CSED311"), (e) => e.name === "MissingPdfError" && e.notePath === urlNote);
    const summaryUrl = await plugin.prepareCliImport("u8", urlPv, "CSED311", undefined, { withoutPdf: "summary" });
    assert.equal(summaryUrl.transcriptPlan.timed, false, "a URL transcript has no times");
    await assert.rejects(plugin.attachPdf(urlNote, { kind: "disk", name: "notes.txt", data: enc("plain text") }), /PDF 파일이 아닙니다: notes.txt/);
    const att2 = await plugin.attachPdf(urlNote, { kind: "disk", name: "lec8.pdf", data: pdfBytes });
    assert.deepEqual(att2, { pdfPath: "Alt2Obsidian/CSED311/Lectures/Lec8 Disk.pdf", replaced: false, marked: false }, "no note yet: nothing to mark");
    const urlPrep = await plugin.prepareCliImport("u8", urlPv, "CSED311");
    assert.equal(urlPrep.pdfSource, "attached");
    const urlRec = await plugin.runCliImport(urlPrep);
    assert.equal(urlRec.path, urlNote);
    assert.match(files.get(urlNote), /^alt_pdf_source: "attached"$/m);
    assert.match(files.get(urlNote), /^alt_id: "note-8"$/m);
    // Replacing: attaching again overwrites the same file (the mark is read from the note text: no second line).
    const att3 = await plugin.attachPdf(urlNote, { kind: "disk", name: "lec8-v2.pdf", data: enc("%PDF-1.7 v2") });
    assert.deepEqual([att3.replaced, att3.marked], [true, false]);
    assert.equal((files.get(urlNote).match(/^alt_pdf_source:/gm) ?? []).length, 1);
    // A URL PDF that fails to download is not "no slides": the error says so and offers a retry.
    const dlPv = preview();
    dlPv.pdfData = null;
    dlPv.pdfUrl = "https://example.invalid/lec5.pdf";
    dlPv.altData = { ...dlPv.altData, title: "Lec5 Download", metadata: { ...dlPv.altData.metadata, noteId: "note-5" } };
    plugin.pdfProcessor.downloadPdf = async () => {
      throw new Error("network down");
    };
    const warn = console.warn;
    console.warn = () => {};
    try {
      await assert.rejects(plugin.prepareCliImport("u5", dlPv, "CSED311"), (e) => e.name === "MissingPdfError" && e.downloadError === "network down" && /내려받지 못했습니다/.test(e.message));
    } finally {
      console.warn = warn;
      delete plugin.pdfProcessor.downloadPdf;
    }
    // A page parsed only in part (title and description) asks too, before any estimate.
    const partialPv = preview();
    partialPv.pdfData = null;
    partialPv.altData = { ...partialPv.altData, title: "Lec4 Partial", parseQuality: "partial", transcript: null, metadata: { ...partialPv.altData.metadata, noteId: "note-4" } };
    await assert.rejects(plugin.prepareCliImport("u4", partialPv, "CSED311"), (e) => e.name === "MissingPdfError" && /일부만 읽었습니다/.test(e.message));
    const partialOk = await plugin.prepareCliImport("u4", partialPv, "CSED311", undefined, { withoutPdf: "summary" });
    assert.deepEqual([partialOk.plan, partialOk.transcriptPlan], [null, null], "the chosen lecture-level note");
    // A slide note is never replaced by a summary note, even when its PDF is gone: stopped before any token.
    files.delete("Alt2Obsidian/CSED311/Lectures/Lec8 Disk.pdf");
    binaries.delete("Alt2Obsidian/CSED311/Lectures/Lec8 Disk.pdf");
    const n2 = s.calls().length;
    await assert.rejects(plugin.prepareCliImport("u8", urlPv, "CSED311", undefined, { withoutPdf: "summary" }), /이미 슬라이드별 노트가 있어/);
    assert.equal(s.calls().length, n2);
    // An Alt PDF without a readable page: the PDF the user attached next to the (new) note is used instead.
    const badPv = preview();
    badPv.pdfData = new ArrayBuffer(3);
    badPv.altData = { ...badPv.altData, title: "Lec6 Broken", metadata: { ...badPv.altData.metadata, noteId: "note-6" } };
    await assert.rejects(plugin.prepareCliImport("u6", badPv, "CSED311"), (e) => e.name === "MissingPdfError" && /읽지 못했습니다/.test(e.message));
    await plugin.attachPdf("Alt2Obsidian/CSED311/Lectures/Lec6 Broken.md", { kind: "disk", name: "lec6.pdf", data: pdfBytes });
    const fixed = await plugin.prepareCliImport("u6", badPv, "CSED311");
    assert.equal(fixed.pdfSource, "attached", "no loop: the attached PDF takes over");
    // An unmarked PDF next to an existing note is the plugin's own copy, not an attachment.
    const copyNote = "Alt2Obsidian/CSED311/Lectures/Vault Copy.md";
    files.set(copyNote, '---\ntitle: "Vault Copy"\nalt_id: "note-vc"\nsource: "alt2obsidian"\n---\n<!-- alt2obsidian:start -->\n# Vault Copy\n본문\n<!-- alt2obsidian:end -->\n\n## 내 메모\n');
    files.set("Alt2Obsidian/CSED311/Lectures/Vault Copy.pdf", "<binary>");
    binaries.set("Alt2Obsidian/CSED311/Lectures/Vault Copy.pdf", pdfBytes);
    const vcPv = preview();
    vcPv.pdfData = null;
    vcPv.altData = { ...vcPv.altData, title: "Vault Copy", metadata: { ...vcPv.altData.metadata, noteId: "note-vc" } };
    const vc = await plugin.prepareCliImport("uvc", vcPv, "CSED311");
    assert.equal(vc.pdfSource, "vault");
    await plugin.runCliImport(vc, { onConfirmUpdate: async () => true });
    assert.ok(!/alt_pdf_source/.test(files.get(copyNote)), "not marked as attached");
    assert.equal(plugin.lectureKindFor({ altType: null, hasSlides: false, hasTranscript: true, notePath: copyNote }), "vault-copy", "a slide note with its saved PDF: a slide lecture (never 노트(전사만))");
    // A PDF next to the note spelled <note>.PDF is used and written in place, never doubled as <note>.pdf.
    const upperPv = preview();
    upperPv.pdfData = null;
    upperPv.altData = { ...upperPv.altData, title: "Upper Case", metadata: { ...upperPv.altData.metadata, noteId: "note-uc" } };
    files.set("Alt2Obsidian/CSED311/Lectures/Upper Case.PDF", "<binary>");
    binaries.set("Alt2Obsidian/CSED311/Lectures/Upper Case.PDF", pdfBytes);
    const ucRec = await plugin.runCliImport(await plugin.prepareCliImport("uuc", upperPv, "CSED311"));
    assert.equal(ucRec.pdfPath, "Alt2Obsidian/CSED311/Lectures/Upper Case.PDF");
    assert.ok(!files.has("Alt2Obsidian/CSED311/Lectures/Upper Case.pdf"), "no second copy (a case-insensitive disk would refuse it)");
    // Obsidian's metadata cache lags right after a write: the mark is read from the note text.
    const realCache = plugin.app.metadataCache.getFileCache;
    const frozen = new Map();
    plugin.app.metadataCache.getFileCache = (f) => {
      if (!frozen.has(f.path)) frozen.set(f.path, realCache(f));
      return frozen.get(f.path);
    };
    try {
      await plugin.attachPdf(copyNote, { kind: "disk", name: "vc.pdf", data: pdfBytes });
      await plugin.attachPdf(copyNote, { kind: "disk", name: "vc2.pdf", data: pdfBytes });
      assert.equal((files.get(copyNote).match(/^alt_pdf_source:/gm) ?? []).length, 1, "attached twice before the cache caught up: one line");
      assert.equal((await plugin.prepareCliImport("uvc", vcPv, "CSED311")).pdfSource, "attached", "the next import sees the mark at once");
    } finally {
      plugin.app.metadataCache.getFileCache = realCache;
    }
    console.log("PASS: URL lecture without a PDF: same choice (untimed summary or attach); a PDF from disk is read into memory, copied, and the import marks the note");
  }

  // The lecture-level note (no slide plan and no transcript sections, or a
  // page read in part): what the model writes is the whole note body, so it
  // gets the full-note prompts (lecture-note-*.md), never the short overview
  // the Skill puts above its slides (summary-*.md), and the concepts are
  // extracted from that full note.
  {
    process.env.FAKE_CLI_MODE = "ok";
    const overviewShape = "노트 맨 위에 둘 짧은 전체 요약";
    const system = readFileSync(join(repo, "prompts/lecture-note.system.md"), "utf8").replace(/\n$/, "");
    const sysOf = (c) => c.argv[c.argv.indexOf("--system-prompt") + 1];
    const material = { pageCount: 12, pages: [{ pageNum: 2, text: "Flow Control rwnd", score: 1 }], text: "[p.2]\nFlow Control rwnd", extractedCharCount: 17, truncated: false };
    const lecturePv = (title, noteId, altData = {}) => {
      const pv = preview();
      pv.altData = { ...pv.altData, title, ...altData, metadata: { ...pv.altData.metadata, noteId } };
      return pv;
    };
    plugin.pdfProcessor.extractLectureMaterialContext = async () => material;
    try {
      // A short Alt summary with a transcript (a preview without its segments): the note
      // from the transcript, then the PDF's text added with page ranges, then concepts.
      const prep = await plugin.prepareCliImport("u31", lecturePv("Lec31 Level", "note-31"), "CSED311", undefined, { withoutPdf: "summary" });
      assert.deepEqual([prep.plan, prep.transcriptPlan], [null, null], "the lecture-level flow");
      assert.equal(prep.estimate.calls, 3, "the note from the transcript, the PDF text pass and the concepts");
      const pdfOnly = await plugin.prepareCliImport("u30", lecturePv("Lec30 Level", "note-30", { transcript: null }), "CSED311", undefined, { withoutPdf: "summary" });
      assert.equal(pdfOnly.estimate.calls, 2, "the PDF text pass and the concepts");
      // Each note call expects a whole note (up to 8000 characters, about 5,300 tokens) with reasoning, not a 1200-character overview.
      assert.equal(prep.estimate.outputTokens - pdfOnly.estimate.outputTokens, 12700);
      const noPdfPv = (title, noteId, altData) => Object.assign(lecturePv(title, noteId, altData), { pdfData: null });
      const noPdf = await plugin.prepareCliImport("u29", noPdfPv("Lec29 Level", "note-29"), "CSED311", undefined, { withoutPdf: "summary" });
      assert.equal(noPdf.estimate.calls, 2, "no PDF: the note from the transcript and the concepts");
      assert.equal(noPdf.estimate.outputTokens, pdfOnly.estimate.outputTokens, "one note call each");
      // Without a note call the concepts read Alt's summary as it is: 1000 more Hangul, 900 more tokens.
      const long3 = await plugin.prepareCliImport("u28", noPdfPv("Lec28 Level", "note-28", { transcript: null, summary: "가".repeat(3000) }), "CSED311", undefined, { withoutPdf: "summary" });
      const long4 = await plugin.prepareCliImport("u27", noPdfPv("Lec27 Level", "note-27", { transcript: null, summary: "가".repeat(4000) }), "CSED311", undefined, { withoutPdf: "summary" });
      assert.deepEqual([long3.estimate.calls, long4.estimate.inputTokens - long3.estimate.inputTokens], [1, 900]);
      const n0 = s.calls().length;
      const rec = await plugin.runCliImport(prep);
      const calls = s.calls().slice(n0);
      assert.equal(calls.length, prep.estimate.calls);
      const [fromTranscript, withMaterial, concepts] = calls;
      for (const c of [fromTranscript, withMaterial]) {
        assert.equal(sysOf(c), system);
        assert.ok(c.stdin.includes("- `## 상세 노트`: 강의 순서대로 주제마다 `### 1. 주제"), "the full-note shape");
        assert.ok(c.stdin.includes("**혼동하기 쉬운 점:**") && c.stdin.includes("분량은 8000자 이내."), "details and the full-note length cap");
        assert.ok(!c.stdin.includes(overviewShape) && !c.stdin.includes("1200자"), "not the overview prompt");
      }
      assert.ok(fromTranscript.stdin.includes("\n\n[학생 메모]\nAlt 요약입니다.\n\n[강의 전사]\n음 오늘은 캐시를 배웁니다."));
      assert.ok(fromTranscript.stdin.includes("출처 표시는 달지 않는다"), "no page ranges without the PDF");
      assert.ok(withMaterial.stdin.includes("`### 1. 주제 (p.3~5)`") && withMaterial.stdin.endsWith("[PDF 강의자료 발췌: 총 12쪽 중 핵심 1쪽, 전체 발췌]\n[p.2]\nFlow Control rwnd"), "page ranges from the excerpt");
      const firstNote = withMaterial.stdin.match(/\n\[기존 노트\]\n([\s\S]*?)\n\n\[PDF 강의자료 발췌/)[1];
      assert.match(firstNote, /^## 개요\n- 요약 텍스트 \(호출 \d+\)$/, "the material pass rewrites the note from the transcript");
      assert.match(concepts.stdin, /\nLecture summary:\n## 개요\n- 요약 텍스트 \(호출 \d+\)$/, "concepts from the whole note");
      const note = files.get(rec.path);
      assert.equal(rec.path, "Alt2Obsidian/CSED311/Lectures/Lec31 Level.md");
      assert.match(note, /\n<!-- alt2obsidian:start -->\n# Lec31 Level\n\n## 개요\n- 요약 텍스트 \(호출 \d+\)\n<!-- alt2obsidian:end -->\n\n## 내 메모\n$/, "the note body is the model's note under the title");
      // An Alt summary of 500 to 2500 characters: the summary and the transcript together.
      plugin.pdfProcessor.extractLectureMaterialContext = async () => null;
      const mid = await plugin.prepareCliImport("u32", lecturePv("Lec32 Level", "note-32", { summary: "Alt가 만든 요약이다. ".repeat(50) }), "CSED311", undefined, { withoutPdf: "summary" });
      const n1 = s.calls().length;
      await plugin.runCliImport(mid);
      const [enhance] = s.calls().slice(n1);
      assert.equal(sysOf(enhance), system);
      assert.ok(enhance.stdin.includes("둘을 합쳐 이 강의의 노트 본문 전체를") && enhance.stdin.includes("\n\n[Alt 요약]\nAlt가 만든 요약이다.") && enhance.stdin.includes("분량은 8000자 이내."));
      assert.ok(!enhance.stdin.includes(overviewShape));
      // A page read in part, with the PDF's text: the note from the excerpt, under the warning.
      plugin.pdfProcessor.extractLectureMaterialContext = async () => material;
      const part = await plugin.prepareCliImport("u33", lecturePv("Lec33 Part", "note-33", { parseQuality: "partial", transcript: null, summary: "제목과 설명뿐" }), "CSED311", undefined, { withoutPdf: "summary" });
      const n2 = s.calls().length;
      const partRec = await plugin.runCliImport(part);
      const partCalls = s.calls().slice(n2);
      assert.equal(partCalls.length, 1, "no concepts for a partial note");
      assert.deepEqual([part.estimate.calls, part.estimate.outputTokens], [1, 12700], "estimated as one whole note, no concepts");
      assert.equal(sysOf(partCalls[0]), system);
      assert.ok(partCalls[0].stdin.includes("PDF 강의자료 발췌로 이 강의의 노트 본문 전체를") && partCalls[0].stdin.includes("`### 1. 주제 (p.3~5)`") && partCalls[0].stdin.includes("\n[Alt에서 가져온 제한적 내용]\n제목과 설명뿐\n"));
      assert.ok(!partCalls[0].stdin.includes(overviewShape));
      assert.match(files.get(partRec.path), /^parse_quality: "partial"$/m);
      assert.match(files.get(partRec.path), /> \[!warning\] Partial import\n> .*\n\n## 개요\n- 요약 텍스트/);
    } finally {
      pdfStub.extractLectureMaterialContext = async () => null;
    }
    console.log("PASS: a lecture-level note (no slides, no transcript sections, or a page read in part) is written with the full-note prompts (개요, 핵심 개념, 상세 노트, 8000 characters), never the overview prompt, and its concepts come from the whole note; the estimate counts each note call it makes (PDF text pass included) as a whole note");
  }

  // Model choice for one run (the sidebar's picker): the estimate follows, the settings never change, the note says what ran.
  {
    process.env.FAKE_CLI_MODE = "ok";
    plugin.data.settings.generation.onlyChangedSlides = false;
    const saved = JSON.stringify(plugin.data.settings.tasks);
    const prep = await plugin.prepareCliImport("https://altalt.io/note/x", preview(), "CSED311");
    const opus = plugin.withRunChoice(prep, "commentary", { provider: "claude-cli", model: "claude-opus-5-5", effort: "high" });
    assert.equal(opus.estimate.inputTokens, prep.estimate.inputTokens, "the same prompts");
    assert.ok(opus.estimate.outputTokens > prep.estimate.outputTokens, "high effort: more output expected");
    assert.equal(JSON.stringify(plugin.data.settings.tasks), saved, "a run choice never changes the settings");
    const codex = plugin.withRunChoice(prep, "commentary", { provider: "codex-cli", model: "", effort: "medium" });
    assert.ok(codex.plan.batches.length < prep.plan.batches.length, "Codex groups twice the slides per call");
    assert.ok(codex.estimate.inputTokens > prep.estimate.inputTokens, "Codex's fixed cost per call");
    assert.deepEqual(plugin.runTask(codex, "concepts"), plugin.data.settings.tasks.concepts, "other tasks keep the settings");
    const n0 = s.calls().length;
    const reported = [];
    const rec = await plugin.runCliImport(opus, { onConfirmUpdate: async () => true, onModel: (t, m) => reported.push(`${t}=${m}`) });
    const calls = s.calls().slice(n0);
    const modelOf = (c) => c.argv[c.argv.indexOf("--model") + 1];
    assert.ok(calls.filter((c) => !c.stdin.includes("concept")).every((c) => modelOf(c) === "claude-opus-5-5"), "commentary and overview on the chosen model");
    assert.ok(calls.some((c) => modelOf(c) === "haiku"), "concepts on the saved model");
    assert.ok(reported.includes("commentary=claude-opus-5-5") && reported.includes("concepts=claude-haiku-5-5"), reported.join(", "));
    assert.match(files.get(rec.path), /alt2obs_usage: \{provider: "Claude CLI claude-opus-5-5", model: "claude-opus-5-5", effort: "high", concept_model: "claude-haiku-5-5", /);
    assert.equal(JSON.stringify(plugin.data.settings.tasks), saved, "still unchanged after the run");
    assert.equal(plugin.data.resolvedModels["claude-cli:claude-opus-5-5"].id, "claude-opus-5-5");
    // "기본값으로 저장" makes it the saved setting, in the same object the settings tab holds.
    const held = plugin.data.settings.tasks.commentary;
    await plugin.saveTaskDefault("commentary", { provider: "claude-cli", model: "claude-opus-5-5", effort: "high" });
    assert.equal(plugin.data.settings.tasks.commentary, held, "updated in place");
    assert.deepEqual(stored().settings.tasks.commentary, { provider: "claude-cli", model: "claude-opus-5-5", effort: "high" });
    assert.equal(plugin.data.settings.preset, "custom");
    plugin.data.settings.tasks = JSON.parse(saved);
    plugin.data.settings.generation.onlyChangedSlides = true;
    console.log("PASS: a run's model choice: estimate follows (effort, Codex batches), settings untouched, the CLI gets the id, the note and the panel show the model that ran, 기본값으로 저장 saves it");
  }

  // Concept notes named the other way round are reused, never duplicated or renamed.
  {
    const folder = "Alt2Obsidian/CSED311/Concepts";
    const oldNote = `${folder}/로터리 스케줄링 (Lottery Scheduling).md`;
    files.set(oldNote, "---\ntags: [concept]\n---\n\n# 로터리 스케줄링 (Lottery Scheduling)\n\n**정의:** 무작위로 고른다.\n\n**관련 강의:** [[6강]]\n");
    const names = await plugin.vaultManager.getExistingConceptNames("CSED311");
    assert.ok(names.has("로터리 스케줄링 (Lottery Scheduling)"), [...names].join(", "));
    const norm = plugin.normalizeConcepts(
      [
        { name: "Lottery Scheduling (로터리 스케줄링)", definition: "새 정의", relatedConcepts: ["stride scheduling (스트라이드 스케줄링)", "Unknown (모름)"] },
        { name: "Stride Scheduling (스트라이드 스케줄링)", definition: "d", relatedConcepts: ["lottery scheduling"] },
        { name: "로터리 스케줄링", definition: "", relatedConcepts: [] },
      ],
      names
    );
    assert.deepEqual(norm.map((c) => c.name), ["로터리 스케줄링 (Lottery Scheduling)", "Stride Scheduling (스트라이드 스케줄링)"], "the existing name wins; duplicates merge");
    assert.deepEqual(norm[0].relatedConcepts, ["Stride Scheduling (스트라이드 스케줄링)"], "related names canonical, unknown ones dropped");
    assert.deepEqual(norm[1].relatedConcepts, ["로터리 스케줄링 (Lottery Scheduling)"]);
    const before = [...files.keys()].filter((k) => k.startsWith(folder)).length;
    // Even a name that was not canonicalized finds the note written the other way round.
    await plugin.vaultManager.saveConceptNotes(
      [{ name: "Lottery Scheduling (로터리 스케줄링)", definition: "d", relatedLectures: ["9강"], relatedConcepts: [] }, { name: "Stride Scheduling (스트라이드 스케줄링)", definition: "d", relatedLectures: ["9강"], relatedConcepts: [] }],
      "9강",
      "CSED311"
    );
    assert.ok(!files.has(`${folder}/Lottery Scheduling (로터리 스케줄링).md`), "no duplicate note in the new order");
    assert.match(files.get(oldNote), /\*\*관련 강의:\*\* \[\[6강\]\], \[\[9강\]\]/, "the existing note gets the lecture, keeps its name");
    assert.ok(files.has(`${folder}/Stride Scheduling (스트라이드 스케줄링).md`), "a new concept uses the new order");
    assert.equal([...files.keys()].filter((k) => k.startsWith(folder)).length, before + 1);
    // The update dialog compares concept links as concepts: a link in the other order is not "removed".
    const lect = "Alt2Obsidian/CSED311/Lectures/Order Lec.md";
    files.set(lect, "---\ntitle: x\n---\n<!-- alt2obsidian:start -->\n# x\n[[로터리 스케줄링 (Lottery Scheduling)|Lottery Scheduling]]\n<!-- alt2obsidian:end -->\n");
    const summary = await plugin.vaultManager.buildManagedNoteUpdateSummary(lect, "---\ntitle: x\n---\n<!-- alt2obsidian:start -->\n# x\n본문\n<!-- alt2obsidian:end -->\n", ["Lottery Scheduling (로터리 스케줄링)"]);
    assert.deepEqual([summary.addedConcepts, summary.removedConcepts], [[], []]);
    files.delete(lect);
    console.log("PASS: concept notes match in either name order (English or Korean part): existing notes reused and kept, new ones named English (한국어); the update dialog compares them as concepts");
  }

  // Claude Code's model catalog: the newest *-cc.json under CLAUDE_CONFIG_DIR, kept once found.
  {
    const cfg = mkdtempSync(join(tmpdir(), "alt-to-obs-claude-config-"));
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfg;
    try {
      const fresh = await makePlugin(undefined);
      assert.deepEqual(fresh.plugin.claudeModels(), [], "no catalog yet: the built-in list is used");
      const dir = join(cfg, "cache", "model-catalog");
      mkdirSync(dir, { recursive: true });
      const cat = (id, name) => JSON.stringify({ catalog: { config: { models: [{ id, name, section: "main", thinking: { type: "effort", effort_options: [{ id: "low" }] } }] } } });
      writeFileSync(join(dir, "old-cc.json"), cat("claude-old-1", "Old 1"));
      writeFileSync(join(dir, "new-cc.json"), cat("claude-new-2", "New 2"));
      writeFileSync(join(dir, "other.json"), cat("claude-other", "Other"));
      const past = (Date.now() - 3600 * 1000) / 1000;
      utimesSync(join(dir, "old-cc.json"), past, past);
      assert.deepEqual(fresh.plugin.claudeModels().map((m) => m.id), ["claude-new-2"], "read again after an empty result; the newest -cc.json wins");
      writeFileSync(join(dir, "new-cc.json"), cat("claude-newer-3", "Newer 3"));
      assert.deepEqual(fresh.plugin.claudeModels().map((m) => m.id), ["claude-new-2"], "kept for the session once found");
      assert.equal(fresh.plugin.modelCatalog().claude[0].name, "New 2");
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
      rmSync(cfg, { recursive: true, force: true });
    }
    console.log("PASS: Claude Code's model catalog: newest -cc.json under CLAUDE_CONFIG_DIR, read again until found, then kept");
  }

  // Unload aborts running jobs (review M2).
  {
    process.env.FAKE_CLI_MODE = "hang";
    const job = await plugin.prepareCliImport("https://altalt.io/note/x", preview(), "CSED311");
    const run = plugin.runCliImport(job);
    for (let i = 0; i < 50 && s.pids().length < 2; i++) await sleep(100);
    plugin.onunload();
    await assert.rejects(run);
    console.log("PASS: plugin unload aborts a running CLI import");
  }

  // Cancel: the CLI is killed and nothing is written.
  process.env.FAKE_CLI_MODE = "hang";
  const snapshot = files.get(record.path);
  const third = await plugin.prepareCliImport("https://altalt.io/note/x", preview(), "CSED311");
  const ctrl = new AbortController();
  const run = plugin.runCliImport(third, { signal: ctrl.signal });
  for (let i = 0; i < 50 && s.pids().length < 2; i++) await sleep(100);
  ctrl.abort();
  await assert.rejects(run);
  assert.equal(files.get(record.path), snapshot, "vault unchanged after cancel");
  console.log("PASS: cancel stops the import before anything is written");
} finally {
  s.cleanup();
  rmSync(cacheRoot, { recursive: true, force: true });
}
