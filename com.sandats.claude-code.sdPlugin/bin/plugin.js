// Claude Approve — Claude Code の PermissionRequest を Stream Deck で Yes / No する
// あわせて statusLine の情報（モデル・コスト・キャッシュ・コンテキスト）を表示し、モデルを切り替える
// 依存なし。Stream Deck の WebSocket プロトコルを直接扱う。
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

const HTTP_PORT = Number(process.env.CLAUDE_SD_PORT || 47123);
const ACTIONS = {
  yes: "com.sandats.claude-code.yes",
  no: "com.sandats.claude-code.no",
  info: "com.sandats.claude-code.info",
  model: "com.sandats.claude-code.model",
  cost: "com.sandats.claude-code.cost",
  cache: "com.sandats.claude-code.cache",
  context: "com.sandats.claude-code.context",
};
// 許可/拒否の対象にしないツール（そのままターミナルで扱う）
const PASSTHROUGH_TOOLS = new Set(["AskUserQuestion"]);
// モデルキー（エイリアス未設定）を押したときの巡回順
const MODEL_CYCLE = ["opus", "sonnet", "haiku", "fable"];
// /model を入力してよい最前面アプリ（プロセス名、小文字で比較）
const TERMINAL_APPS = new Set(
  (process.env.CLAUDE_SD_TERMINALS ||
    "terminal,iterm2,ghostty,wezterm,wezterm-gui,alacritty,kitty,warp,stable,hyper,tabby,rio")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
);
// キー設定「VS Code / Cursor でも入力する」を有効にしたときだけ追加で許可するエディター
// （統合ターミナルにフォーカスがあるか外から判定できないため既定では対象外）
const EDITOR_APPS = ["code", "code - insiders", "cursor", "windsurf"];
// この時間より古いステータスは薄く表示する
const STALE_MS = 30 * 60 * 1000;

// ---------- ログ ----------
const LOG_FILE = path.join(__dirname, "..", "plugin.log");
function log(...a) {
  const line = `[${new Date().toISOString()}] ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch {}
}

// ---------- 引数: -port N -pluginUUID X -registerEvent Y -info {...} ----------
const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^-+/, "")] = process.argv[i + 1];

// ---------- 状態 ----------
/** context -> { action, settings } */
const keys = new Map();
/** 保留中リクエスト（FIFO）: { id, data, res } */
const queue = [];
let seq = 0;
/** session_id -> { data, at }（statusLine の入力） */
const sessions = new Map();
/** 切替直後、次のステータスが届くまで表示する予定のモデル: { alias, at } */
let pendingModel = null;
const PENDING_MS = 15000;
/** 有効な切替中表示（期限切れなら null） */
const pending = () => (pendingModel && Date.now() - pendingModel.at < PENDING_MS ? pendingModel : null);

// ---------- デバイスとプロファイル自動切替 ----------
// manifest.json の Profiles[].Name と一致させる
const PROFILE_NAME = "profiles/Claude";
const PROFILE_DEVICE_TYPES = new Set([9]); // 9 = Stream Deck Neo
/** deviceId -> type */
const devices = new Map();
try {
  for (const d of JSON.parse(args.info || "{}").devices || []) devices.set(d.id, d.type);
} catch {}
/** プロファイルを切り替えたデバイス */
const switched = new Set();

function switchProfile(device, profile) {
  const payload = profile ? { profile } : {};
  send({ event: "switchToProfile", context: args.pluginUUID, device, payload });
  log("switchToProfile", device, profile || "(previous)");
}

function onQueueChanged(wasEmpty) {
  if (wasEmpty && queue.length > 0) {
    for (const [id, type] of devices) {
      if (PROFILE_DEVICE_TYPES.has(type)) { switchProfile(id, PROFILE_NAME); switched.add(id); }
    }
  } else if (queue.length === 0) {
    for (const id of switched) switchProfile(id, null);
    switched.clear();
  }
  renderAll();
}

// ---------- Stream Deck 接続 ----------
const ws = new WebSocket(`ws://127.0.0.1:${args.port}`);
const send = (obj) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(obj));
ws.addEventListener("open", () => {
  send({ event: args.registerEvent, uuid: args.pluginUUID });
  log("registered", "devices=" + JSON.stringify([...devices]));
});
ws.addEventListener("close", () => { log("ws closed"); process.exit(0); });
ws.addEventListener("message", (ev) => {
  let msg;
  try { msg = JSON.parse(ev.data); } catch { return; }
  const { event, action, context } = msg;
  if (event === "deviceDidConnect" || event === "deviceDidDisconnect") log("event", event, msg.device, msg.deviceInfo || "");
  if (event === "willAppear" || event === "didReceiveSettings") {
    keys.set(context, { action, settings: msg.payload?.settings || {} });
    renderKey(context);
  } else if (event === "willDisappear") keys.delete(context);
  else if (event === "deviceDidConnect") devices.set(msg.device, msg.deviceInfo?.type);
  else if (event === "deviceDidDisconnect") { devices.delete(msg.device); switched.delete(msg.device); }
  else if (event === "keyDown") onKeyDown(action, context);
});

function onKeyDown(action, context) {
  if (action === ACTIONS.model) { onModelKey(context); return; }
  if (action === ACTIONS.cost || action === ACTIONS.cache || action === ACTIONS.context) { renderAll(); return; }
  const cur = queue[0];
  if (!cur) { send({ event: "showAlert", context }); return; }
  if (action === ACTIONS.yes) resolve(cur, "allow");
  else if (action === ACTIONS.no) resolve(cur, "deny");
  else if (action === ACTIONS.info) resolve(cur, "ask");
  send({ event: "showOk", context });
}

// ---------- 許可リクエスト処理 ----------
function hookOutput(decision) {
  if (decision === "allow") return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
  if (decision === "deny") return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "Stream Deck で拒否されました" } } };
  return null; // ask: 何も返さず通常のターミナル確認へ
}

function resolve(item, decision) {
  const i = queue.indexOf(item);
  if (i === -1) return;
  queue.splice(i, 1);
  const out = hookOutput(decision);
  item.res.writeHead(200, { "Content-Type": "application/json" });
  item.res.end(out ? JSON.stringify(out) : "");
  log("resolved", item.id, item.data.tool_name, decision);
  onQueueChanged(false);
}

// ---------- ステータス（statusLine から転送） ----------
function onStatus(data) {
  const id = data.session_id || "default";
  const prev = sessions.get(id);
  sessions.set(id, { data, at: Date.now() });
  // モデルが変わった（または十分時間が経った）ら切替中表示を解除
  if (pendingModel && (!pending() || (prev && prev.data.model?.id !== data.model?.id))) pendingModel = null;
  // 古いセッションは捨てる
  for (const [k, v] of sessions) if (Date.now() - v.at > 24 * 3600 * 1000) sessions.delete(k);
  renderAll();
}

/** 最も最近更新されたセッション */
function latest() {
  let best = null;
  for (const s of sessions.values()) if (!best || s.at > best.at) best = s;
  return best;
}

// ---------- モデル切替（最前面のターミナルへ /model を貼り付け） ----------
const SWITCH_SCRIPT = `
on run argv
  set cmd to item 1 of argv
  set allowed to item 2 of argv
  tell application "System Events" to set frontApp to name of first application process whose frontmost is true
  set AppleScript's text item delimiters to ","
  set allowedList to text items of allowed
  set AppleScript's text item delimiters to ""
  ignoring case
    if allowedList does not contain frontApp then return "NOTERM:" & frontApp
  end ignoring
  set saved to missing value
  try
    set saved to the clipboard
  end try
  set the clipboard to cmd
  tell application "System Events"
    keystroke "v" using command down
    delay 0.2
    key code 36
  end tell
  delay 0.3
  if saved is not missing value then
    try
      set the clipboard to saved
    end try
  end if
  return "OK:" & frontApp
end run`;

function switchModel(alias, context) {
  if (!/^[a-z0-9.\-]+(\[1m\])?$/i.test(alias)) { log("invalid alias", alias); send({ event: "showAlert", context }); return; }
  const apps = [...TERMINAL_APPS, ...(keys.get(context)?.settings.allowEditors ? EDITOR_APPS : [])];
  execFile("osascript", ["-e", SWITCH_SCRIPT, `/model ${alias}`, apps.join(",")], { timeout: 5000 }, (err, stdout, stderr) => {
    const out = String(stdout || "").trim();
    if (err || !out.startsWith("OK")) {
      log("switchModel failed", alias, out || "", (stderr || err?.message || "").trim());
      send({ event: "showAlert", context });
      return;
    }
    log("switchModel", alias, out);
    pendingModel = { alias, at: Date.now() };
    send({ event: "showOk", context });
    renderAll();
    setTimeout(renderAll, PENDING_MS + 100);
  });
}

/** モデル ID / 表示名がエイリアスに一致するか（おおまかな判定） */
function modelMatches(model, alias) {
  if (!model) return false;
  const s = `${model.id || ""} ${model.display_name || ""}`.toLowerCase();
  const want1m = /\[1m\]$/i.test(alias);
  const base = alias.toLowerCase().replace(/\[1m\]$/, "");
  const is1m = /1m/.test(s);
  if (want1m !== is1m) return false;
  if (base === "opusplan") return s.includes("opus") && s.includes("plan");
  if (base === "opus" || base === "best") return s.includes("opus") && !s.includes("plan");
  return s.includes(base);
}

function onModelKey(context) {
  const alias = (keys.get(context)?.settings.alias || "").trim();
  if (alias) { switchModel(alias, context); return; }
  // 巡回: 現在（切替中ならその予定）の次へ
  const cur = pending()?.alias || MODEL_CYCLE.find((a) => modelMatches(latest()?.data.model, a));
  const i = MODEL_CYCLE.indexOf(cur);
  switchModel(MODEL_CYCLE[(i + 1) % MODEL_CYCLE.length], context);
}

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") { res.end("ok"); return; }
  if (req.method !== "POST" || (req.url !== "/permission" && req.url !== "/status")) { res.writeHead(404); res.end(); return; }
  let body = "";
  req.on("data", (c) => { body += c; if (body.length > 1e6) req.destroy(); });
  req.on("end", () => {
    let data;
    try { data = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
    if (req.url === "/status") { res.end(""); onStatus(data); return; }
    // デバイス未接続ならターミナルで確認してもらう
    if (PASSTHROUGH_TOOLS.has(data.tool_name) || devices.size === 0) { res.end(""); return; }
    const item = { id: ++seq, data, res };
    const wasEmpty = queue.length === 0;
    queue.push(item);
    log("queued", item.id, data.tool_name);
    // hook 側がタイムアウト/中断したらキューから外す
    res.on("close", () => {
      const i = queue.indexOf(item);
      if (i !== -1) { queue.splice(i, 1); log("aborted", item.id); onQueueChanged(false); }
    });
    onQueueChanged(wasEmpty);
  });
});
server.on("error", (e) => log("http error", e.message));
server.listen(HTTP_PORT, "127.0.0.1", () => log(`listening on ${HTTP_PORT}`));

// 経過時間・古さの表示を更新するため定期的に再描画
setInterval(() => { if (sessions.size) renderAll(); }, 30000);

// ---------- 描画 ----------
function renderAll() { for (const ctx of keys.keys()) renderKey(ctx); }

function renderKey(context) {
  const k = keys.get(context);
  if (!k) return;
  const { action, settings } = k;
  const cur = queue[0];
  let svg;
  if (action === ACTIONS.yes) svg = button("YES", "許可", cur ? "#1f9d55" : "#2a2f2b", cur ? "#fff" : "#666");
  else if (action === ACTIONS.no) svg = button("NO", "拒否", cur ? "#d64545" : "#2f2a2a", cur ? "#fff" : "#666");
  else if (action === ACTIONS.info) svg = infoPanel(cur);
  else if (action === ACTIONS.model) svg = modelPanel((settings.alias || "").trim());
  else if (action === ACTIONS.cost) svg = costPanel();
  else if (action === ACTIONS.cache) svg = cachePanel();
  else if (action === ACTIONS.context) svg = contextPanel();
  else return;
  send({ event: "setImage", context, payload: { image: "data:image/svg+xml;charset=utf8," + encodeURIComponent(svg), target: 0 } });
  send({ event: "setTitle", context, payload: { title: "", target: 0 } });
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
const FONT = "Helvetica, Arial, sans-serif";
const JP = "Hiragino Sans, sans-serif";
const svgWrap = (bg, inner) => `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
<rect width="144" height="144" rx="20" fill="${bg}"/>
${inner}
</svg>`;
const text = (x, y, size, fill, s, { anchor = "middle", weight = "normal", font = FONT } = {}) =>
  `<text x="${x}" y="${y}" font-family="${font}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(s)}</text>`;

function button(label, sub, bg, fg) {
  return svgWrap(bg, text(72, 78, 46, fg, label, { weight: "bold" }) + text(72, 114, 22, fg, sub, { font: JP }));
}

/** データ未着時のパネル */
function emptyPanel(title) {
  return svgWrap("#1d1b19", text(72, 64, 22, "#d97757", title, { weight: "bold" }) + text(72, 98, 16, "#666", "データなし", { font: JP }));
}

const fmtTokens = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n));
const fmtUsd = (v) => (v >= 100 ? "$" + v.toFixed(0) : v >= 10 ? "$" + v.toFixed(1) : "$" + v.toFixed(2));
function fmtDuration(ms) {
  const m = Math.floor(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)}h${m % 60}m` : `${m}m${Math.floor((ms % 60000) / 1000)}s`;
}
const pctColor = (p, warn = 70, bad = 90) => (p >= bad ? "#e5534b" : p >= warn ? "#e0b341" : "#4fb37a");
const isStale = (s) => Date.now() - s.at > STALE_MS;
const projectOf = (d) => path.basename(d.workspace?.current_dir || d.cwd || "");

function modelPanel(alias) {
  const s = latest();
  const model = s?.data.model;
  const pm = pending();
  if (alias) {
    // 固定エイリアスのキー: 現在のモデルならハイライト
    const active = pm ? pm.alias === alias : modelMatches(model, alias);
    const switching = pm?.alias === alias;
    const bg = active ? "#d97757" : "#2b2522";
    const fg = active ? "#fff" : "#bbb";
    const label = alias.replace(/\[1m\]$/i, "");
    return svgWrap(bg,
      text(72, 82, label.length > 6 ? 26 : 34, fg, label.charAt(0).toUpperCase() + label.slice(1), { weight: "bold" }) +
      (/\[1m\]$/i.test(alias) ? text(72, 108, 16, fg, "1M context") : "") +
      (switching ? text(72, 128, 14, fg, "切替中…", { font: JP }) : active ? text(72, 128, 14, fg, "使用中", { font: JP }) : ""));
  }
  // 巡回キー: 現在のモデル名を表示
  if (!model && !pm) return emptyPanel("Model");
  const name = pm ? `→ ${pm.alias}` : model.display_name || model.id || "?";
  const lines = wrap(name, 10, 2);
  const effort = s?.data.effort?.level;
  return svgWrap(s && isStale(s) ? "#22201e" : "#3a2a1f",
    text(10, 26, 15, "#d97757", "MODEL", { anchor: "start", weight: "bold" }) +
    lines.map((l, i) => text(72, 70 + i * 28, 24, "#fff", l, { weight: "bold" })).join("") +
    (effort ? text(72, 128, 14, "#aaa", `effort: ${effort}`) : text(72, 128, 13, "#888", "押して切替", { font: JP })));
}

function costPanel() {
  const s = latest();
  if (!s) return emptyPanel("Cost");
  const c = s.data.cost || {};
  const usd = Number(c.total_cost_usd || 0);
  const color = usd >= 20 ? "#e5534b" : usd >= 5 ? "#e0b341" : "#fff";
  const lines = (c.total_lines_added || c.total_lines_removed) ? `+${c.total_lines_added || 0} -${c.total_lines_removed || 0}` : "";
  return svgWrap(isStale(s) ? "#22201e" : "#2a2418",
    text(10, 26, 15, "#e0b341", "COST", { anchor: "start", weight: "bold" }) +
    text(134, 26, 12, "#888", wrap(projectOf(s.data), 12, 1)[0] || "", { anchor: "end" }) +
    text(72, 80, usd >= 100 ? 36 : 40, color, fmtUsd(usd), { weight: "bold" }) +
    text(72, 108, 16, "#bbb", "⏱ " + fmtDuration(Number(c.total_duration_ms || 0))) +
    (lines ? text(72, 130, 14, "#888", lines) : ""));
}

function cachePanel() {
  const s = latest();
  if (!s) return emptyPanel("Cache");
  const u = s.data.context_window?.current_usage;
  if (!u) return emptyPanel("Cache");
  const read = Number(u.cache_read_input_tokens || 0);
  const write = Number(u.cache_creation_input_tokens || 0);
  const input = Number(u.input_tokens || 0);
  const total = read + write + input;
  const hit = total ? Math.round((read / total) * 100) : 0;
  // ヒット率は高いほど良い（色の閾値を反転）
  const color = hit >= 80 ? "#4fb37a" : hit >= 50 ? "#e0b341" : "#e5534b";
  return svgWrap(isStale(s) ? "#22201e" : "#182226",
    text(10, 26, 15, "#5fb3d9", "CACHE", { anchor: "start", weight: "bold" }) +
    text(72, 78, 40, color, total ? `${hit}%` : "--", { weight: "bold" }) +
    text(10, 108, 15, "#bbb", `R ${fmtTokens(read)}`, { anchor: "start", font: "Menlo, monospace" }) +
    text(134, 108, 15, "#bbb", `W ${fmtTokens(write)}`, { anchor: "end", font: "Menlo, monospace" }) +
    text(72, 130, 13, "#888", `new ${fmtTokens(input)}`, { font: "Menlo, monospace" }));
}

function contextPanel() {
  const s = latest();
  if (!s) return emptyPanel("Context");
  const cw = s.data.context_window || {};
  const pct = Math.min(100, Math.round(Number(cw.used_percentage || 0)));
  const barW = Math.round((124 * pct) / 100);
  const rl = s.data.rate_limits || {};
  const limit = (label, w, y) => {
    if (w?.used_percentage == null) return "";
    const p = Math.round(Number(w.used_percentage));
    return text(10, y, 15, pctColor(p, 80, 95), `${label} ${p}%`, { anchor: "start" }) +
      (w.resets_at ? text(134, y, 12, "#777", "~" + fmtReset(w.resets_at), { anchor: "end" }) : "");
  };
  return svgWrap(isStale(s) ? "#22201e" : "#1f1f26",
    text(10, 26, 15, "#a58bd9", "CONTEXT", { anchor: "start", weight: "bold" }) +
    text(72, 66, 32, pctColor(pct), `${pct}%`, { weight: "bold" }) +
    `<rect x="10" y="76" width="124" height="8" rx="4" fill="#333"/><rect x="10" y="76" width="${barW}" height="8" rx="4" fill="${pctColor(pct)}"/>` +
    limit("5h", rl.five_hour, 108) + limit("7d", rl.seven_day, 130));
}

function fmtReset(epoch) {
  const d = new Date(Number(epoch) * 1000);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()}`;
}

function summarize(d) {
  const t = d.tool_input || {};
  if (t.command) return t.command;
  if (t.file_path) return path.basename(t.file_path);
  if (t.url) { try { return new URL(t.url).host; } catch { return t.url; } }
  if (t.pattern) return t.pattern;
  if (t.description) return t.description;
  const s = Object.values(t).find((v) => typeof v === "string");
  return s || "";
}

// 全角を2、半角を1として幅で折り返す
function wrap(text, width, maxLines) {
  const lines = [];
  let line = "", w = 0;
  for (const ch of String(text).replace(/\s+/g, " ")) {
    const cw = /[ -~]/.test(ch) ? 1 : 2;
    if (w + cw > width) { lines.push(line); line = ""; w = 0; if (lines.length === maxLines) break; }
    line += ch; w += cw;
  }
  if (lines.length < maxLines && line) lines.push(line);
  else if (lines.length === maxLines) lines[maxLines - 1] = lines[maxLines - 1].slice(0, -1) + "…";
  return lines;
}

function infoPanel(cur) {
  if (!cur) {
    return svgWrap("#1d1b19", text(72, 70, 24, "#d97757", "Claude", { weight: "bold" }) + text(72, 100, 18, "#777", "待機中", { font: JP }));
  }
  const d = cur.data;
  const project = d.cwd ? path.basename(d.cwd) : "";
  const more = queue.length > 1 ? `+${queue.length - 1}` : "";
  const body = wrap(summarize(d), 15, 4)
    .map((l, i) => text(8, 68 + i * 19, 15, "#eee", l, { anchor: "start", font: "Menlo, monospace" }))
    .join("\n");
  return svgWrap("#3a2a1f",
    text(8, 24, 20, "#d97757", wrap(d.tool_name || "?", 11, 1)[0] || "", { anchor: "start", weight: "bold" }) +
    text(136, 24, 16, "#ffcc66", more, { anchor: "end" }) +
    text(8, 46, 14, "#aaa", wrap(project, 16, 1)[0] || "", { anchor: "start", font: JP }) +
    body);
}

process.on("uncaughtException", (e) => log("uncaught", e.stack || e.message));
