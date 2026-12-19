// AKASH TV remote launcher: open the link on your phone (same Wi-Fi) to start / stop the app.
// Run: npm run launcher   (or let start-launcher-on-boot.ps1 start it with Windows)
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const PORT = Number(process.env.AKASH_PORT) || 8765;
const ROOT = __dirname;
// Inside the installed app, scripts that Windows must run (PowerShell/VBS) live outside the .asar archive
const UNPACKED = ROOT.replace('app.asar', 'app.asar.unpacked');
// Where keys, settings and pairing data are kept (installed app passes %APPDATA%\Akash\pairings)
const DATA = process.env.AKASH_DATA || path.join(ROOT, 'pairings');
// How to start the TV app: installed app = its own .exe, dev = electron.exe + project folder
const APP_EXE = process.env.AKASH_EXE || path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const APP_ARGS = process.env.AKASH_EXE ? ['--tv'] : [ROOT];
const CONFIG = path.join(DATA, 'launcher.json');

// Secret key in the link, so others on the Wi-Fi can't control the PC
function loadKey() {
  try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')).key; } catch {}
  const key = crypto.randomBytes(9).toString('base64url');
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify({ key }, null, 2));
  return key;
}
const KEY = loadKey();
const googleAuth = require('./google-auth.js')(DATA);

// Filled in by main.js when running inside the installed app (electron-updater)
let updater = null;
module.exports.setUpdater = (u) => { updater = u; };
const updateState = () => (updater ? updater.state() : { status: 'dev', current: null });

let child = null;
// Running = started by us, or an "AKASH TV" window exists (e.g. opened from the desktop shortcut)
const isRunning = () => {
  if (child && child.exitCode === null && !child.killed) return true;
  try {
    const out = require('child_process').execFileSync('tasklist', ['/FI', 'WINDOWTITLE eq AKASH TV', '/NH'], { windowsHide: true, encoding: 'utf8' });
    return /\.exe/i.test(out);
  } catch { return false; }
};

module.exports.startApp = () => startApp();
function startApp() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  if (isRunning()) {
    // App is already open: a second start makes it jump in front of all windows (then exits)
    spawn(APP_EXE, APP_ARGS, { cwd: path.dirname(APP_EXE), env, detached: true, stdio: 'ignore' }).unref();
    console.log('[LAUNCHER] app already running, brought to front');
    return 'AKASH TV brought to front';
  }
  child = spawn(APP_EXE, APP_ARGS, { cwd: path.dirname(APP_EXE), env, detached: true, stdio: 'ignore' });
  child.on('exit', () => { child = null; });
  child.unref();
  console.log('[LAUNCHER] started app');
  return 'AKASH TV started';
}

function stopApp() {
  if (isRunning()) { execFile('taskkill', ['/PID', String(child.pid), '/T', '/F']); child = null; }
  else execFile('taskkill', ['/FI', 'WINDOWTITLE eq AKASH TV', '/T', '/F']);
  console.log('[LAUNCHER] stopped app');
  return 'AKASH TV stopped';
}

// ---- PC clipboard history (text only, kept in memory, newest first) ----
const clips = [];
const MAX_CLIPS = 50;
let watcher = null, lastSeen = 0;
// Tracking runs only while someone has the page open (page pings every few seconds)
function touch() {
  lastSeen = Date.now();
  if (!watcher) { console.log('[CLIP] tracking ON'); watchClipboard(); }
}
setInterval(() => {
  if (watcher && Date.now() - lastSeen > 10000) {
    console.log('[CLIP] tracking OFF');
    const w = watcher; watcher = null; w.kill();
  }
}, 2000);
function watchClipboard() {
  const ps = `Add-Type -AssemblyName System.Windows.Forms; $last = '';
while ($true) {
  try { $t = [System.Windows.Forms.Clipboard]::GetText() } catch { $t = '' }
  if ($t -and $t -ne $last) { $last = $t; [Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t))); [Console]::Out.Flush() }
  Start-Sleep -Milliseconds 1000
}`;
  const p = spawn('powershell', ['-NoProfile', '-STA', '-Command', ps], { windowsHide: true });
  watcher = p;
  let buf = '';
  p.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split(String.fromCharCode(10)).map((x) => x.trim()); buf = lines.pop();
    for (const l of lines) {
      if (!l) continue;
      const text = Buffer.from(l, 'base64').toString('utf8');
      pcText = text;
      // Text we just put there from the phone: don't record it again as a PC copy (no loop)
      if (text === fromPhone) { fromPhone = null; continue; }
      addClip(text, 'pc');
    }
  });
  p.on('exit', () => { if (watcher === p) { watcher = null; } }); // touch() restarts it if still needed
}

let pcText = null;    // what is on the PC clipboard right now (as far as we know)
let fromPhone = null; // last text the phone pushed to the PC

function addClip(text, from) {
  const i = clips.findIndex((c) => c.text === text);
  if (i >= 0) clips.splice(i, 1);
  clips.unshift({ text, from, at: Date.now() });
  clips.length = Math.min(clips.length, MAX_CLIPS);
}

// Phone -> PC clipboard. Text goes through stdin, so any characters are safe.
function setPCClipboard(text) {
  if (text === pcText) return false;            // already there: nothing to do (no loop / duplicate)
  fromPhone = text; pcText = text;
  const p = spawn('powershell', ['-NoProfile', '-STA', '-Command',
    '[Console]::InputEncoding = [Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())'], { windowsHide: true });
  p.stdin.end(text, 'utf8');
  addClip(text, 'phone');
  console.log('[CLIP] phone -> PC (' + text.length + ' chars)');
  return true;
}

const MAX_SEND = 100000; // chars

// ---- Files: phone <-> PC Downloads folder ----
const DOWNLOADS = path.join(os.homedir(), 'Downloads');

// Only plain file names inside Downloads (blocks "../" tricks)
function safeName(name) {
  const n = path.basename(String(name || '')).replace(/[<>:"/|?*\x00-\x1f]/g, '_').trim();
  return n && n !== '.' && n !== '..' ? n : null;
}
function inDownloads(name) {
  const n = safeName(name);
  if (!n) return null;
  const full = path.resolve(DOWNLOADS, n);
  return path.dirname(full) === path.resolve(DOWNLOADS) ? full : null;
}
// "photo.jpg" -> "photo (1).jpg" if it already exists
function freeName(name) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  let n = name, i = 1;
  while (fs.existsSync(path.join(DOWNLOADS, n))) n = `${base} (${i++})${ext}`;
  return n;
}

function listDownloads() {
  try {
    return fs.readdirSync(DOWNLOADS, { withFileTypes: true })
      .filter((d) => d.isFile() && !d.name.startsWith('.') && !/\.(crdownload|part|tmp)$/i.test(d.name) && d.name !== 'desktop.ini')
      .map((d) => { const st = fs.statSync(path.join(DOWNLOADS, d.name)); return { name: d.name, size: st.size, at: st.mtimeMs }; })
      .sort((a, b) => b.at - a.at)
      .slice(0, 200);
  } catch { return []; }
}

// Phone -> PC: raw file body streamed straight to disk (no buffering = fast)
function receiveUpload(req, res, rawName) {
  const name = safeName(rawName);
  const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (!name) return json(400, { ok: false, msg: 'Bad file name' });
  const finalName = freeName(name);
  const tmp = path.join(DOWNLOADS, finalName + '.akashtv-part');
  const out = fs.createWriteStream(tmp);
  let failed = false;
  const fail = () => { if (failed) return; failed = true; out.destroy(); fs.rm(tmp, { force: true }, () => {}); };
  req.on('aborted', fail);
  out.on('error', () => { fail(); json(500, { ok: false, msg: 'Could not save file' }); });
  out.on('finish', () => {
    if (failed) return;
    fs.rename(tmp, path.join(DOWNLOADS, freeName(finalName)), (e) => {
      if (e) return json(500, { ok: false, msg: 'Could not save file' });
      console.log('[FILE] phone -> PC:', finalName);
      json(200, { ok: true, name: finalName });
    });
  });
  req.pipe(out);
}

// ---- Sound: output device + volume (via audio.ps1, kept running for fast replies) ----
let audioProc = null, audioQueue = [], audioBuf = '';
function audioCmd(cmd) {
  return new Promise((resolve) => {
    if (!audioProc) {
      audioProc = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(UNPACKED, 'audio.ps1')], { windowsHide: true });
      audioQueue = [{ resolve: () => {} }]; // first line = "ready"
      audioBuf = '';
      audioProc.stdout.setEncoding('utf8');
      audioProc.stdout.on('data', (d) => {
        audioBuf += d;
        const lines = audioBuf.split(String.fromCharCode(10)); audioBuf = lines.pop();
        for (const l of lines) {
          if (!l.trim()) continue;
          const job = audioQueue.shift();
          let r; try { r = JSON.parse(l); } catch { r = { ok: false, error: 'bad reply' }; }
          if (job) job.resolve(r);
        }
      });
      audioProc.on('exit', () => { audioProc = null; audioQueue.splice(0).forEach((j) => j.resolve({ ok: false, error: 'audio helper stopped' })); });
    }
    audioQueue.push({ resolve });
    audioProc.stdin.write(cmd + String.fromCharCode(10), 'utf8');
  });
}

// ---- Input: mouse + keyboard (via input.ps1, kept running for fast replies) ----
let inputProc = null, inputQueue = [], inputBuf = '';
function inputCmd(cmd) {
  return new Promise((resolve) => {
    if (!inputProc) {
      inputProc = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(UNPACKED, 'input.ps1')], { windowsHide: true });
      inputQueue = [{ resolve: () => {} }]; // first line = "ready"
      inputBuf = '';
      inputProc.stdout.setEncoding('utf8');
      inputProc.stdout.on('data', (d) => {
        inputBuf += d;
        const lines = inputBuf.split(String.fromCharCode(10)); inputBuf = lines.pop();
        for (const l of lines) {
          if (!l.trim()) continue;
          const job = inputQueue.shift();
          let r; try { r = JSON.parse(l); } catch { r = { ok: false, error: 'bad reply' }; }
          if (job) job.resolve(r);
        }
      });
      inputProc.on('exit', () => { inputProc = null; inputQueue.splice(0).forEach((j) => j.resolve({ ok: false, error: 'input helper stopped' })); });
    }
    inputQueue.push({ resolve });
    inputProc.stdin.write(cmd + String.fromCharCode(10), 'utf8');
  });
}

// ---- Display: which monitor the TV app opens on (saved in pairings/settings.json, read by main.js) ----
const SETTINGS = path.join(DATA, 'settings.json');
const readSettings = () => { try { return JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); } catch { return {}; } };
const writeSettings = (s) => fs.writeFileSync(SETTINGS, JSON.stringify(s, null, 2));
function listDisplays() {
  return new Promise((resolve) => {
    const ps = 'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | ForEach-Object { [pscustomobject]@{ name = $_.DeviceName; primary = $_.Primary; x = $_.Bounds.X; y = $_.Bounds.Y; width = $_.Bounds.Width; height = $_.Bounds.Height } } | ConvertTo-Json -Compress';
    execFile('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true }, (e, out) => {
      let list = [];
      try { list = JSON.parse(out); if (!Array.isArray(list)) list = [list]; } catch {}
      const chosen = readSettings().display;
      resolve(list.map((d, i) => ({
        ...d, index: i + 1, name: 'Display ' + (i + 1) + (d.primary ? ' (main)' : ''),
        selected: chosen ? chosen.x === d.x && chosen.y === d.y : d.primary
      })));
    });
  });
}

// ---- "Send to AKASH TV" (right-click on any PC file) -> shows up on the phone ----
const SHARED_FILE = path.join(DATA, 'shared.json');
let shared = [];
try { shared = JSON.parse(fs.readFileSync(SHARED_FILE, 'utf8')); } catch {}
const saveShared = () => { try { fs.writeFileSync(SHARED_FILE, JSON.stringify(shared, null, 2)); } catch {} };
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

function addShared(full) {
  let st;
  try { st = fs.statSync(full); } catch { return null; }
  if (!st.isFile()) return null;
  shared = shared.filter((s) => s.path !== full);
  const item = { id: crypto.randomBytes(6).toString('hex'), path: full, name: path.basename(full), size: st.size, at: Date.now() };
  shared.unshift(item);
  shared.length = Math.min(shared.length, 100);
  saveShared();
  console.log('[FILE] shared to phone:', full);
  return item;
}
function sharedList() {
  return shared.filter((s) => fs.existsSync(s.path)).map(({ id, name, size, at }) => ({ id, name, size, at }));
}

// PC -> phone: stream the file as a download
function sendDownload(res, rawName, id) {
  const sh = id && shared.find((s) => s.id === id);
  const full = sh ? sh.path : inDownloads(rawName);
  let st;
  try { st = full && fs.statSync(full); } catch {}
  if (!st || !st.isFile()) { res.writeHead(404); return res.end('File not found'); }
  // Real file type (instead of a generic one) so the phone browser treats it as a normal file
  const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
    '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.mp3': 'audio/mpeg', '.pdf': 'application/pdf', '.txt': 'text/plain',
    '.zip': 'application/zip', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.apk': 'application/vnd.android.package-archive' };
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
    'Content-Length': st.size,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(full))}`
  });
  fs.createReadStream(full, { highWaterMark: 1024 * 1024 }).pipe(res);
}

// PC power actions (small delay so the phone gets the reply first)
const POWER = {
  sleep:    { msg: 'PC is going to sleep',  run: () => execFile('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0']) },
  restart:  { msg: 'PC is restarting',      run: () => execFile('shutdown', ['/r', '/t', '0']) },
  shutdown: { msg: 'PC is shutting down',   run: () => execFile('shutdown', ['/s', '/t', '0']) }
};

// A single consistent outline icon set (uniform stroke, rounded joins) instead of mismatched
// solid-fill glyphs, so the nav reads as one deliberate, on-brand set rather than default icons.
const ICONS = {
  home:    '<path d="M4 11.5 12 4l8 7.5"/><path d="M6 10v9.3a.7.7 0 0 0 .7.7H10v-5.6h4V20h3.3a.7.7 0 0 0 .7-.7V10"/>',
  clip:    '<rect x="5.5" y="4" width="13" height="17" rx="1.8"/><path d="M9 4V3.3A1.3 1.3 0 0 1 10.3 2h3.4A1.3 1.3 0 0 1 15 3.3V4"/><path d="M8.5 11h7M8.5 15h7"/>',
  file:    '<path d="M7 3h6.2L19 8.8V20a1.3 1.3 0 0 1-1.3 1.3H7A1.3 1.3 0 0 1 5.7 20V4.3A1.3 1.3 0 0 1 7 3Z"/><path d="M13 3v5.3h6"/>',
  sound:   '<path d="M4.5 9.5h3l4.5-3.8v12.6l-4.5-3.8h-3a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1Z"/><path d="M15.5 8.8a5 5 0 0 1 0 6.4"/><path d="M18.3 6.3a8.7 8.7 0 0 1 0 11.4"/>',
  mute:    '<path d="M4.5 9.5h3l4.5-3.8v12.6l-4.5-3.8h-3a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1Z"/><path d="M16 9l5.5 6M21.5 9 16 15"/>',
  display: '<rect x="3.5" y="4.5" width="17" height="12" rx="1.6"/><path d="M8.5 20.5h7M12 16.5v4"/>',
  account: '<circle cx="12" cy="8.2" r="3.6"/><path d="M4.8 20.3a7.2 7.2 0 0 1 14.4 0"/>',
  power:   '<path d="M12 2.5v9.5M6.3 5.7a8 8 0 1 0 11.4 0"/>',
  sleep:   '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z"/>',
  restart: '<path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/>',
  up:      '<path d="M12 19V5M5.5 11.5 12 5l6.5 6.5"/>',
  down:    '<path d="M12 5v14M5.5 12.5 12 19l6.5-6.5"/>',
  play:    '<path d="M7 4.5 19 12 7 19.5Z" fill="currentColor" stroke="none"/>',
  stop:    '<rect x="5.5" y="5.5" width="13" height="13" rx="3" fill="currentColor" stroke="none"/>',
  remote:  '<path d="M6 3 17.5 11.3l-5.3 1.2L9.8 19 6 3Z"/>'
};
const svg = (n, size = 26) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[n]}</svg>`;

const page = (msg, desktop) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${desktop ? 'Akash Desktop' : 'Akash'}</title>
<link rel="icon" href="/icon.png"><link rel="apple-touch-icon" href="/icon.png">
<link rel="manifest" href="/manifest.json?key=${KEY}"><meta name="theme-color" content="#ffffff"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Albert+Sans:wght@400;500;600;700&display=swap">
<style>
  button,input,textarea{font-family:inherit}
  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
  body{margin:0;background:#fff;color:#121212;font:18px 'Albert Sans',system-ui,sans-serif;min-height:100vh}
  main{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;min-height:100vh;padding:16px 16px 110px}
  main img{width:96px;height:96px}
  h2{margin:0} #msg{opacity:.7;margin:0;text-align:center}
  .big{display:flex;align-items:center;gap:10px;background:#F46721;color:#fff;border:0;padding:20px 56px;border-radius:16px;font-size:24px}
  nav{position:fixed;left:0;right:0;bottom:0;display:flex;background:#fff;border-top:1px solid #E7EBEE;padding:8px 8px calc(8px + env(safe-area-inset-bottom))}
  nav button{flex:1;display:flex;flex-direction:column;align-items:center;gap:4px;background:none;border:0;color:#7F8286;font-size:12px;padding:6px 0}
  nav button:active{color:#121212} nav .power{color:#F28761}
  #sheet{position:fixed;inset:0;background:rgba(18,18,18,.45);display:none;align-items:flex-end}
  #sheet.open{display:flex}
  #sheet .box{width:100%;background:#fff;border-radius:20px 20px 0 0;padding:20px 16px calc(20px + env(safe-area-inset-bottom));display:flex;justify-content:space-around}
  #sheet button{display:flex;flex-direction:column;align-items:center;gap:8px;background:none;border:0;color:#121212;font-size:14px;width:30%}
  #sheet button span{width:64px;height:64px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:#F3F4F6}
  .big.stop{background:#fff;color:#545556;border:1px solid #E7EBEE;padding:14px 48px;font-size:18px}
  .upd{display:none;width:100%;max-width:360px;background:#E6EFF5;border:1px solid #81B5E0;border-radius:14px;padding:12px 14px;font-size:14px;text-align:center}
  .upd.show{display:block} .upd b{display:block;font-size:15px;margin-bottom:6px}
  .upd button{background:#315777;color:#fff;border:0;border-radius:10px;padding:10px 16px;font-size:15px;font-weight:600;margin-top:8px}
  .upd .bar{margin-top:8px}
  .ver{opacity:.4;font-size:12px;margin-top:-8px}
  .big.front{display:none} body.running .big.front{display:flex}
  .spin{width:22px;height:22px;border:3px solid rgba(255,255,255,.35);border-top-color:#fff;border-radius:50%;animation:r .8s linear infinite}
  @keyframes r{to{transform:rotate(360deg)}}
  body.busy .big,body.busy nav button{opacity:.45;pointer-events:none}
  body.busy .big{opacity:.8}
  #msg{display:flex;align-items:center;gap:8px}
  #msg i{width:10px;height:10px;border-radius:50%;background:#7F8286;display:inline-block}
  #msg.on i{background:#2EC21B} #msg.load i{background:#F7C34D}
  #clips{display:none;padding:16px 16px 110px;max-width:640px;margin:0 auto}
  body.clipview main{display:none} body.clipview #clips{display:block}
  .pane{display:none;padding:16px 16px 110px;max-width:640px;margin:0 auto}
  body.view-sound main,body.view-display main,body.view-account main,body.view-remote main{display:none}
  body.view-sound #sound,body.view-display #display,body.view-account #account,body.view-remote #remote{display:block}
  .trackpad{width:100%;height:220px;background:#F3F4F6;border:1px solid #E7EBEE;border-radius:16px;display:flex;align-items:center;justify-content:center;color:#7F8286;font-size:13px;touch-action:none;user-select:none}
  .tpbtns{display:grid;grid-template-columns:1fr 1fr auto auto;gap:8px;margin-top:10px}
  .tpbtns button{background:#fff;border:1px solid #E7EBEE;border-radius:12px;padding:14px 10px;font-size:15px;color:#121212;display:flex;align-items:center;justify-content:center}
  .tpbtns button:active{background:#F3F4F6}
  .kbdbox{margin-top:18px}
  .kbdbox textarea{width:100%;background:#F9F9FA;color:#121212;border:1px solid #E7EBEE;border-radius:12px;padding:12px;font:16px 'Albert Sans',system-ui,sans-serif;resize:none}
  .kbdkeys{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:10px}
  .kbdkeys button{background:#F3F4F6;border:0;border-radius:10px;padding:12px 0;font-size:15px;color:#121212}
  .kbdkeys button:active{background:#E7EBEE}
  .acct{background:#fff;border:1px solid #E7EBEE;border-radius:14px;padding:18px;display:flex;align-items:center;gap:14px;box-shadow:0 10px 30px rgba(18,18,18,.06)}
  .acct img,.acct .ph{width:52px;height:52px;border-radius:50%;background:#F3F4F6;flex:none}
  .acct .ph{display:flex;align-items:center;justify-content:center;font-size:22px;font-weight:600;color:#F28761}
  .acct .who{flex:1;min-width:0} .acct .who b{display:block;font-size:16px}
  .acct .who span{display:block;opacity:.6;font-size:13px;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .gbtn{display:flex;align-items:center;justify-content:center;gap:10px;background:#fff;color:#1f1f1f;border:1px solid #E7EBEE;border-radius:12px;padding:14px 18px;font-size:15px;font-weight:600;width:100%}
  .gbtn:disabled{opacity:.6}
  .outbtn{background:#F3F4F6;color:#121212;border:0;border-radius:10px;padding:10px 16px;font-size:14px;flex:none}
  .phonelink{margin-top:16px;padding:14px;background:#fff;border:1px solid #E7EBEE;border-radius:14px;font-size:14px}
  .phonelink b{color:#2EC21B} .phonelink b.off{color:#7F8286}
  .pane header{display:flex;align-items:center;justify-content:space-between;margin:4px 0 14px}
  .pane h2{font-size:22px;margin:0} .pane header small{opacity:.6;font-size:13px}
  .hint{opacity:.6;font-size:14px;margin:0 0 14px}
  .volbox{display:flex;align-items:center;gap:12px;background:#fff;border:1px solid #E7EBEE;border-radius:14px;padding:14px}
  .volbox input{flex:1;accent-color:#F46721;height:28px}
  .volbox b{width:40px;text-align:right;font-size:18px}
  .mutebtn{background:#F3F4F6;border:0;color:#121212;border-radius:50%;width:46px;height:46px;display:flex;align-items:center;justify-content:center;flex:none}
  .mutebtn.on{background:#F46721;color:#fff}
  .opt{display:flex;align-items:center;gap:12px;width:100%;text-align:left;background:#fff;border:1px solid #E7EBEE;color:#121212;border-radius:12px;padding:14px;margin-bottom:8px;font-size:15px}
  .opt .dot{width:20px;height:20px;border-radius:50%;border:2px solid #7F8286;flex:none}
  .opt.sel{border-color:#F46721;background:#F9F1ED} .opt.sel .dot{border-color:#F46721;background:radial-gradient(#F46721 45%,transparent 50%)}
  .opt small{display:block;opacity:.55;font-size:12px;margin-top:2px}
  .opt:disabled{opacity:.5}
  nav button{min-width:0;font-size:11px}
  #files{display:none;padding:16px 16px 110px;max-width:640px;margin:0 auto}
  body.fileview main{display:none} body.fileview #files{display:block}
  #files header{display:flex;align-items:center;justify-content:space-between;margin:4px 0 14px}
  #files h2{font-size:22px;margin:0} #files header small{opacity:.6;font-size:13px}
  .upload{display:flex;flex-direction:column;align-items:center;gap:6px;border:2px dashed #F46721;border-radius:16px;padding:22px;background:#F9F1ED;color:#121212;cursor:pointer}
  .upload input{display:none} .upload small{opacity:.6;font-size:12px}
  .sec{font-size:15px;margin:22px 0 10px;opacity:.9} .sec small{opacity:.55;font-weight:400;font-size:12px}
  .frow{display:flex;align-items:center;gap:10px;background:#fff;border:1px solid #E7EBEE;border-radius:12px;padding:10px 12px;margin-bottom:8px}
  .frow .fi{flex:1;min-width:0} .frow .fn{font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .frow .fs{font-size:12px;opacity:.6;margin-top:2px}
  .frow a.dl{background:#315777;color:#fff;border-radius:10px;padding:8px 12px;display:flex;text-decoration:none}
  .frow button.x{background:none;border:0;color:#7F8286;font-size:20px;padding:4px 6px}
  .bar{height:6px;background:#E7EBEE;border-radius:4px;margin-top:6px;overflow:hidden} .bar i{display:block;height:100%;width:0;background:#F46721;transition:width .2s}
  .frow.done .bar i{background:#406640} .frow.err .bar i{background:#7F8286}
  .empty-s{opacity:.5;font-size:14px;margin:4px 2px}
  #toast{position:fixed;left:16px;right:16px;bottom:96px;background:#406640;color:#fff;padding:12px 16px;border-radius:12px;font-size:15px;text-align:center;overflow-wrap:anywhere;opacity:0;transform:translateY(10px);transition:.25s;pointer-events:none}
  #toast.show{opacity:1;transform:none}
  #clips header{display:flex;align-items:center;justify-content:space-between;margin:4px 0 14px}
  #clips h2{font-size:22px} #clips header small{opacity:.6;font-size:13px}
  .clip{background:#fff;border:1px solid #E7EBEE;border-radius:14px;padding:12px 12px 10px;margin-bottom:10px}
  .clip pre{margin:0 0 8px;white-space:pre-wrap;word-break:break-word;font:15px/1.4 'Albert Sans',system-ui,sans-serif;max-height:7.2em;overflow:hidden}
  .clip .meta{display:flex;align-items:center;justify-content:space-between;font-size:12px;opacity:.85}
  .clip .meta span{opacity:.6}
  .clip button{background:#F3F4F6;color:#121212;border:0;border-radius:10px;padding:8px 14px;font-size:14px}
  .clip button.done{background:#406640;color:#fff}
  .clip pre a{color:#315777;text-decoration:underline;word-break:break-all}
  .clip .meta a.open{background:#315777;color:#fff;text-decoration:none;border-radius:10px;padding:8px 14px;font-size:14px;margin-left:auto;margin-right:8px}
  .tag{display:inline-block;font-size:11px;font-weight:600;padding:2px 8px;border-radius:20px;margin-right:6px;opacity:1!important}
  .tag.pc{background:#315777;color:#E6EFF5} .tag.phone{background:#D34624;color:#F9F1ED}
  .sendbox{background:#fff;border:1px solid #E7EBEE;border-radius:14px;padding:10px;margin-bottom:16px}
  .sendbox textarea{width:100%;background:#F9F9FA;color:#121212;border:1px solid #E7EBEE;border-radius:10px;padding:10px;font:15px 'Albert Sans',system-ui,sans-serif;resize:vertical}
  .sendrow{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:8px}
  .sendrow small{opacity:.6;font-size:12px}
  .sendrow button{background:#F46721;color:#fff;border:0;border-radius:10px;padding:10px 16px;font-size:15px;font-weight:600;white-space:nowrap}
  .sendrow button:disabled{opacity:.5}
  .empty{opacity:.6;text-align:center;margin-top:30vh}
  nav button.active{color:#D34624}
  #confirm{position:fixed;inset:0;background:rgba(18,18,18,.5);display:none;align-items:center;justify-content:center;padding:16px}
  #confirm.open{display:flex}
  #confirm .card{background:#fff;border-radius:20px;padding:24px 20px 18px;width:100%;max-width:340px;text-align:center;box-shadow:0 18px 50px rgba(18,18,18,.12)}
  #confirm .ic{width:64px;height:64px;border-radius:50%;background:#F46721;display:flex;align-items:center;justify-content:center;margin:0 auto 14px}
  #confirm h3{margin:0 0 6px;font-size:20px} #confirm p{margin:0 0 20px;opacity:.7;font-size:15px}
  #confirm .row{display:flex;gap:10px} #confirm .row button{flex:1;border:0;border-radius:12px;padding:14px;font-size:16px;color:#fff}
  #confirm .no{background:#545556} #confirm .yes{background:#F46721;font-weight:600}
  nav .brand{display:none}

  /* ---------- desktop app (left sidebar, content on the right) ---------- */
  body.desktop nav{position:fixed;left:0;top:0;bottom:0;right:auto;width:236px;height:auto;
    flex-direction:column;justify-content:flex-start;align-items:stretch;gap:2px;
    padding:22px 14px;border-top:0;border-right:1px solid #E7EBEE}
  body.desktop nav .brand{display:flex;flex-direction:row;align-items:center;gap:10px;margin:0 6px 22px}
  body.desktop nav .brand img{width:32px;height:32px}
  body.desktop nav .brand b{font-size:17px;font-weight:700;color:#121212}
  body.desktop nav button{flex:none;flex-direction:row;justify-content:flex-start;align-items:center;
    gap:12px;border-radius:12px;padding:12px 14px;font-size:14px;text-align:left;color:#484D51}
  body.desktop nav button:hover{background:#F9F1ED;color:#121212}
  body.desktop nav button.active{background:#F9F1ED;color:#D34624}
  body.desktop .navprofile{margin-top:auto;display:flex;align-items:center;gap:6px;border-top:1px solid #E7EBEE;padding:14px 2px 2px}
  body.desktop .np-main{flex:1;display:flex;align-items:center;gap:10px;background:none;border:0;padding:8px;border-radius:12px;text-align:left;min-width:0;cursor:pointer}
  body.desktop .np-main:hover{background:#F9F1ED}
  body.desktop .np-ph{width:36px;height:36px;border-radius:50%;background:#F3F4F6;display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:600;color:#F28761;flex:none;overflow:hidden}
  body.desktop .np-ph img{width:100%;height:100%;border-radius:50%;object-fit:cover}
  body.desktop .np-who{min-width:0}
  body.desktop .np-who b{display:block;font-size:13px;font-weight:600;color:#121212;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  body.desktop .np-who small{display:block;font-size:11px;color:#7F8286;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  body.desktop .np-power{flex:none;width:36px;height:36px;border-radius:10px;display:flex;align-items:center;justify-content:center;background:#F3F4F6;color:#545556;border:0}
  body.desktop .np-power:hover{background:#F9F1ED;color:#D34624}
  body.desktop main,body.desktop .pane,body.desktop #clips,body.desktop #files{
    margin-left:236px;padding:40px 40px 40px;min-height:100vh;box-sizing:border-box}
  body.desktop main{justify-content:center;align-items:center}
  body.desktop .pane,body.desktop #clips,body.desktop #files{max-width:720px}
  body.desktop #sheet{padding-left:236px}
  body.desktop #sheet .box{max-width:460px;margin:0 auto;border-radius:20px}
  body.desktop #toast{left:252px}
</style>
<body class="${desktop ? 'desktop' : ''}">
<main>
  <img src="/icon.png" alt="">
  <h2>Akash</h2>
  <div class="ver" id="ver"></div>
  <p id="msg"><i></i><span>${msg}</span></p>
  <div id="upd" class="upd"></div>
  <button class="big front" id="frontbtn" onclick="act('start')">${svg('up', 22)} Bring to front</button>
  <button class="big" id="bigbtn" onclick="act(running ? 'stop' : 'start')"></button>
</main>
<section id="sound" class="pane">
  <header><h2>Sound</h2><small id="sound-upd"></small></header>
  <div class="volbox">
    <button id="mute-btn" class="mutebtn" onclick="toggleMute()"></button>
    <input type="range" id="vol" min="0" max="100" step="1" oninput="volInput(this.value)">
    <b id="vol-num">--</b>
  </div>
  <h3 class="sec">Play sound through</h3>
  <div id="dev-list"><p class="empty-s">Loading...</p></div>
</section>
<section id="display" class="pane">
  <header><h2>Display</h2><small id="display-upd"></small></header>
  <p class="hint">AKASH TV opens on the selected screen. If it is running, it moves there right away.</p>
  <div id="disp-list"><p class="empty-s">Loading...</p></div>
</section>
<section id="remote" class="pane">
  <header><h2>Remote</h2></header>
  <p class="hint">Drag the pad to move the PC mouse, tap to click.</p>
  <div id="trackpad" class="trackpad" onpointerdown="tpDown(event)" onpointermove="tpMove(event)" onpointerup="tpUp(event)" onpointercancel="tpUp(event)"><span>Drag to move &bull; Tap to click</span></div>
  <div class="tpbtns">
    <button onclick="tapClick('left')">Left click</button>
    <button onclick="tapClick('right')">Right click</button>
    <button onclick="sendScroll(-120)">${svg('up', 18)}</button>
    <button onclick="sendScroll(120)">${svg('down', 18)}</button>
  </div>
  <div class="kbdbox">
    <textarea id="kbd-input" rows="2" placeholder="Tap here to type on the PC" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false"></textarea>
  </div>
  <div class="kbdkeys">
    <button onclick="sendKey('esc')">Esc</button>
    <button onclick="sendKey('tab')">Tab</button>
    <button onclick="sendKey('left')">&larr;</button>
    <button onclick="sendKey('up')">&uarr;</button>
    <button onclick="sendKey('down')">&darr;</button>
    <button onclick="sendKey('right')">&rarr;</button>
    <button onclick="sendKey('backspace')">&#9003;</button>
    <button onclick="sendKey('enter')">Enter</button>
  </div>
</section>
<section id="account" class="pane">
  <header><h2>Account</h2><small id="account-upd"></small></header>
  <div id="account-box"><p class="empty-s">Loading...</p></div>
</section>
<section id="files">
  <header><h2>Files</h2><small id="files-upd"></small></header>
  <label class="upload">
    <input type="file" id="file-input" multiple onchange="uploadFiles(this.files)">
    ${svg('up', 30)}<b>Send files to PC</b><small>Saved in the PC Downloads folder</small>
  </label>
  <div id="up-list"></div>
  <h3 class="sec">From PC <small>(right-click &rarr; Send to AKASH TV)</small></h3>
  <div id="shared-list"></div>
  <h3 class="sec">PC Downloads folder</h3>
  <div id="dl-list"><p class="empty-s">Loading...</p></div>
</section>
<section id="clips">
  <header><h2>Clipboard</h2><small id="clip-upd"></small></header>
  <div class="sendbox">
    <textarea id="send-text" rows="3" placeholder="Paste or type text to send to the PC"></textarea>
    <div class="sendrow"><small id="send-msg">Phone copies sync automatically when allowed</small><button id="send-btn" onclick="sendText()">Send to PC</button></div>
  </div>
  <div id="clip-list"><p class="empty">Loading...</p></div>
</section>
<nav>
  <div class="brand"><img src="/icon.png" alt=""><b>Akash</b></div>
  <button id="nav-home" class="active" onclick="goHome()">${svg('home')}Home</button>
  <button id="nav-clip" onclick="showClips(true)">${svg('clip')}Clipboard</button>
  <button id="nav-files" onclick="showFiles(true)">${svg('file')}Files</button>
  <button id="nav-remote" onclick="showPane('remote')">${svg('remote')}Remote</button>
  <button id="nav-sound" onclick="showPane('sound')">${svg('sound')}Sound</button>
  <button id="nav-display" onclick="showPane('display')">${svg('display')}Display</button>
  <button id="nav-account" onclick="showPane('account')">${svg('account')}Account</button>
  ${desktop ? `<div class="navprofile" id="nav-profile">
    <button class="np-main" onclick="showPane('account')">
      <span class="np-ph" id="np-avatar">?</span>
      <span class="np-who"><b id="np-name">Not signed in</b><small id="np-role">Sign in to connect</small></span>
    </button>
    <button class="np-power" onclick="sheet(true)" aria-label="Power" title="Power">${svg('power', 20)}</button>
  </div>` : `<button class="power" onclick="sheet(true)">${svg('power')}Power</button>`}
</nav>
<div id="sheet" onclick="if(event.target===this)sheet(false)">
  <div class="box">
    <button data-a="sleep" onclick="power(this)"><span>${svg('sleep', 28)}</span><b>Sleep</b></button>
    <button data-a="restart" onclick="power(this)"><span>${svg('restart', 28)}</span><b>Restart</b></button>
    <button data-a="shutdown" onclick="power(this)"><span>${svg('power', 28)}</span><b>Power off</b></button>
  </div>
</div>
<div id="confirm" onclick="if(event.target===this)closeConfirm()">
  <div class="card">
    <div class="ic" id="c-ic"></div>
    <h3 id="c-title"></h3>
    <p id="c-text"></p>
    <div class="row">
      <button class="no" onclick="closeConfirm()">Cancel</button>
      <button class="yes" id="c-yes"></button>
    </div>
  </div>
</div>
<script>
  const KEY = ${JSON.stringify(KEY)}, msg = document.getElementById('msg');
  const LOADING = { start: 'Starting AKASH TV...', stop: 'Stopping AKASH TV...', status: 'Checking...',
                    sleep: 'Sending sleep...', restart: 'Sending restart...', shutdown: 'Sending power off...' };
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const api = async (p) => (await fetch(p + (p.includes('?') ? '&' : '?') + 'json=1&key=' + KEY)).json();
  const big = document.getElementById('bigbtn');
  const BIG = { start: ${JSON.stringify(svg('play', 22))} + ' Start', stop: ${JSON.stringify(svg('stop', 22))} + ' Stop' };
  let running = ${JSON.stringify(msg)}.includes('running');

  // One main button: shows Start when stopped, Stop when running
  function renderBig() {
    big.innerHTML = running ? BIG.stop : BIG.start; big.classList.toggle('stop', running);
    document.body.classList.toggle('running', running); // shows "Bring to front" while the app is open
  }
  function setStatus(text, state) {
    msg.className = state || '';
    msg.querySelector('span').textContent = text;
    if (state !== 'load') { running = state === 'on'; renderBig(); }
  }
  function setBusy(on, a) {
    document.body.classList.toggle('busy', on);
    big.innerHTML = on && (a === 'start' || a === 'stop') ? '<div class="spin"></div> ' + (a === 'start' ? 'Starting' : 'Stopping') : big.innerHTML;
    if (!on) renderBig();
  }

  async function act(a) {
    if (document.body.classList.contains('busy')) return;
    if (document.body.classList.contains('clipview')) showClips(false);
    if (document.body.classList.contains('fileview')) showFiles(false);
    closePane();
    setBusy(true, a);
    setStatus(LOADING[a], 'load');
    const t0 = Date.now();
    try {
      let r = await api('/' + (a === 'status' ? '' : a));
      // wait until the app really is up / down (max ~6s)
      if (a === 'start' || a === 'stop') {
        for (let i = 0; i < 12 && r.running !== (a === 'start'); i++) { await sleepMs(500); r = await api('/'); }
        r.msg = r.running ? 'AKASH TV is running' : 'AKASH TV is stopped';
      }
      await sleepMs(Math.max(0, 1200 - (Date.now() - t0))); // keep loader visible briefly
      setStatus(r.msg, r.running ? 'on' : '');
    } catch { setStatus('PC not reachable', ''); }
    setBusy(false);
  }
  // Just switches back to the main view -- no server round-trip, so no busy-dimming
  // (status already keeps itself current via the Start/Stop button and periodic polling).
  function goHome() {
    if (document.body.classList.contains('clipview')) showClips(false);
    if (document.body.classList.contains('fileview')) showFiles(false);
    closePane();
    document.getElementById('nav-home').classList.add('active');
  }
  setStatus(msg.textContent, ${JSON.stringify(msg)}.includes('running') ? 'on' : '');
  // ---- Clipboard view (#clips) ----
  let clipTimer = null, clipData = [];
  const ago = (t) => { const s = Math.round((Date.now() - t) / 1000);
    return s < 60 ? 'just now' : s < 3600 ? Math.floor(s / 60) + ' min ago' : Math.floor(s / 3600) + ' h ago'; };
  // ---- Files view (#files) ----
  let filesTimer = null;
  const fmtSize = (b) => b < 1024 ? b + ' B' : b < 1048576 ? (b / 1024).toFixed(0) + ' KB' : b < 1073741824 ? (b / 1048576).toFixed(1) + ' MB' : (b / 1073741824).toFixed(2) + ' GB';
  function showFiles(on) {
    if (on) { closePane(); showClips(false); }
    document.body.classList.toggle('fileview', on);
    document.getElementById('nav-files').classList.toggle('active', on);
    document.getElementById('nav-home').classList.toggle('active', !on);
    if (on && location.hash !== '#files') history.replaceState(null, '', '#files');
    if (!on && location.hash === '#files') history.replaceState(null, '', location.pathname + location.search);
    clearInterval(filesTimer);
    if (on) { loadFiles(); filesTimer = setInterval(loadFiles, 4000); }
  }
  function fileRow(name, sub, href, onRemove) {
    const r = document.createElement('div'); r.className = 'frow';
    r.innerHTML = '<div class="fi"><div class="fn"></div><div class="fs"></div></div>';
    r.querySelector('.fn').textContent = name; r.querySelector('.fs').textContent = sub;
    if (href) {
      const a = document.createElement('a'); a.className = 'dl'; a.href = href; a.setAttribute('download', name);
      a.innerHTML = ${JSON.stringify(svg('down', 20))}; r.appendChild(a);
    }
    if (onRemove) { const x = document.createElement('button'); x.className = 'x'; x.textContent = '×'; x.onclick = onRemove; r.appendChild(x); }
    return r;
  }
  let filesSig = '';
  async function loadFiles() {
    try {
      const r = await api('/files');
      document.getElementById('files-upd').textContent = 'Updated ' + new Date().toLocaleTimeString();
      const sig = JSON.stringify(r);
      if (sig === filesSig) return;
      filesSig = sig;
      const sl = document.getElementById('shared-list'); sl.innerHTML = '';
      if (!r.shared.length) sl.innerHTML = '<p class="empty-s">Nothing yet. On the PC, right-click a file and choose Send to AKASH TV.</p>';
      r.shared.forEach((f) => sl.appendChild(fileRow(f.name, fmtSize(f.size) + ' · ' + ago(f.at),
        '/download?id=' + f.id + '&key=' + KEY,
        async () => { await api('/unshare?id=' + f.id); filesSig = ''; loadFiles(); })));
      const dl = document.getElementById('dl-list'); dl.innerHTML = '';
      if (!r.files.length) dl.innerHTML = '<p class="empty-s">Downloads folder is empty.</p>';
      r.files.forEach((f) => dl.appendChild(fileRow(f.name, fmtSize(f.size) + ' · ' + ago(f.at),
        '/download?name=' + encodeURIComponent(f.name) + '&key=' + KEY)));
    } catch { document.getElementById('files-upd').textContent = 'PC not reachable'; }
  }
  // Phone -> PC: each file is streamed as-is (no form encoding), 3 at a time
  function uploadOne(file) {
    return new Promise((resolve) => {
      const row = fileRow(file.name, fmtSize(file.size) + ' · waiting...');
      row.querySelector('.fi').insertAdjacentHTML('beforeend', '<div class="bar"><i></i></div>');
      document.getElementById('up-list').prepend(row);
      const bar = row.querySelector('.bar i'), sub = row.querySelector('.fs');
      const xhr = new XMLHttpRequest(), t0 = Date.now();
      xhr.open('PUT', '/upload?name=' + encodeURIComponent(file.name) + '&key=' + KEY);
      xhr.upload.onprogress = (e) => {
        if (!e.lengthComputable) return;
        const sec = Math.max((Date.now() - t0) / 1000, 0.1);
        bar.style.width = (e.loaded / e.total * 100).toFixed(1) + '%';
        sub.textContent = fmtSize(e.loaded) + ' / ' + fmtSize(e.total) + ' · ' + fmtSize(e.loaded / sec) + '/s';
      };
      xhr.onload = () => {
        let r = {}; try { r = JSON.parse(xhr.responseText); } catch {}
        const ok = xhr.status === 200 && r.ok;
        row.classList.add(ok ? 'done' : 'err'); bar.style.width = '100%';
        sub.textContent = ok ? 'Saved to PC Downloads as ' + r.name + ' · ' + fmtSize(file.size / Math.max((Date.now() - t0) / 1000, 0.1)) + '/s' : 'Failed: ' + (r.msg || xhr.status);
        resolve();
      };
      xhr.onerror = () => { row.classList.add('err'); sub.textContent = 'Failed: PC not reachable'; resolve(); };
      xhr.send(file);
    });
  }
  async function uploadFiles(list) {
    const files = [...list], workers = [];
    for (let w = 0; w < 3; w++) workers.push((async () => { while (files.length) await uploadOne(files.shift()); })());
    await Promise.all(workers);
    document.getElementById('file-input').value = '';
    filesSig = ''; loadFiles();
  }

  // ---- Sound / Display panes ----
  let pane = null, paneTimer = null;
  function closePane() {
    if (!pane) return;
    document.body.classList.remove('view-' + pane);
    document.getElementById('nav-' + pane).classList.remove('active');
    clearInterval(paneTimer); pane = null;
    if (['#sound', '#display', '#remote'].includes(location.hash)) history.replaceState(null, '', location.pathname + location.search);
  }
  function showPane(name) {
    if (document.body.classList.contains('clipview')) showClips(false);
    if (document.body.classList.contains('fileview')) showFiles(false);
    closePane();
    pane = name;
    document.body.classList.add('view-' + name);
    document.getElementById('nav-' + name).classList.add('active');
    document.getElementById('nav-home').classList.remove('active');
    history.replaceState(null, '', '#' + name);
    if (name === 'remote') return; // event-driven (trackpad/keyboard), no polling needed
    const load = name === 'sound' ? loadSound : name === 'display' ? loadDisplays : loadAccount;
    load(); paneTimer = setInterval(load, name === 'sound' ? 3000 : name === 'display' ? 6000 : 2500);
  }

  let snd = null, volTimer = null, volDragging = 0;
  function renderSound(r) {
    if (!r || !r.ok) { document.getElementById('sound-upd').textContent = (r && r.error) || 'Sound not available'; return; }
    snd = r;
    document.getElementById('sound-upd').textContent = 'Updated ' + new Date().toLocaleTimeString();
    if (Date.now() - volDragging > 1500) { document.getElementById('vol').value = r.volume; document.getElementById('vol-num').textContent = r.volume; }
    const mb = document.getElementById('mute-btn');
    mb.innerHTML = r.mute ? ${JSON.stringify(svg('mute', 22))} : ${JSON.stringify(svg('sound', 22))};
    mb.classList.toggle('on', r.mute);
    const list = document.getElementById('dev-list'); list.innerHTML = '';
    r.devices.forEach((d) => {
      const b = document.createElement('button'); b.className = 'opt' + (d.isDefault ? ' sel' : '');
      b.innerHTML = '<span class="dot"></span><span></span>'; b.lastChild.textContent = d.name;
      b.onclick = async () => {
        if (d.isDefault) return;
        document.querySelectorAll('#dev-list .opt').forEach((x) => (x.disabled = true));
        toast('Switching to ' + d.name);
        renderSound(await api('/audio?device=' + encodeURIComponent(d.id)));
      };
      list.appendChild(b);
    });
  }
  async function loadSound() { try { renderSound(await api('/audio')); } catch { document.getElementById('sound-upd').textContent = 'PC not reachable'; } }
  function volInput(v) {
    volDragging = Date.now();
    document.getElementById('vol-num').textContent = v;
    clearTimeout(volTimer);
    volTimer = setTimeout(async () => renderSound(await api('/audio?volume=' + v)), 120);
  }
  async function toggleMute() { if (snd) renderSound(await api('/audio?mute=' + (snd.mute ? 0 : 1))); }

  async function loadDisplays() {
    try {
      const r = await api('/displays');
      document.getElementById('display-upd').textContent = 'Updated ' + new Date().toLocaleTimeString();
      renderDisplays(r.displays);
    } catch { document.getElementById('display-upd').textContent = 'PC not reachable'; }
  }
  function renderDisplays(list) {
    const el = document.getElementById('disp-list'); el.innerHTML = '';
    if (!list.length) { el.innerHTML = '<p class="empty-s">No displays found.</p>'; return; }
    list.forEach((d) => {
      const b = document.createElement('button'); b.className = 'opt' + (d.selected ? ' sel' : '');
      b.innerHTML = '<span class="dot"></span><span><span></span><small></small></span>';
      b.querySelector('span span').textContent = d.name;
      b.querySelector('small').textContent = d.width + ' × ' + d.height;
      b.onclick = async () => {
        if (d.selected) return;
        toast('AKASH TV will use ' + d.name);
        renderDisplays((await api('/displays?select=' + d.index)).displays);
      };
      el.appendChild(b);
    });
  }

  // ---- Remote: trackpad (mouse) + keyboard ----
  let tpId = null, tpLastX = 0, tpLastY = 0, tpMoved = false, tpDx = 0, tpDy = 0, tpFlush = null;
  function flushMove() {
    if (!tpDx && !tpDy) return;
    const dx = tpDx, dy = tpDy; tpDx = 0; tpDy = 0;
    fetch('/input/move?key=' + KEY + '&dx=' + dx + '&dy=' + dy).catch(() => {});
  }
  function tpDown(e) {
    if (tpId !== null) return;
    tpId = e.pointerId; tpLastX = e.clientX; tpLastY = e.clientY; tpMoved = false;
    try { e.target.setPointerCapture(tpId); } catch {}
  }
  function tpMove(e) {
    if (e.pointerId !== tpId) return;
    const dx = e.clientX - tpLastX, dy = e.clientY - tpLastY;
    tpLastX = e.clientX; tpLastY = e.clientY;
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) tpMoved = true;
    tpDx += dx * 1.4; tpDy += dy * 1.4;
    if (!tpFlush) tpFlush = setTimeout(() => { tpFlush = null; flushMove(); }, 16);
  }
  function tpUp(e) {
    if (e.pointerId !== tpId) return;
    tpId = null;
    if (!tpMoved) tapClick('left');
  }
  function tapClick(btn) { fetch('/input/click?key=' + KEY + '&button=' + btn).catch(() => {}); }
  function sendScroll(amount) { fetch('/input/scroll?key=' + KEY + '&amount=' + amount).catch(() => {}); }
  function sendKey(name) { fetch('/input/key?key=' + KEY + '&name=' + name).catch(() => {}); }

  // Diff the textarea against its last value: appended text is typed, removed text becomes backspaces
  let kbdLast = '';
  function kbdDiff() {
    const ta = document.getElementById('kbd-input');
    const v = ta.value;
    if (v === kbdLast) return;
    let p = 0;
    while (p < v.length && p < kbdLast.length && v[p] === kbdLast[p]) p++;
    const delCount = kbdLast.length - p, added = v.slice(p);
    kbdLast = v;
    (async () => {
      for (let i = 0; i < delCount; i++) await sendKey('backspace');
      if (added) {
        const b64 = btoa(unescape(encodeURIComponent(added)));
        await fetch('/input/text?key=' + KEY, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: b64 });
      }
    })();
    if (v.length > 2000) { ta.value = ''; kbdLast = ''; } // keep the box from growing forever
  }
  document.getElementById('kbd-input').addEventListener('input', kbdDiff);

  // ---- Account (Google sign-in) ----
  const GICON = '<svg width="18" height="18" viewBox="0 0 48 48"><path fill="#4285F4" d="M45.1 24.5c0-1.6-.1-3.1-.4-4.5H24v9h11.8c-.5 2.7-2 5-4.3 6.6v5.5h7C42.5 37 45.1 31.3 45.1 24.5z"/><path fill="#34A853" d="M24 46c5.9 0 10.8-2 14.4-5.3l-7-5.5c-2 1.3-4.5 2.1-7.4 2.1-5.7 0-10.5-3.8-12.2-9H4.5v5.7C8.1 41 15.4 46 24 46z"/><path fill="#FBBC05" d="M11.8 28.3c-.4-1.3-.7-2.7-.7-4.3s.3-3 .7-4.3v-5.7H4.5A22 22 0 0 0 2 24c0 3.6.9 7 2.5 10l7.3-5.7z"/><path fill="#EA4335" d="M24 10.8c3.2 0 6.1 1.1 8.4 3.3l6.2-6.2C34.8 4.3 29.9 2 24 2 15.4 2 8.1 7 4.5 14.3l7.3 5.7c1.7-5.2 6.5-9.2 12.2-9.2z"/></svg>';
  // The Android app sets window.AkashNative with a googleSignIn() method; a plain browser or the PC dashboard has none.
  const IS_PHONE_APP = !!(window.AkashNative && window.AkashNative.googleSignIn);
  function acctRow(a, outAction) {
    const av = a.picture ? '<img src="' + a.picture + '">' : '<div class="ph">' + (a.email || '?')[0].toUpperCase() + '</div>';
    return '<div class="acct">' + av +
      '<div class="who"><b>' + (a.name || 'Signed in') + '</b><span>' + a.email + '</span></div>' +
      '<button class="outbtn" onclick="' + outAction + '">Sign out</button></div>';
  }
  async function loadAccount() {
    try {
      const r = await api('/account');
      document.getElementById('account-upd').textContent = 'Updated ' + new Date().toLocaleTimeString();
      renderAccount(r);
    } catch { document.getElementById('account-upd').textContent = 'PC not reachable'; }
  }
  function renderAccount(r) {
    const box = document.getElementById('account-box');
    if (IS_PHONE_APP) {
      const linked = r.phone && r.pc && r.phone.email === r.pc.email;
      const appVer = window.AkashNative.version ? window.AkashNative.version() : '?';
      box.innerHTML = (r.phone ? acctRow(r.phone, 'phoneSignOut()') :
        '<button class="gbtn" onclick="phoneSignIn()">' + GICON + ' Sign in with Google</button>') +
        '<div class="phonelink">PC: <b class="' + (linked ? '' : 'off') + '">' +
        (linked ? 'Connected (' + r.pc.email + ')' : r.pc ? 'Different Google account on the PC' : 'PC has no Google account signed in') + '</b></div>' +
        '<button class="outbtn" id="app-upd-btn" style="width:100%;margin-top:10px" onclick="checkAppUpdate(this)">Akash app ' + appVer + ' &middot; Check for updates</button>';
      return;
    }
    box.innerHTML = r.pc ? acctRow(r.pc, 'googleLogout()') :
      '<button class="gbtn" id="google-btn" onclick="googleLogin()">' + GICON + ' Sign in with Google</button>' +
      '<div class="phonelink">Opens your browser to sign in. Sign in on your phone with the same Google account to connect it.</div>';
    updateNavProfile(r.pc);
  }
  // Sidebar's bottom profile widget (desktop only -- absent from the phone layout).
  function updateNavProfile(a) {
    if (!document.getElementById('nav-profile')) return;
    document.getElementById('np-avatar').innerHTML = a ? (a.picture ? '<img src="' + a.picture + '">' : (a.email || '?')[0].toUpperCase()) : '?';
    document.getElementById('np-name').textContent = a ? (a.name || a.email) : 'Not signed in';
    document.getElementById('np-role').textContent = a ? 'PC Owner' : 'Sign in to connect';
  }
  async function loadNavProfile() {
    if (!document.getElementById('nav-profile')) return;
    try { updateNavProfile((await api('/account')).pc); } catch {}
  }
  async function googleLogin() {
    const b = document.getElementById('google-btn'); if (b) { b.disabled = true; b.textContent = 'Check your browser...'; }
    try { await api('/account/login'); } catch {}
    setTimeout(loadAccount, 1000);
  }
  async function googleLogout() { try { await api('/account/logout'); } catch {} loadAccount(); }
  function checkAppUpdate(btn) {
    if (!window.AkashNative || !AkashNative.checkUpdate) return;
    btn.disabled = true; btn.textContent = 'Checking...';
    AkashNative.checkUpdate();
    setTimeout(() => { btn.disabled = false; loadAccount(); }, 2500);
  }
  function phoneSignIn() { if (window.AkashNative) AkashNative.googleSignIn(); }
  function phoneSignOut() { if (window.AkashNative) AkashNative.googleSignOut(); setTimeout(loadAccount, 300); }
  // The Android app calls this once it has a Google ID token (or null after sign-out)
  window.onPhoneGoogleToken = async function (idToken) {
    try {
      await fetch('/account/phone?key=' + KEY + '&json=1', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken })
      });
    } catch {}
    loadAccount();
  };

  function showClips(on) {
    if (on) closePane();
    if (on && document.body.classList.contains('fileview')) showFiles(false);
    document.body.classList.toggle('clipview', on);
    document.getElementById('nav-clip').classList.toggle('active', on);
    document.getElementById('nav-home').classList.toggle('active', !on);
    if (on && location.hash !== '#clips') history.replaceState(null, '', '#clips' );
    if (!on && location.hash) history.replaceState(null, '', location.pathname + location.search);
    clearInterval(clipTimer);
    if (on) { loadClips(); clipTimer = setInterval(loadClips, 3000); }
  }
  async function loadClips() {
    try {
      const r = await api('/clips');
      if (JSON.stringify(r.clips) === JSON.stringify(clipData)) return updTimes();
      clipData = r.clips;
      const list = document.getElementById('clip-list');
      if (!clipData.length) { list.innerHTML = '<p class="empty">Nothing copied on the PC yet.<br>Copy some text on the PC and it will show up here.</p>'; return; }
      list.innerHTML = '';
      clipData.forEach((c) => {
        const d = document.createElement('div'); d.className = 'clip';
        d.innerHTML = '<pre></pre><div class="meta"><div><b class="tag"></b><span></span></div><button>Copy</button></div>';
        linkify(d.querySelector('pre'), c.text);
        const only = soleURL(c.text);
        if (only) {
          const o = document.createElement('a'); o.className = 'open'; o.textContent = 'Open';
          o.href = only; o.target = '_blank'; o.rel = 'noopener noreferrer';
          d.querySelector('.meta').insertBefore(o, d.querySelector('.meta button'));
        }
        const tag = d.querySelector('.tag'); tag.textContent = c.from === 'phone' ? 'Phone' : 'PC'; tag.classList.add(c.from || 'pc');
        d.querySelector('span').dataset.t = c.at;
        d.querySelector('button').onclick = (e) => copyText(c.text, e.target);
        list.appendChild(d);
      });
      updTimes();
    } catch { document.getElementById('clip-upd').textContent = 'PC not reachable'; }
  }
  // Turn URLs in text into clickable links (built with DOM nodes, so clip text can't inject HTML)
  const URL_RE = /(https?:\\/\\/[^\\s<>"']+|www\\.[^\\s<>"']+)/gi;
  const cleanURL = (u) => u.replace(/[.,;:!?)\\]}]+$/, '');
  const hrefOf = (u) => (/^https?:\\/\\//i.test(u) ? u : 'https://' + u);
  function linkify(el, text) {
    el.textContent = '';
    let last = 0;
    text.replace(URL_RE, (m, _g, idx) => {
      const url = cleanURL(m);
      el.appendChild(document.createTextNode(text.slice(last, idx)));
      const a = document.createElement('a');
      a.href = hrefOf(url); a.textContent = url; a.target = '_blank'; a.rel = 'noopener noreferrer';
      el.appendChild(a);
      last = idx + url.length;
      return m;
    });
    el.appendChild(document.createTextNode(text.slice(last)));
  }
  // The clip is just one link -> show an "Open" button too
  function soleURL(text) {
    const t = text.trim();
    if (/\\s/.test(t)) return null;
    const m = t.match(URL_RE);
    return m && cleanURL(m[0]) === t ? hrefOf(t) : null;
  }

  function updTimes() {
    document.querySelectorAll('.clip .meta span').forEach((s) => (s.textContent = ago(+s.dataset.t)));
    document.getElementById('clip-upd').textContent = 'Updated ' + new Date().toLocaleTimeString();
  }
  // Works on plain http too (navigator.clipboard needs https)
  async function copyText(text, btn) {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch {}
    if (!ok) {
      const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length);
      try { ok = document.execCommand('copy'); } catch {}
      ta.remove();
    }
    btn.textContent = ok ? 'Copied ✓' : 'Copy failed'; btn.classList.toggle('done', ok);
    setTimeout(() => { btn.textContent = 'Copy'; btn.classList.remove('done'); }, 1500);
  }
  // ---- Phone -> PC ----
  // Anti-loop: never send back text that is already in the list (came from the PC or was sent already)
  let lastPhoneText = null;
  try { lastPhoneText = localStorage.getItem('akashtv-last-phone'); } catch {}
  const known = (t) => t === lastPhoneText || clipData.some((c) => c.text === t);

  async function pushToPC(text) {
    const r = await (await fetch('/send?key=' + KEY, { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: text })).json();
    lastPhoneText = text;
    try { localStorage.setItem('akashtv-last-phone', text); } catch {}
    loadClips();
    return r;
  }

  async function sendText() {
    const ta = document.getElementById('send-text'), btn = document.getElementById('send-btn'), m = document.getElementById('send-msg');
    const text = ta.value;
    if (!text.trim()) { m.textContent = 'Type or paste something first'; return; }
    btn.disabled = true; btn.textContent = 'Sending...';
    try { const r = await pushToPC(text); m.textContent = r.msg; if (r.ok || r.msg.startsWith('Already')) ta.value = ''; }
    catch { m.textContent = 'PC not reachable'; }
    btn.disabled = false; btn.textContent = 'Send to PC';
  }

  // Auto: when the page opens / comes back to front, read the phone clipboard and send it if it is new.
  // Browsers only allow this on https (or with permission), so it silently does nothing otherwise.
  let syncing = false;
  async function autoSync() {
    if (syncing || document.visibilityState !== 'visible' || !navigator.clipboard || !navigator.clipboard.readText) return;
    syncing = true;
    try {
      if (!clipData.length) await loadClips();
      const t = await navigator.clipboard.readText();
      if (t && t.trim() && !known(t)) {
        const r = await pushToPC(t);
        if (r.ok) document.getElementById('send-msg').textContent = 'Phone clipboard sent to PC';
      }
    } catch {}
    syncing = false;
  }
  document.addEventListener('visibilitychange', autoSync);
  window.addEventListener('focus', autoSync);
  autoSync();

  if (location.hash === '#clips') showClips(true);
  if (location.hash === '#files') showFiles(true);

  // ---- In-app update (installed app only) ----
  async function loadUpdate() {
    try {
      const u = await api('/update');
      const el = document.getElementById('upd');
      document.getElementById('ver').textContent = u.current ? 'Version ' + u.current : '';
      if (u.status === 'downloading') {
        el.innerHTML = '<b></b><div class="bar"><i></i></div>';
        el.querySelector('b').textContent = 'Downloading update ' + u.latest + '... ' + (u.percent || 0) + '%';
        el.querySelector('.bar i').style.width = (u.percent || 0) + '%';
        el.classList.add('show');
      } else if (u.status === 'ready') {
        el.innerHTML = '<b></b><button onclick="installUpdate(this)">Update now</button>';
        el.querySelector('b').textContent = 'Update ' + u.latest + ' is ready';
        el.classList.add('show');
      } else el.classList.remove('show');
    } catch {}
  }
  async function installUpdate(btn) {
    btn.disabled = true; btn.textContent = 'Installing...';
    try { const r = await api('/update/install'); toast(r.msg); } catch { toast('PC not reachable'); }
  }
  loadUpdate(); setInterval(loadUpdate, 5000);
  if (['#sound', '#display', '#remote'].includes(location.hash)) showPane(location.hash.slice(1));

  // ---- Auto-download: files sent from the PC start downloading by themselves while this page is open ----
  let seen = null;
  try { seen = JSON.parse(localStorage.getItem('akashtv-seen') || 'null'); } catch {}
  const saveSeen = () => { try { localStorage.setItem('akashtv-seen', JSON.stringify(seen.slice(-300))); } catch {} };
  function toast(text) {
    let t = document.getElementById('toast');
    if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
    t.textContent = text; t.classList.add('show');
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 3500);
  }
  function startDownload(f) {
    const a = document.createElement('a');
    a.href = '/download?id=' + f.id + '&key=' + KEY; a.setAttribute('download', f.name);
    document.body.appendChild(a); a.click(); a.remove();
  }
  async function checkShared() {
    if (document.visibilityState !== 'visible') return;
    try {
      const { shared: list } = await api('/shared');
      if (seen === null) { seen = list.map((f) => f.id); return saveSeen(); } // first visit: don't download old ones
      const fresh = list.filter((f) => !seen.includes(f.id)).reverse();
      for (const f of fresh) {
        seen.push(f.id);
        toast('Downloading ' + f.name + ' from PC');
        startDownload(f);
        await sleepMs(800); // small gap so the browser accepts several downloads
      }
      if (fresh.length) { saveSeen(); if (document.body.classList.contains('fileview')) { filesSig = ''; loadFiles(); } }
    } catch {}
  }
  checkShared();
  setInterval(checkShared, 2500);
  document.addEventListener('visibilitychange', checkShared);

  // Heartbeat: PC tracks the clipboard only while this page is open and visible
  let hb = null;
  const ping = () => fetch('/ping?key=' + KEY).catch(() => {});
  function heartbeat() {
    clearInterval(hb);
    if (document.visibilityState === 'visible') { ping(); hb = setInterval(ping, 3000); }
  }
  document.addEventListener('visibilitychange', heartbeat);
  heartbeat();

  const ASK = {
    sleep:    { t: 'Sleep PC?',     d: 'PC will go to sleep. You will need to wake it manually.', y: 'Sleep' },
    restart:  { t: 'Restart PC?',   d: 'PC will restart now. Unsaved work will be lost.',         y: 'Restart' },
    shutdown: { t: 'Power off PC?', d: 'PC will shut down now. Unsaved work will be lost.',       y: 'Power off' }
  };
  const $ = (id) => document.getElementById(id);
  function sheet(open) { $('sheet').classList.toggle('open', open); }
  function closeConfirm() { $('confirm').classList.remove('open'); }
  function power(b) {
    const a = b.dataset.a, q = ASK[a];
    sheet(false);
    $('c-ic').innerHTML = b.querySelector('span').innerHTML;
    $('c-title').textContent = q.t; $('c-text').textContent = q.d; $('c-yes').textContent = q.y;
    $('c-yes').onclick = () => { closeConfirm(); act(a); };
    $('confirm').classList.add('open');
  }
  loadNavProfile();
  setInterval(loadNavProfile, 60000);
</script>`;

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  // App icon for the phone home-screen shortcut (not secret)
  if (u.pathname === '/icon.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' });
    return fs.createReadStream(path.join(ROOT, 'assets', 'icon.png')).pipe(res);
  }
  if (u.searchParams.get('key') !== KEY) { res.writeHead(403); return res.end('Forbidden'); }
  if (u.pathname === '/ping') { touch(); res.writeHead(204); return res.end(); }
  if (u.pathname === '/files') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ files: listDownloads(), shared: sharedList() }));
  }
  if (u.pathname === '/update') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(updateState()));
  }
  if (u.pathname === '/update/check' && updater) { updater.check(); res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(updateState())); }
  if (u.pathname === '/update/install' && updater) {
    const st = updateState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: st.status === 'ready', msg: st.status === 'ready' ? 'Installing update, Akash will restart' : 'No update ready yet' }));
    if (st.status === 'ready') setTimeout(() => updater.install(), 1500);
    return;
  }
  const sendJSON = (o) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/account') { sendJSON(googleAuth.status()); return; }
  if (u.pathname === '/account/login') { sendJSON(googleAuth.login()); return; }
  if (u.pathname === '/account/logout') { googleAuth.logout(); sendJSON({ ok: true }); return; }
  if (u.pathname === '/account/phone' && req.method === 'POST') {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
    req.on('end', async () => {
      let idToken = null;
      try { idToken = JSON.parse(body).idToken; } catch {}
      sendJSON(await googleAuth.checkPhoneToken(idToken));
    });
    return;
  }
  if (u.pathname === '/audio') {
    const a = u.searchParams;
    let cmd = 'vol';
    if (a.has('device')) cmd = 'set ' + a.get('device').replace(/[^A-Za-z0-9{}.-]/g, '');
    else if (a.has('volume')) cmd = 'setvol ' + Math.max(0, Math.min(100, parseInt(a.get('volume'), 10) || 0));
    else if (a.has('adjust')) cmd = 'adjustvol ' + Math.max(-100, Math.min(100, parseInt(a.get('adjust'), 10) || 0));
    else if (a.has('mute')) cmd = 'mute ' + (a.get('mute') === '1' ? 1 : 0);
    audioCmd(cmd).then(sendJSON);
    return;
  }
  if (u.pathname === '/input/move') {
    const dx = Math.round(parseFloat(u.searchParams.get('dx')) || 0);
    const dy = Math.round(parseFloat(u.searchParams.get('dy')) || 0);
    inputCmd('move ' + dx + ' ' + dy).then(sendJSON);
    return;
  }
  if (u.pathname === '/input/click') {
    const btn = ['left', 'right', 'middle'].includes(u.searchParams.get('button')) ? u.searchParams.get('button') : 'left';
    inputCmd('click ' + btn).then(sendJSON);
    return;
  }
  if (u.pathname === '/input/scroll') {
    const amt = Math.max(-2000, Math.min(2000, parseInt(u.searchParams.get('amount'), 10) || 0));
    inputCmd('scroll ' + amt).then(sendJSON);
    return;
  }
  if (u.pathname === '/input/key') {
    const name = (u.searchParams.get('name') || '').replace(/[^a-z]/g, '');
    inputCmd('key ' + name).then(sendJSON);
    return;
  }
  if (u.pathname === '/input/text' && req.method === 'POST') {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 20000) req.destroy(); });
    req.on('end', () => { inputCmd('text ' + body.trim()).then(sendJSON); });
    return;
  }
  if (u.pathname === '/displays') {
    const want = u.searchParams.get('select');
    listDisplays().then((list) => {
      if (want) {
        const d = list.find((x) => String(x.index) === want);
        if (d) {
          writeSettings({ ...readSettings(), display: { x: d.x, y: d.y, width: d.width, height: d.height } });
          list.forEach((x) => (x.selected = x === d));
          console.log('[DISPLAY] selected', d.name);
        }
      }
      sendJSON({ displays: list });
    });
    return;
  }
  if (u.pathname === '/shared') {
    touch();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ shared: sharedList() }));
  }
  if (u.pathname === '/upload' && req.method === 'PUT') return receiveUpload(req, res, u.searchParams.get('name'));
  if (u.pathname === '/download') return sendDownload(res, u.searchParams.get('name'), u.searchParams.get('id'));
  // Right-click "Send to AKASH TV" on the PC (only accepted from this PC itself)
  if (u.pathname === '/share' && req.method === 'POST') {
    if (!isLocal(req)) { res.writeHead(403); return res.end('Forbidden'); }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const items = body.split(String.fromCharCode(10)).map((x) => x.trim()).filter(Boolean).map(addShared).filter(Boolean);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: items.length > 0, count: items.length }));
    });
    return;
  }
  if (u.pathname === '/unshare') {
    shared = shared.filter((s) => s.id !== u.searchParams.get('id')); saveShared();
    res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true}');
  }
  if (u.pathname === '/clips') {
    touch();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ clips }));
  }
  // Phone -> PC clipboard (POST body = plain text)
  if (u.pathname === '/send' && req.method === 'POST') {
    touch();
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > MAX_SEND) req.destroy(); });
    req.on('end', () => {
      const ok = body.length > 0 && setPCClipboard(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok, msg: ok ? 'Sent to PC clipboard' : body ? 'Already on PC clipboard' : 'Nothing to send' }));
    });
    return;
  }
  if (u.pathname === '/clipboard') u.pathname = '/'; // direct link: /clipboard?key=... opens the page (use #clips)
  if (u.pathname === '/manifest.json') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json' });
    return res.end(JSON.stringify({
      name: 'Akash', short_name: 'Akash', start_url: `/?key=${KEY}`, scope: '/',
      display: 'standalone', background_color: '#ffffff', theme_color: '#ffffff',
      icons: [{ src: '/icon.png', sizes: '256x256', type: 'image/png', purpose: 'any' }]
    }));
  }
  let msg = isRunning() ? 'AKASH TV is running' : 'AKASH TV is stopped';
  const action = u.pathname.slice(1);
  if (action === 'start') msg = startApp();
  else if (action === 'stop') msg = stopApp();
  else if (POWER[action]) {
    msg = POWER[action].msg;
    console.log('[LAUNCHER] power:', action);
    setTimeout(POWER[action].run, 1500);
  }
  if (u.searchParams.has('json')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ msg, running: isRunning() }));
  }
  // No-store: the phone (WebView/browser) must always refetch, never show a stale cached page
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(page(msg, u.searchParams.get('desktop') === '1'));
}).listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log('AKASH TV launcher ready. Open on your phone (same Wi-Fi):');
  for (const ip of ips) console.log(`  http://${ip}:${PORT}/?key=${KEY}`);
}).on('error', (e) => console.log('[LAUNCHER] could not listen on port ' + PORT + ':', e.code));

// ---- Auto-discovery: a phone signed into the same Google account finds this PC without
// anyone pasting a link. While someone is signed in here, keep the pairing relay (akash
// website) updated with our current LAN link so the phone can look it up by email.
// Skip virtual adapters (VMware/VirtualBox/Hyper-V/Tailscale/...): a phone on the real
// Wi-Fi can't reach those, so picking one by accident would make auto-connect fail silently.
const NOT_REAL_LAN = /vmware|virtualbox|vbox|hyper-v|vethernet|virtual|loopback|tailscale|zerotier|docker|wsl/i;
function lanIp() {
  const real = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (NOT_REAL_LAN.test(name)) continue;
    for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal) real.push(a.address);
  }
  return real[0] || null;
}
function pushConnection() {
  const ip = lanIp();
  if (ip) googleAuth.pushConnection(`http://${ip}:${PORT}/?key=${KEY}`);
}
setTimeout(pushConnection, 2000);
setInterval(pushConnection, 60 * 1000);
