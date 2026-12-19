// Installed app, "launcher" mode (Akash.exe --launcher): runs in the background with a tray icon,
// serves the phone page, starts the TV window on demand and keeps the app up to date.
const { app, Tray, Menu, clipboard, shell, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile, execFileSync, spawn } = require('child_process');

module.exports = function runLauncher(DATA_DIR, opts = {}) {
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  // Opening Akash again (desktop icon) while the launcher runs: show the dashboard
  app.on('second-instance', (e, argv) => { if (!argv.includes('--launcher')) showDashboard(); });
  let dash = null;
  let launcher = null;

  // After an update the app restarts by itself: reopen the TV only if it was open, never pop the dashboard
  let afterUpdate = null;
  try {
    const flag = path.join(DATA_DIR, 'post-update.json');
    afterUpdate = JSON.parse(fs.readFileSync(flag, 'utf8'));
    fs.rmSync(flag, { force: true });
    if (Date.now() - afterUpdate.at > 10 * 60 * 1000) afterUpdate = null;
  } catch {}

  function showDashboard() {
    if (!app.isReady()) return;
    if (dash && !dash.isDestroyed()) { if (dash.isMinimized()) dash.restore(); dash.show(); dash.focus(); return; }
    let key = '';
    try { key = JSON.parse(fs.readFileSync(keyFile, 'utf8')).key; } catch {}
    dash = new BrowserWindow({
      width: 980, height: 660, minWidth: 760, minHeight: 540, title: 'Akash Desktop', backgroundColor: '#ffffff',
      icon: path.join(__dirname, 'assets', 'icon.png'), autoHideMenuBar: true, show: false
    });
    dash.setMenuBarVisibility(false);
    dash.on('page-title-updated', (e) => e.preventDefault()); // keep "Akash Desktop" (the TV window is "AKASH TV")
    dash.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
    dash.once('ready-to-show', () => dash.show());
    dash.on('closed', () => { dash = null; });
    // &desktop=1 switches the page to the left-sidebar layout instead of the phone's bottom nav bar
    const load = (n) => dash && dash.loadURL(`http://127.0.0.1:8765/?key=${key}&desktop=1`).catch(() => n > 0 && setTimeout(() => load(n - 1), 500));
    load(20);
  }

  // launcher.js reads these to find its data folder and the .exe to start
  process.env.AKASH_DATA = DATA_DIR;
  process.env.AKASH_EXE = process.execPath;

  let tray = null;
  const unpacked = __dirname.replace('app.asar', 'app.asar.unpacked');
  const keyFile = path.join(DATA_DIR, 'launcher.json');

  app.whenReady().then(() => {
    launcher = require('./launcher.js');
    if (afterUpdate) { if (afterUpdate.tvWasRunning) launcher.startApp(); } else if (opts.showDashboard) showDashboard();

    // Start with Windows, in the background
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args: ['--launcher'] });
    registerContextMenu();

    const updater = makeUpdater();
    launcher.setUpdater(updater);

    tray = new Tray(path.join(__dirname, 'assets', 'icon.png'));
    tray.setToolTip('Akash');
    const menu = () => Menu.buildFromTemplate([
      { label: 'Open dashboard', click: () => showDashboard() },
      { label: 'Start AKASH TV', click: () => launcher.startApp() },
      { label: 'Copy phone link', click: () => clipboard.writeText(phoneLink()) },
      { type: 'separator' },
      { label: `Version ${app.getVersion()}`, enabled: false },
      { label: updater.label(), click: () => (updater.state().status === 'ready' ? updater.install() : updater.check()) },
      { type: 'separator' },
      { label: 'Quit Akash (phone control stops)', click: () => app.quit() }
    ]);
    tray.setContextMenu(menu());
    tray.on('click', () => { tray.setContextMenu(menu()); showDashboard(); });
    tray.on('right-click', () => tray.setContextMenu(menu()));
  });

  // Keep running with no windows
  app.on('window-all-closed', () => {});

  function phoneLink() {
    let key = '';
    try { key = JSON.parse(fs.readFileSync(keyFile, 'utf8')).key; } catch {}
    const ip = Object.values(os.networkInterfaces()).flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address)
      .find((a) => a.startsWith('192.168.')) || '127.0.0.1';
    return `http://${ip}:8765/?key=${key}`;
  }

  // Right-click on any file -> "Send to AKASH TV" (current user only, no admin needed)
  function registerContextMenu() {
    const base = 'HKCU\\Software\\Classes\\*\\shell\\AkashTV';
    const vbs = path.join(unpacked, 'send-to-akashtv.vbs');
    const icon = path.join(unpacked, 'assets', 'icon.ico');
    const cmd = `wscript.exe "${vbs}" "--keyfile=${keyFile}" "%1"`;
    const reg = (args) => { try { execFileSync('reg', args, { windowsHide: true }); } catch {} };
    reg(['add', base, '/ve', '/d', 'Send to AKASH TV', '/f']);
    reg(['add', base, '/v', 'Icon', '/d', icon, '/f']);
    reg(['add', base + '\\command', '/ve', '/d', cmd, '/f']);
  }

  // ---- In-app update from GitHub Releases (arakash-developer/akash-app-host) ----
  function makeUpdater() {
    let state = { status: 'idle', current: app.getVersion(), latest: null, percent: 0, error: null };
    const set = (s) => { state = { ...state, ...s }; if (tray) tray.setToolTip('Akash ' + app.getVersion() + (state.status === 'ready' ? ' (update ready)' : '')); };

    if (!app.isPackaged) return { state: () => ({ ...state, status: 'dev' }), check() {}, install() {}, label: () => 'Updates: dev build' };

    const { autoUpdater } = require('electron-updater');
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = false; // we install on purpose (phone button / tray), not on random quits
    autoUpdater.on('checking-for-update', () => set({ status: 'checking', error: null }));
    autoUpdater.on('update-not-available', () => set({ status: 'latest' }));
    autoUpdater.on('update-available', (i) => set({ status: 'downloading', latest: i.version, percent: 0 }));
    autoUpdater.on('download-progress', (p) => set({ status: 'downloading', percent: Math.round(p.percent) }));
    autoUpdater.on('update-downloaded', (i) => set({ status: 'ready', latest: i.version, percent: 100 }));
    autoUpdater.on('error', (e) => set({ status: 'error', error: String((e && e.message) || e).slice(0, 200) }));

    const check = () => { if (state.status !== 'downloading' && state.status !== 'ready') autoUpdater.checkForUpdates().catch(() => {}); };
    setTimeout(check, 10 * 1000);
    setInterval(check, 2 * 60 * 60 * 1000); // every 2 hours

    return {
      state: () => state,
      check,
      label: () => ({ ready: `Install update ${state.latest} now`, downloading: `Downloading update ${state.percent}%`, checking: 'Checking for updates...' }[state.status] || 'Check for updates'),
      install() {
        if (state.status !== 'ready') return;
        // Remember whether the TV was open, so it comes back after the update (and stays closed if it was)
        let tvWasRunning = false;
        try { tvWasRunning = /Akash\.exe/i.test(execFileSync('tasklist', ['/FI', 'WINDOWTITLE eq AKASH TV', '/NH'], { encoding: 'utf8', windowsHide: true })); } catch {}
        try { fs.writeFileSync(path.join(DATA_DIR, 'post-update.json'), JSON.stringify({ tvWasRunning, at: Date.now() })); } catch {}
        execFile('taskkill', ['/FI', 'WINDOWTITLE eq AKASH TV', '/F'], () => {
          setTimeout(() => autoUpdater.quitAndInstall(true, true), 800); // silent install, then start Akash again
        });
      }
    };
  }
};
