// Pip - AI desktop buddy for OfficeAuto.
// Main process: transparent always-on-top window, tray, hotkeys, Gemini calls
// (direct or via the Vercel relay), file reading and OfficeAuto task runner.
const { app, BrowserWindow, ipcMain, screen, Tray, Menu, nativeImage, globalShortcut,
  session, net, safeStorage, dialog, clipboard, shell, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

// An "edition" (e.g. Tom & Eaindra) ships an edition.json next to this file: its own name, characters, updates.
const EDITION = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'edition.json'), 'utf8')); } catch { return {}; } })();
const APP_NAME = EDITION.appName || 'Pip OfficeAuto Buddy';
const CHAT_ONLY = !!EDITION.chatOnly;   // kids' edition: the AI only talks - no programs, files, commands or skills
const NO_TOOLS = { ok: false, error: 'This app is chat-only.', out: 'This app is chat-only.' };
// OfficeAuto.ps1 + config.json: next to this file in a packaged edition, one folder up in the dev checkout
const ROOT = fs.existsSync(path.join(__dirname, 'OfficeAuto.ps1')) ? __dirname : path.join(__dirname, '..');
// bundled portable Python (pythonpython.exe) lets natural voices work without installing anything
const PYTHON = fs.existsSync(path.join(__dirname, 'python', 'python.exe')) ? path.join(__dirname, 'python', 'python.exe') : 'python';
const SCRIPT = path.join(ROOT, 'OfficeAuto.ps1');
const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'settings.json');

const DEFAULTS = {
  activeProvider: '',                                  // id of the provider used first
  fallback: true,                                      // if it fails, try the other providers
  proxy: '',                                           // e.g. http://127.0.0.1:8118 for blocked services
  replyLang: 'auto',                                   // auto | en | my
  speak: true,
  voice: '',
  userName: '',
  character: EDITION.defaultCharacter || 'pip',       // pip | bears | cat | dog | capy | penguin | edition characters
  sound: true,                                         // character sounds (meow, woof...)
  soundVolume: 0.6,
  naturalVoice: true,                                  // Microsoft neural voices (incl. Burmese) when edge-tts is installed
  charScale: 1,                                        // character size (0.7 - 1.6)
  hotkeyMod: 'Ctrl+Alt',                               // shortcut keys: Ctrl+Alt / Ctrl+Alt+Shift / Ctrl+Shift / Alt+Shift (+ Space V C S)
  allowCommands: true,                                 // AI may run PowerShell: read-only at once, changes only after Allow
  moments: true,                                     // fun idle moments (cat visit, butterfly, tea...)
  looks: {},                                           // wardrobe: per-character colours / eyes / accessory / hair
  aboutMe: '',                                         // what the user wrote about themselves
  memories: [],                                        // facts the AI learned while chatting [{ t, text }]
  voiceLang: 'auto',                                   // auto | my | en - what the user speaks
  micId: '',                                           // '' = Windows default microphone
  autoStart: true,                                     // launch Pip when Windows starts
  autoUpdate: true,                                    // editions: install updates from GitHub by themselves
};
let win, tray, settings;
let providers = [];            // [{ id, preset, type, name, mode, relayUrl, baseUrl, model, keys[] }] - keys decrypted in memory only
const AI = require('./providers')({ net });
const UPD = require('./updater')({ net, dir: __dirname, edition: EDITION });
let bootInfo = null;   // set at start-up: just updated / rolled back

// ---------------------------------------------------------------- settings (API keys encrypted with Windows DPAPI)
const enc = (keys) => (keys.length ? safeStorage.encryptString(keys.join(',')).toString('base64') : '');
const dec = (b64) => { try { return b64 ? AI.parseKeys(safeStorage.decryptString(Buffer.from(b64, 'base64'))) : []; } catch { return []; } };

function loadSettings() {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(SETTINGS_FILE(), 'utf8')); } catch { }
  settings = { ...DEFAULTS, ...raw };
  // edition.json "voice": false -> replies are text only. Applied once (also on PCs that already had the voice on);
  // after that the "Read replies aloud" switch in Settings is theirs again.
  const voiceOffNow = EDITION.voice === false && !raw.voiceOffApplied;
  if (voiceOffNow) { settings.speak = false; settings.voiceOffApplied = true; }
  if (Array.isArray(raw.providers)) {
    providers = raw.providers.map(({ keyEnc, ...p }) => ({ ...p, keys: dec(keyEnc) }));
    // newer Gemini keys can't use gemini-2.5-flash any more (404 "no longer available to new users"): move the old default up
    for (const p of providers) if (p.type === 'gemini' && (!p.model || p.model === 'gemini-2.5-flash')) p.model = 'gemini-3.5-flash';
  } else {
    // first run of the multi-provider version: turn the old single Gemini setup into a provider
    providers = [{ ...AI.PRESETS.gemini, id: 'gemini1', preset: 'gemini',
      mode: raw.mode || 'relay', relayUrl: raw.relayUrl || AI.PRESETS.gemini.relayUrl, model: raw.model || AI.PRESETS.gemini.model, keys: dec(raw.keyEnc) }];
    settings.activeProvider = 'gemini1';
  }
  for (const k of ['keyEnc', 'mode', 'relayUrl', 'model', 'providers']) delete settings[k];
  if (!providers.some((p) => p.id === settings.activeProvider)) settings.activeProvider = providers[0]?.id || '';
  if (voiceOffNow && fs.existsSync(SETTINGS_FILE())) saveSettings();   // remember it was applied once
}

function saveSettings(patch = {}) {
  settings = { ...settings, ...patch };
  const out = { ...settings, providers: providers.map(({ keys, ...p }) => ({ ...p, keyEnc: enc(keys || []) })) };
  fs.mkdirSync(path.dirname(SETTINGS_FILE()), { recursive: true });
  fs.writeFileSync(SETTINGS_FILE(), JSON.stringify(out, null, 2));
  applyProxy();
  applyAutoStart();
}

const activeProvider = () => providers.find((p) => p.id === settings.activeProvider) || providers[0];

// what the renderer may see about providers (never the keys themselves)
function publicProviders() {
  return providers.map((p) => {
    const { keys, from } = AI.keysOf(p), preset = AI.PRESETS[p.preset] || {};
    return { id: p.id, preset: p.preset, type: p.type, name: p.name, mode: p.mode, relayUrl: p.relayUrl, baseUrl: p.baseUrl, model: p.model,
      keyCount: keys.length, keyMasks: keys.map(AI.mask), keyFrom: from, noKey: !!preset.noKey, keyUrl: preset.keyUrl || '', note: preset.note || '',
      active: p.id === settings.activeProvider };
  });
}

function saveProvider(draft) {
  const preset = AI.PRESETS[draft.preset] || AI.PRESETS.custom;
  let p = providers.find((x) => x.id === draft.id);
  if (!p) {
    p = { id: `${draft.preset}${Date.now().toString(36)}`, preset: draft.preset, type: preset.type, keys: [] };
    providers.push(p);
    if (providers.length === 1 || !AI.usable(activeProvider())) settings.activeProvider = p.id;
  }
  p.name = (draft.name || preset.name).trim();
  p.model = (draft.model || '').trim();
  if (p.type === 'gemini') { p.mode = draft.mode === 'direct' ? 'direct' : 'relay'; p.relayUrl = (draft.relayUrl || preset.relayUrl).trim(); }
  else if (p.type === 'openai') p.baseUrl = (draft.baseUrl || preset.baseUrl || '').trim();
  // new keys are ADDED to the saved ones (the app rotates through all of them when one hits its limit)
  if (typeof draft.apiKey === 'string' && draft.apiKey.trim()) p.keys = AI.parseKeys([...(p.keys || []), ...AI.parseKeys(draft.apiKey)].join('\n'));
  if (Number.isInteger(draft.removeKey)) p.keys = (p.keys || []).filter((_, i) => i !== draft.removeKey);
  if (draft.clearKeys) p.keys = [];
  saveSettings();
  return p;
}

// a provider object for Test / Load models, built from the editor before it is saved
function draftProvider(draft) {
  const saved = providers.find((x) => x.id === draft.id);
  const preset = AI.PRESETS[draft.preset] || AI.PRESETS.custom;
  return { ...(saved || {}), preset: draft.preset, type: preset.type, name: draft.name || preset.name, model: draft.model,
    mode: draft.mode, relayUrl: draft.relayUrl || preset.relayUrl, baseUrl: draft.baseUrl || preset.baseUrl, keys: saved ? saved.keys : [] };
}

function applyAutoStart() {
  // unpackaged Electron: launch electron.exe with this app folder as the argument
  app.setLoginItemSettings({
    openAtLogin: !!settings.autoStart, name: APP_NAME,
    // a packaged .exe starts the app by itself; only the dev runner (electron.exe .) needs the folder
    path: process.execPath, args: process.defaultApp ? [app.getAppPath()] : [],
  });
}

function publicSettings() {
  const a = activeProvider();
  return { ...settings, chatOnly: CHAT_ONLY, hotkeyMod: hotkeyMod(), hotkeyFailed, hasKey: !!a && AI.usable(a), activeName: a ? a.name : '', activeModel: a ? a.model : '',
    activeMode: a && a.type === 'gemini' ? a.mode : '', hasGemini: providers.some((p) => p.type === 'gemini' && AI.usable(p)) };
}

function applyProxy() {
  const rules = (settings.proxy || '').trim();
  session.defaultSession.setProxy(rules ? { proxyRules: rules, proxyBypassRules: '<local>' } : { mode: 'direct' });
}

// ---------------------------------------------------------------- window
function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  const saved = settings.winSize || {};   // the user can resize the chat; remember it
  const W = clampW(saved.w || 420), H = clampH(saved.h || Math.min(700, workArea.height - 20));
  win = new BrowserWindow({
    width: W, height: H,
    x: workArea.x + workArea.width - W - 20, y: workArea.y + workArea.height - H,
    transparent: true, frame: false, resizable: false, hasShadow: false,
    skipTaskbar: true, alwaysOnTop: true, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: false },
  });
  win.setAlwaysOnTop(true, 'floating');
  win.setIgnoreMouseEvents(true, { forward: true });   // transparent area clicks pass through
  win.loadFile('index.html');
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.once('ready-to-show', () => win.showInactive());
}

function trayIcon() {
  // 16x16 BGRA bitmap: a teal circle, drawn in code so no icon file is needed
  const s = 16, buf = Buffer.alloc(s * s * 4);
  for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
    const d = Math.hypot(x - 7.5, y - 7.5), i = (y * s + x) * 4;
    if (d < 7.5) { buf[i] = 0xb4; buf[i + 1] = 0xa8; buf[i + 2] = 0x14; buf[i + 3] = 255; }
    if (d < 2.2 && y < 9) { buf[i] = buf[i + 1] = buf[i + 2] = 255; }
  }
  return nativeImage.createFromBitmap(buf, { width: s, height: s });
}

function createTray() {
  tray = new Tray(trayIcon());
  tray.setToolTip(`${EDITION.appName || 'Pip'} - AI office buddy`);
  tray.on('click', toggle);
  refreshTray();
}

// ---- global shortcut keys: the modifier is a setting, so two buddy apps on one PC don't fight over the same keys
const HOTKEY_MODS = { 'Ctrl+Alt': 'Control+Alt', 'Ctrl+Alt+Shift': 'Control+Alt+Shift', 'Ctrl+Shift': 'Control+Shift', 'Alt+Shift': 'Alt+Shift' };
const hotkeyMod = () => (HOTKEY_MODS[settings.hotkeyMod] ? settings.hotkeyMod : 'Ctrl+Alt');
let hotkeyFailed = [];
function registerHotkeys() {
  globalShortcut.unregisterAll();
  const m = HOTKEY_MODS[hotkeyMod()];
  const keys = {
    Space: toggle,
    V: () => { win.show(); win.webContents.send('ui:ptt'); },
    ...(CHAT_ONLY ? {} : { C: () => { win.show(); win.webContents.send('ui:clipboard'); } }),
    S: () => { win.show(); win.webContents.send('ui:open', 'settings'); },
  };
  hotkeyFailed = [];
  for (const [k, fn] of Object.entries(keys)) {
    let ok = false;
    try { ok = globalShortcut.register(`${m}+${k}`, fn); } catch { }
    if (!ok) hotkeyFailed.push(`${hotkeyMod()}+${k}`);   // another app already owns it
  }
}

function refreshTray() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Show / hide  (${hotkeyMod()}+Space)`, click: toggle },
    { label: 'Settings / API keys', click: () => { win.show(); win.webContents.send('ui:open', 'settings'); } },
    { label: 'Start with Windows', type: 'checkbox', checked: !!settings.autoStart,
      click: (item) => { saveSettings({ autoStart: item.checked }); win.webContents.send('ui:settings'); } },
    { label: 'Reset position', click: resetPosition },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]));
}

function toggle() {
  if (win.isVisible()) win.hide();
  else { win.show(); win.webContents.send('ui:open', 'chat'); }
}

// window size limits (the chat panel fills the window above the character)
const MIN_W = 360, MIN_H = 460;
const clampW = (w) => Math.round(Math.max(MIN_W, Math.min(w, screen.getPrimaryDisplay().workArea.width - 20)));
const clampH = (h) => Math.round(Math.max(MIN_H, Math.min(h, screen.getPrimaryDisplay().workArea.height - 10)));

// resize keeping the bottom-right corner (where the character stands) in place
function setSizeAnchored(w, h) {
  const [x, y] = win.getPosition(), [ow, oh] = win.getSize();
  w = clampW(w); h = clampH(h);
  win.setBounds({ x: x + ow - w, y: y + oh - h, width: w, height: h });
}

function resetPosition() {
  const { workArea } = screen.getPrimaryDisplay();
  const [W, H] = win.getSize();
  win.setPosition(workArea.x + workArea.width - W - 20, workArea.y + workArea.height - H);
}

// ---------------------------------------------------------------- AI (see providers.js)
// Streams the answer text to the renderer via 'ai:chunk'.
async function ask(req) {
  const send = (t) => win && win.webContents.send('ai:chunk', { id: req.id, text: t });
  const t0 = Date.now();
  try {
    const r = await AI.ask(providers, settings.activeProvider, settings.fallback, req, send);
    logReply({ ok: true, provider: r.provider, voice: !!req.audio, ms: Date.now() - t0, chars: (r.text || '').length, end: (r.text || '').trim().slice(-40) });
    return r;
  } catch (e) {
    logReply({ ok: false, voice: !!req.audio, ms: Date.now() - t0, error: String(e.message).slice(0, 300) });
    throw e;
  }
}

// diagnostics: one line per AI reply in %APPDATA%\officeauto-buddy\ai-log.jsonl (last 200 kept)
function logReply(entry) {
  try {
    const f = path.join(app.getPath('userData'), 'ai-log.jsonl');
    const lines = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-199) : [];
    lines.push(JSON.stringify({ t: new Date().toISOString(), ...entry }));
    fs.writeFileSync(f, lines.join('\n') + '\n');
  } catch { }
}

// ---------------------------------------------------------------- natural voices (Microsoft neural TTS via edge-tts)
// Gives Burmese a real voice (Windows has none). Needs Python + `pip install edge-tts`; otherwise Pip uses Windows voices.
let ttsOk = null;
function ttsAvailable() {
  if (ttsOk !== null) return Promise.resolve(ttsOk);
  return new Promise((resolve) => {
    const p = spawn(PYTHON, ['-m', 'edge_tts', '--version'], { windowsHide: true });
    p.on('error', () => resolve(ttsOk = false));
    p.on('close', (code) => resolve(ttsOk = code === 0));
  });
}
// One long-running Python helper (tts_worker.py) does all the speech, so there is no
// process start-up per sentence; requests are answered by id, several at once.
let ttsProc = null, ttsSeq = 0;
const ttsPending = new Map();
function ttsWorker() {
  if (ttsProc) return ttsProc;
  ttsProc = spawn(PYTHON, ['-u', path.join(__dirname, 'tts_worker.py')], { windowsHide: true });
  let buf = '';
  ttsProc.stdout.setEncoding('utf8');
  ttsProc.stdout.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      try {
        const r = JSON.parse(line), p = ttsPending.get(r.id);
        if (!p) continue;
        ttsPending.delete(r.id);
        p.done(r.ok ? { ok: true, url: 'data:audio/mpeg;base64,' + r.b64 } : { ok: false, error: r.error || 'no audio' });
      } catch { }
    }
  });
  const reset = () => {
    ttsProc = null;
    for (const p of ttsPending.values()) p.done({ ok: false, error: 'voice helper stopped' });
    ttsPending.clear();
  };
  ttsProc.on('exit', reset);
  ttsProc.on('error', reset);
  return ttsProc;
}
// open the voice connections now (called when the user asks something), so they are ready for the reply
function ttsWarm() {
  if (settings.naturalVoice === false || ttsOk === false) return;
  try { ttsWorker().stdin.write('{"warm": true}\n'); } catch { }
}
// a new question cancels the voice of the old answer: sentences still waiting in the helper are dropped,
// so they don't queue up in front of the new answer (that made the voice go silent after quick questions)
function ttsCancel() {
  ttsGenMain++;
  for (const [id, p] of ttsPending) if (p.gen < ttsGenMain) { ttsPending.delete(id); p.done({ ok: false, error: 'cancelled' }); }
  if (ttsProc) { try { ttsProc.stdin.write(JSON.stringify({ cancel: ttsGenMain }) + '\n'); } catch { } }
}
let ttsGenMain = 0;
function ttsSpeak({ text, voice, rate, pitch }) {
  return new Promise((resolve) => {
    if (!/^[a-z]{2}-[A-Z]{2}-[A-Za-z]+Neural$/.test(voice || '')) return resolve({ ok: false, error: 'bad voice' });
    const r = /^[+-]\d{1,2}%$/.test(rate || '') ? rate : '+0%', pt = /^[+-]\d{1,2}Hz$/.test(pitch || '') ? pitch : '+0Hz';
    const id = ++ttsSeq;
    ttsPending.set(id, { done: resolve, gen: ttsGenMain });
    setTimeout(() => { const p = ttsPending.get(id); if (p) { ttsPending.delete(id); p.done({ ok: false, error: 'voice timeout' }); } }, 20000);
    try { ttsWorker().stdin.write(JSON.stringify({ id, gen: ttsGenMain, text: String(text).slice(0, 1200), voice, rate: r, pitch: pt }) + '\n'); }
    catch (e) { ttsPending.delete(id); resolve({ ok: false, error: e.message }); }
  });
}

// ---------------------------------------------------------------- files -> Gemini parts
const TEXT_EXT = ['.txt', '.md', '.csv', '.json', '.log', '.xml', '.html', '.ps1', '.py', '.js', '.sql'];
const MIME = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

async function readFileForAI(p) {
  const ext = path.extname(p).toLowerCase(), name = path.basename(p);
  const a = activeProvider();
  const viaRelay = a && a.type === 'gemini' && a.mode !== 'direct';
  const limit = viaRelay ? 2.8 * 1024 * 1024 : 15 * 1024 * 1024;   // the relay has a small request limit
  if (ext === '.docx') {
    const mammoth = require('mammoth');
    const { value } = await mammoth.extractRawText({ path: p });
    return { name, text: value.slice(0, 150000) };
  }
  if (['.xlsx', '.xlsm', '.xls', '.csv'].includes(ext)) {
    const tables = ext === '.csv' ? [csvTable(fs.readFileSync(p, 'utf8'), path.basename(p, ext))] : await excelTables(p);
    if (!tables.some(t => t.rows.length)) throw new Error(`${name} has no data rows.`);
    return { name, path: p, text: tablesToText(tables), tables };
  }
  if (TEXT_EXT.includes(ext)) return { name, text: fs.readFileSync(p, 'utf8').slice(0, 150000) };
  if (MIME[ext]) {
    const size = fs.statSync(p).size;
    if (size > limit) throw new Error(`${name} is ${(size / 1048576).toFixed(1)} MB - too big (max ${(limit / 1048576).toFixed(1)} MB${viaRelay ? ' through the Gemini relay' : ''}).`);
    return { name, inline: { mimeType: MIME[ext], data: fs.readFileSync(p).toString('base64') } };
  }
  throw new Error(`Can't read ${ext} files yet. Try Excel, CSV, PDF, DOCX, TXT or an image.`);
}

// ---------------------------------------------------------------- spreadsheets -> tables
// A table is { sheet, columns: [..], rows: [[..], ..] }. The renderer charts from these real
// values; the AI only gets a text preview and picks columns.
const MAX_ROWS = 20000;

function cellValue(v) {
  if (v === null || v === undefined) return '';
  if (Object.prototype.toString.call(v) === '[object Date]') return isNaN(v) ? '' : v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if ('result' in v) return cellValue(v.result);                       // formula
    if (Array.isArray(v.richText)) return v.richText.map(r => r.text).join('');
    if ('text' in v) return String(v.text);                              // hyperlink
    if ('error' in v) return '';
    return '';
  }
  return v;
}

function toTable(sheet, grid) {
  grid = grid.filter(r => r.some(c => c !== ''));
  if (!grid.length) return { sheet, columns: [], rows: [] };
  const width = Math.max(...grid.map(r => r.length));
  const columns = Array.from({ length: width }, (_, i) => String(grid[0][i] ?? '').trim() || `Column ${i + 1}`);
  const rows = grid.slice(1, MAX_ROWS + 1).map(r => Array.from({ length: width }, (_, i) => r[i] ?? ''));
  return { sheet, columns, rows, truncated: grid.length - 1 > MAX_ROWS };
}

async function excelTables(p) {
  let file = p;
  if (path.extname(p).toLowerCase() === '.xls') file = await xlsToXlsx(p);   // old format: let Excel convert it
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(fs.readFileSync(file)); }
  catch (e) { throw new Error(`Couldn't read ${path.basename(p)}: ${e.code === 'EBUSY' ? 'file is locked' : e.message}`); }
  const tables = [];
  wb.eachSheet(ws => {
    if (tables.length >= 5) return;
    const grid = [];
    ws.eachRow({ includeEmpty: false }, row => {
      const vals = row.values.slice(1).map(cellValue);    // row.values is 1-based
      grid.push(vals);
    });
    const t = toTable(ws.name, grid);
    if (t.rows.length) tables.push(t);
  });
  return tables;
}

function xlsToXlsx(p) {
  const out = path.join(app.getPath('temp'), `pip-${Date.now()}.xlsx`);
  const ps = `$x=New-Object -ComObject Excel.Application;$x.DisplayAlerts=$false;$w=$x.Workbooks.Open([string]'${p.replace(/'/g, "''")}',0,$true);$w.SaveAs([string]'${out}',51);$w.Close($false);$x.Quit()`;
  return new Promise((resolve, reject) => {
    const c = spawn(path.join(process.env.WINDIR, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-Command', ps], { windowsHide: true });
    c.on('close', () => fs.existsSync(out) ? resolve(out) : reject(new Error('Old .xls format needs Microsoft Excel - or save it as .xlsx first.')));
  });
}

function csvTable(text, sheet) {
  const rows = [];
  let row = [], cell = '', q = false;
  const delim = (text.split('\n')[0].match(/;/g) || []).length > (text.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return toTable(sheet, rows.map(r => r.map(c => c.trim())));
}

const csvCell = v => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

function tablesToText(tables) {
  let budget = 60000;
  return tables.map(t => {
    const head = `### Sheet "${t.sheet}": ${t.rows.length}${t.truncated ? '+' : ''} rows. Columns: ${t.columns.join(' | ')}`;
    const lines = [t.columns.map(csvCell).join(',')];
    for (const r of t.rows) {
      const line = r.map(csvCell).join(',');
      if (budget - line.length < 0) { lines.push(`... (${t.rows.length - lines.length + 1} more rows not shown - Pip has them all for charts)`); break; }
      budget -= line.length; lines.push(line);
    }
    return head + '\n' + lines.join('\n');
  }).join('\n\n');
}

// Excel's own "Recent" list (registry MRU), newest first, only files that still exist.
function recentExcelFiles() {
  const ps = "Get-ChildItem 'HKCU:\\Software\\Microsoft\\Office' -EA SilentlyContinue | % { @((Join-Path $_.PSPath 'Excel\\File MRU')) + @(Get-ChildItem (Join-Path $_.PSPath 'Excel\\User MRU') -EA SilentlyContinue | % { Join-Path $_.PSPath 'File MRU' }) } | ? { Test-Path $_ } | % { (Get-ItemProperty $_).PSObject.Properties | ? Name -like 'Item*' | Sort-Object { [int]($_.Name -replace '\\D','') } | % { ($_.Value -split '\\*')[-1] } }";
  return new Promise(resolve => {
    const c = spawn(path.join(process.env.WINDIR, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-Command', ps], { windowsHide: true });
    let out = '';
    c.stdout.on('data', d => out += d);
    c.on('close', () => resolve(out.split(/\r?\n/).map(s => s.trim())
      .filter((p, i, a) => p && a.indexOf(p) === i && /\.(xlsx|xlsm|xls|csv)$/i.test(p) && fs.existsSync(p)).slice(0, 6)));
  });
}

// Path of the workbook currently open in Excel (if any). Uses the running Excel via COM.
function activeExcelPath() {
  const ps = "try{$x=[Runtime.InteropServices.Marshal]::GetActiveObject('Excel.Application');$w=$x.ActiveWorkbook;if($w){[Console]::Out.Write($w.FullName+'|'+$w.Saved)}}catch{}";
  return new Promise(resolve => {
    const c = spawn(path.join(process.env.WINDIR, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-Command', ps], { windowsHide: true });
    let out = '';
    c.stdout.on('data', d => out += d);
    c.on('close', () => {
      const [full, saved] = out.trim().split('|');
      if (!full) return resolve({ open: false });
      if (!/[\\/]/.test(full)) return resolve({ open: true, unsaved: true, name: full });   // "Book1" - never saved
      resolve({ open: true, path: full, name: path.basename(full), saved: saved === 'True' });
    });
  });
}

// ---------------------------------------------------------------- OfficeAuto bridge
function officeConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch { return {}; }
}
const expand = p => String(p || '').replace(/%([^%]+)%/g, (_, v) => process.env[v] || '');

function todayStamp() {
  const d = new Date(), z = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}

// programs Pip may open on request (fixed list - the AI never runs arbitrary commands)
const APPS = {
  excel: 'excel', word: 'winword', powerpoint: 'powerpnt', outlook: 'outlook', notepad: 'notepad',
  calculator: 'calc', explorer: 'explorer', edge: 'msedge', chrome: 'chrome', teams: 'ms-teams:',
  paint: 'mspaint', snip: 'ms-screenclip:',
};

// programs Pip may close (process names). Explorer is left out on purpose: closing it kills the taskbar.
const CLOSE_EXE = {
  excel: 'EXCEL.EXE', word: 'WINWORD.EXE', powerpoint: 'POWERPNT.EXE', outlook: 'OUTLOOK.EXE', notepad: 'Notepad.exe',
  calculator: 'CalculatorApp.exe', edge: 'msedge.exe', chrome: 'chrome.exe', teams: 'ms-teams.exe', paint: 'mspaint.exe', snip: 'SnippingTool.exe',
};

const PS_EXE = path.join(process.env.WINDIR || 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe');
// runs a PowerShell script (passed encoded, so quotes survive) and returns its text output
function runPS(script, timeoutMs = 60000, env = {}) {
  return new Promise((resolve) => {
    const full = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ProgressPreference = "SilentlyContinue"\n' + script;
    let ps;
    try {
      ps = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(full, 'utf16le').toString('base64')],
        { windowsHide: true, env: { ...process.env, ...env } });
    } catch (e) { return resolve({ ok: false, code: -1, out: e.message }); }
    let out = '', timedOut = false;
    ps.stdout.setEncoding('utf8'); ps.stderr.setEncoding('utf8');
    ps.stdout.on('data', (d) => { out += d; }); ps.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => { timedOut = true; ps.kill(); }, timeoutMs);
    ps.on('error', (e) => { clearTimeout(t); resolve({ ok: false, code: -1, out: e.message }); });
    ps.on('close', (code) => { clearTimeout(t); resolve({ ok: code === 0 && !timedOut, code, out: out.trim() + (timedOut ? `\n(stopped after ${timeoutMs / 1000} s)` : '') }); });
  });
}

// ---- any installed program: the Start menu list (desktop programs + Store apps), launched via shell:AppsFolder
let appIndex = null, appIndexAt = 0;
async function loadAppIndex(force = false) {
  if (appIndex && !force && Date.now() - appIndexAt < 10 * 60e3) return appIndex;
  const r = await runPS('Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress', 30000);
  try { let a = JSON.parse(r.out); if (!Array.isArray(a)) a = [a]; appIndex = a.filter((x) => x && x.Name && x.AppID); appIndexAt = Date.now(); }
  catch { appIndex = appIndex || []; }
  return appIndex;
}
const normName = (s) => String(s).toLowerCase().replace(/[^a-z0-9\u1000-\u109f]+/g, '');
function findApp(list, name) {
  const n = normName(name);
  if (n.length < 2) return null;
  const c = list.filter((a) => !/uninstall|readme|release notes|documentation|manual|website|help$/i.test(a.Name))
    .map((a) => ({ a, k: normName(a.Name) })).sort((x, y) => x.k.length - y.k.length);   // shortest name first ("Excel" before "Excel Viewer")
  const hit = c.find((x) => x.k === n) || c.find((x) => x.k.startsWith(n)) || c.find((x) => x.k.includes(n))
    || c.find((x) => x.k.length >= 4 && n.includes(x.k));
  return hit ? hit.a : null;
}

const { commandRisk } = require('./commands');   // advisory label; every command requires native confirmation

const ALLOWED_TASKS = ['Organize', 'Backup', 'CleanTemp', 'Morning', 'DailyNote', 'ToPdf', 'Duplicates'];

function runTask(task, folder) {
  return new Promise((resolve) => {
    if (!ALLOWED_TASKS.includes(task)) return resolve({ ok: false, out: 'Unknown task ' + task });
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Task', task];
    if (folder) args.push('-Folder', folder);
    const ps = spawn(path.join(process.env.WINDIR, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'), args, { windowsHide: true });
    let out = '';
    ps.stdout.on('data', d => out += d); ps.stderr.on('data', d => out += d);
    ps.on('close', code => resolve({ ok: code === 0, out: out.trim().split(/\r?\n/).slice(-6).join('\n') }));
  });
}

// ---------------------------------------------------------------- Office files (Excel table / Word / PowerPoint)
function runOfficeScript(script, args, payload) {
  return new Promise((resolve) => {
    const json = path.join(app.getPath('temp'), `pip-office-${Date.now()}.json`);
    fs.writeFileSync(json, JSON.stringify(payload), 'utf8');
    const ps = spawn(path.join(process.env.WINDIR, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, script), ...args, '-Json', json], { windowsHide: true });
    let out = '';
    ps.stdout.on('data', (d) => out += d); ps.stderr.on('data', (d) => out += d);
    ps.on('close', () => {
      fs.rmSync(json, { force: true });
      const [status, msg] = out.trim().split('|');
      resolve(status === 'OK' ? { ok: true, msg } : { ok: false, error: msg || out.trim().slice(0, 200) || 'failed' });
    });
  });
}

// ---------------------------------------------------------------- reminders (survive restarts)
const REM_FILE = () => path.join(app.getPath('userData'), 'reminders.json');
let reminders = [];
function loadReminders() { try { reminders = JSON.parse(fs.readFileSync(REM_FILE(), 'utf8')); } catch { reminders = []; } }
function saveReminders() { fs.writeFileSync(REM_FILE(), JSON.stringify(reminders.filter(r => !r.done || Date.now() - r.at < 864e5), null, 2)); }
function addReminder(at, text) {
  const r = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: Number(at), text: String(text).slice(0, 300), done: false };
  reminders.push(r); saveReminders();
  return r;
}
function checkReminders() {
  const now = Date.now();
  let changed = false;
  for (const r of reminders) {
    if (r.done || r.at > now) continue;
    r.done = true; changed = true;
    const late = now - r.at > 10 * 60 * 1000;
    if (win) { if (!win.isVisible()) win.showInactive(); win.webContents.send('reminder:due', { ...r, late }); }
    if (Notification.isSupported()) new Notification({ title: '⏰ Reminder' + (late ? ' (missed)' : ''), body: r.text }).show();
  }
  if (changed) saveReminders();
}

// ---------------------------------------------------------------- IPC
function registerIpc() {
  ipcMain.on('win:ignore', (_e, ignore) => win.setIgnoreMouseEvents(ignore, { forward: true }));
  ipcMain.on('win:move', (_e, { x, y }) => win.setPosition(Math.round(x), Math.round(y)));
  // drag the window by following the real OS cursor (renderer coordinates lag while the window moves)
  let drag = null, lastDrag = { t: 0, moved: false };
  ipcMain.on('drag:start', () => {
    const c = screen.getCursorScreenPoint(), [wx, wy] = win.getPosition();
    if (drag) clearInterval(drag.timer);
    // a press right after a drag that moved = Chromium restarting the same drag, never a click
    const continued = lastDrag.moved && Date.now() - lastDrag.t < 250;
    drag = { cx: c.x, cy: c.y, wx, wy, moved: false, continued };
    drag.timer = setInterval(() => {
      const p = screen.getCursorScreenPoint(), dx = p.x - drag.cx, dy = p.y - drag.cy;
      if (!drag.moved && Math.hypot(dx, dy) > 4) { drag.moved = true; win.webContents.send('drag:moved'); }
      if (drag.moved) win.setPosition(drag.wx + dx, drag.wy + dy);
    }, 12);
  });
  // free resize from the grip at the panel's top-left corner, following the real cursor
  let rz = null;
  ipcMain.on('resize:start', () => {
    const c = screen.getCursorScreenPoint(), [w, h] = win.getSize();
    if (rz) clearInterval(rz.timer);
    rz = { cx: c.x, cy: c.y, w, h };
    rz.timer = setInterval(() => {
      const p = screen.getCursorScreenPoint();
      setSizeAnchored(rz.w - (p.x - rz.cx), rz.h - (p.y - rz.cy));
    }, 16);
  });
  ipcMain.handle('resize:end', () => {
    if (rz) { clearInterval(rz.timer); rz = null; }
    const [w, h] = win.getSize();
    saveSettings({ winSize: { w, h } });
    return { w, h };
  });
  // expand / restore button: big size <-> the user's normal size
  ipcMain.handle('win:expand', (_e, on) => {
    const wa = screen.getPrimaryDisplay().workArea;
    if (on) setSizeAnchored(Math.min(820, wa.width - 40), wa.height - 10);
    else setSizeAnchored((settings.winSize || {}).w || 420, (settings.winSize || {}).h || Math.min(700, wa.height - 20));
    return win.getSize();
  });
  ipcMain.handle('drag:end', () => {
    if (!drag) return { moved: false };
    clearInterval(drag.timer);
    const p = screen.getCursorScreenPoint();
    const moved = drag.moved || drag.continued || Math.hypot(p.x - drag.cx, p.y - drag.cy) > 4;
    lastDrag = { t: Date.now(), moved };
    drag = null;
    return { moved };
  });
  ipcMain.on('win:hide', () => win.hide());
  ipcMain.on('win:show', () => { if (!win.isVisible()) win.showInactive(); });
  ipcMain.handle('office:make', async (_e, { kind, payload }) => {
    if (CHAT_ONLY) return NO_TOOLS;
    const r = await runOfficeScript('office-make.ps1', ['-Kind', kind], payload);
    if (r.ok || kind !== 'ppt') return r;
    // no PowerPoint (or its automation failed): build the .pptx file ourselves and open it
    try {
      const out = await require('./pptx-make')(payload, app.getPath('documents'));
      const openErr = await shell.openPath(out.file);
      if (openErr) shell.showItemInFolder(out.file);
      return { ok: true, msg: `${path.basename(out.file)} (${out.slides} slides, saved in Documents\\Presentations)`, saved: true };
    } catch (e) { return { ok: false, error: r.error + ' / ' + (e.message || e) }; }
  });
  ipcMain.handle('clip:read', () => {
    let img = clipboard.readImage(), image = null;
    if (!img.isEmpty()) {
      if (img.getSize().width > 1600) img = img.resize({ width: 1600 });
      image = img.toPNG().toString('base64');
    }
    return { text: clipboard.readText(), image };
  });
  ipcMain.handle('remind:add', (_e, { at, text }) => addReminder(at, text));
  ipcMain.handle('remind:list', () => reminders.filter(r => !r.done).sort((a, b) => a.at - b.at));
  ipcMain.handle('remind:remove', (_e, id) => { reminders = reminders.filter(r => r.id !== id); saveReminders(); return true; });
  ipcMain.handle('win:pos', () => win.getPosition());
  ipcMain.handle('settings:get', () => publicSettings());
  ipcMain.handle('settings:set', (_e, patch) => {
    const oldMod = hotkeyMod();
    saveSettings(patch);
    if (hotkeyMod() !== oldMod) registerHotkeys();
    refreshTray(); return publicSettings();
  });
  ipcMain.handle('ai:ask', async (_e, req) => {
    try { const r = await ask(req); return { ok: true, ...r }; } catch (err) { return { ok: false, error: String(err.message || err) }; }
  });
  ipcMain.handle('providers:list', () => ({ list: publicProviders(), presets: AI.PRESETS }));
  ipcMain.handle('providers:save', (_e, draft) => { const p = saveProvider(draft); return { id: p.id, list: publicProviders(), settings: publicSettings() }; });
  ipcMain.handle('providers:delete', (_e, id) => {
    providers = providers.filter((p) => p.id !== id);
    if (settings.activeProvider === id) settings.activeProvider = providers[0]?.id || '';
    saveSettings(); return { list: publicProviders(), settings: publicSettings() };
  });
  ipcMain.handle('providers:activate', (_e, id) => { saveSettings({ activeProvider: id }); return { list: publicProviders(), settings: publicSettings() }; });
  ipcMain.handle('providers:test', (_e, { draft, keysText }) => AI.test(draftProvider(draft), keysText));
  ipcMain.handle('providers:models', (_e, { draft, keysText }) => AI.listModels(draftProvider(draft), keysText));
  ipcMain.handle('file:read', async (_e, p) => {
    try { return { ok: true, ...(await readFileForAI(p)) }; } catch (err) { return { ok: false, error: String(err.message || err) }; }
  });
  ipcMain.handle('file:pick', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Documents', extensions: ['xlsx', 'xlsm', 'xls', 'csv', 'pdf', 'docx', 'txt', 'md', 'json', 'log', 'png', 'jpg', 'jpeg', 'webp'] }] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('folder:pick', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('task:run', (_e, { task, folder }) => CHAT_ONLY ? NO_TOOLS : runTask(task, folder));
  ipcMain.handle('note:today', () => {
    const p = path.join(expand(officeConfig().NotesFolder || '%USERPROFILE%\\Documents\\DailyNotes'), todayStamp() + '.md');
    return fs.existsSync(p) ? { ok: true, path: p, text: fs.readFileSync(p, 'utf8') } : { ok: false, path: p };
  });
  ipcMain.handle('open:url', async (_e, url) => {
    if (CHAT_ONLY) return NO_TOOLS;
    let u;
    try { u = new URL(url); } catch { return { ok: false, error: 'Bad link: ' + url }; }
    if (u.protocol === 'ms-settings:') {   // a Windows Settings page
      await shell.openExternal(u.href);
      return { ok: true, label: 'Settings: ' + u.pathname };
    }
    if (!['https:', 'http:'].includes(u.protocol)) return { ok: false, error: 'Only web links and Windows Settings pages can be opened.' };
    await shell.openExternal(u.href);
    return { ok: true, label: u.hostname.replace(/^www\./, '') };
  });
  ipcMain.handle('open:app', async (_e, name) => {
    if (CHAT_ONLY) return NO_TOOLS;
    const key = String(name).toLowerCase().trim();
    const target = APPS[key];
    if (target) {
      // "start" resolves App Paths (excel, winword...) and URI schemes (ms-teams:, ms-screenclip:)
      spawn('cmd.exe', ['/d', '/s', '/c', `start "" ${target}`],
        { windowsHide: true, detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
      return { ok: true, label: key };
    }
    // anything else installed: look it up in the Start menu (refresh the list once if it's not there)
    let app = findApp(await loadAppIndex(), name);
    if (!app) app = findApp(await loadAppIndex(true), name);
    if (!app) return { ok: false, error: `I couldn't find "${name}" on this PC. Is it installed? (I look in the Start menu.)` };
    spawn(path.join(process.env.WINDIR, 'explorer.exe'), [`shell:AppsFolder\\${app.AppID}`], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, label: app.Name };
  });
  ipcMain.handle('close:app', async (_e, name) => {
    if (CHAT_ONLY) return NO_TOOLS;
    const key = String(name).toLowerCase().trim();
    const exe = CLOSE_EXE[key];
    if (exe) {
      // no /F: Windows asks the program to close normally, so unsaved work still gets a "Save?" prompt
      const r = await new Promise((resolve) => {
        const tk = spawn(path.join(process.env.WINDIR, 'System32', 'taskkill.exe'), ['/IM', exe], { windowsHide: true });
        tk.on('close', (code) => resolve(code === 0));
      });
      return r ? { ok: true, label: key } : { ok: false, error: `${key} doesn't seem to be open.` };
    }
    // any other program with a window: ask it to close (like clicking X). Windows itself and this app are never touched.
    const r = await runPS(`
      $n = $env:PIP_CLOSE; $self = ${process.pid}
      $keep = 'explorer','dwm','winlogon','csrss','lsass','services','svchost','system','smss','wininit','sihost','fontdrvhost','searchhost','startmenuexperiencehost','shellexperiencehost','textinputhost','ctfmon','electron','tom-eaindra','msedgewebview2','securityhealthservice'
      $p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.Id -ne $self -and ($keep -notcontains $_.ProcessName.ToLower()) -and
        ($_.ProcessName -like "*$n*" -or $_.MainWindowTitle -like "*$n*" -or $_.Description -like "*$n*" -or $_.Product -like "*$n*") }
      if (-not $p) { 'NONE'; exit }
      $p | ForEach-Object { [void]$_.CloseMainWindow(); if ($_.MainWindowTitle) { $_.MainWindowTitle } else { $_.ProcessName } } | Select-Object -Unique`, 20000, { PIP_CLOSE: String(name).replace(/[*?[\]`]/g, '').trim() });
    const names = r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!names.length || names[0] === 'NONE') return { ok: false, error: `"${name}" doesn't seem to be open.` };
    return { ok: true, label: names.join(', ') };
  });
  // AI commands: every invocation requires independent native user confirmation.
  ipcMain.handle('cmd:risk', (_e, cmd) => commandRisk(cmd));
  ipcMain.handle('cmd:run', async (event, { cmd } = {}) => {
    if (CHAT_ONLY) return NO_TOOLS;
    if (settings.allowCommands === false) return { ok: false, out: 'Running commands is turned off in Settings.' };
    if (typeof cmd !== 'string' || !cmd.trim() || cmd.length > 4000) {
      return { ok: false, out: 'Invalid command or command too long to review safely.' };
    }
    // The renderer/AI cannot supply approval. Native dialog binds consent to this invocation.
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner || owner.isDestroyed()) return { ok: false, denied: true, out: 'Command not approved.' };
    const { response } = await dialog.showMessageBox(owner, {
      type: 'warning',
      title: 'Approve PowerShell command',
      message: 'Run this exact command on your computer?',
      detail: cmd,
      buttons: ['Cancel', 'Run'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (response !== 1) return { ok: false, denied: true, out: 'Not approved by the user.' };
    const r = await runPS(cmd, 60000);
    fs.appendFile(path.join(app.getPath('userData'), 'commands.log'),
      `${new Date().toISOString()}\tapproved\texit ${r.code}\t${String(cmd).replace(/\s+/g, ' ')}\n`, () => { });
    return { ...r, out: r.out.length > 4000 ? r.out.slice(0, 4000) + '\n...(cut)' : r.out };
  });
  ipcMain.handle('tts:available', () => ttsAvailable());
  // ---- self-update (editions only)
  ipcMain.handle('app:ready', () => { UPD.markHealthy(); return bootInfo || {}; });
  ipcMain.handle('update:info', () => ({ ...UPD.info(), auto: settings.autoUpdate !== false }));
  ipcMain.handle('update:check', () => UPD.check().catch((e) => ({ enabled: UPD.enabled, error: String(e.message || e) })));
  ipcMain.handle('update:apply', async () => {
    const r = await UPD.apply();
    if (r.updated) setTimeout(() => { app.relaunch(); app.exit(0); }, 1500);   // restart into the new version
    return r;
  });
  ipcMain.handle('tts:speak', (_e, req) => ttsSpeak(req));
  ipcMain.on('tts:warm', () => ttsWarm());
  ipcMain.on('tts:cancel', () => ttsCancel());
  ipcMain.handle('excel:active', () => activeExcelPath());
  ipcMain.handle('excel:recent', () => recentExcelFiles());
  ipcMain.handle('excel:chart', (_e, chart) => new Promise((resolve) => {
    const json = path.join(app.getPath('temp'), `pip-chart-${Date.now()}.json`);
    fs.writeFileSync(json, JSON.stringify(chart), 'utf8');
    const ps = spawn(path.join(process.env.WINDIR, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'excel-chart.ps1'), '-Json', json], { windowsHide: true });
    let out = '';
    ps.stdout.on('data', (d) => out += d); ps.stderr.on('data', (d) => out += d);
    ps.on('close', () => {
      fs.rmSync(json, { force: true });
      const [status, a, b] = out.trim().split('|');
      resolve(status === 'OK' ? { ok: true, sheet: a, book: b } : { ok: false, error: a || out.trim().slice(0, 200) || 'Excel chart failed' });
    });
  }));
  ipcMain.handle('clip:image', (_e, dataUrl) => { clipboard.writeImage(nativeImage.createFromDataURL(dataUrl)); return true; });
  ipcMain.handle('file:savePng', async (_e, { dataUrl, name }) => {
    const r = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('documents'), name), filters: [{ name: 'PNG image', extensions: ['png'] }] });
    if (r.canceled) return null;
    fs.writeFileSync(r.filePath, Buffer.from(dataUrl.split(',')[1], 'base64'));
    return r.filePath;
  });
  ipcMain.handle('clip:write', (_e, t) => { clipboard.writeText(t); return true; });
  const mailTo = (to) => (/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(String(to || '')) ? String(to) : '');
  ipcMain.handle('mail:draft', (_e, { subject, body, to }) =>
    shell.openExternal(`mailto:${encodeURIComponent(mailTo(to))}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body.slice(0, 1800))}`));
  // Gmail compose in the default browser with To / Subject / Body filled in - the user just presses Send
  ipcMain.handle('mail:gmail', (_e, { to, subject, body }) =>
    shell.openExternal('https://mail.google.com/mail/?view=cm&fs=1'
      + (mailTo(to) ? '&to=' + encodeURIComponent(mailTo(to)) : '')
      + '&su=' + encodeURIComponent(String(subject || '').slice(0, 200))
      + '&body=' + encodeURIComponent(String(body || '').slice(0, 6000))));
}

// ---------------------------------------------------------------- app lifecycle
// let character sounds play for reminders even before the user clicked anything
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (win) { win.show(); win.webContents.send('ui:open', 'chat'); } });

app.whenReady().then(() => {
  app.setAppUserModelId(EDITION.appId || 'OfficeAuto.Pip');   // so Windows notifications show our name
  bootInfo = UPD.bootCheck();
  if (bootInfo && bootInfo.rolledBack) { app.relaunch(); app.exit(0); return; }   // new version failed twice: back to the old one
  loadSettings();
  applyProxy();
  applyAutoStart();
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'media'));
  registerIpc();
  createWindow();
  createTray();
  registerHotkeys();
  loadReminders();
  ttsAvailable().then((ok) => { if (ok && settings.naturalVoice !== false) ttsWarm(); });   // start the voice helper + open its connections
  setInterval(checkReminders, 15000);
  setTimeout(checkReminders, 5000);
  if (UPD.enabled) {   // editions: look for updates 60 s after start, then every hour (GitHub allows 60 checks/hour)
    const autoUpdate = async () => {
      if (settings.autoUpdate === false) return;
      const c = await UPD.check().catch(() => null);
      if (c && c.available && win) win.webContents.send('update:available', c.latest);
    };
    setTimeout(autoUpdate, 60 * 1000);
    setInterval(autoUpdate, 3600 * 1000);
  }
});
app.on('will-quit', () => { globalShortcut.unregisterAll(); if (ttsProc) ttsProc.kill(); });
app.on('window-all-closed', () => app.quit());
