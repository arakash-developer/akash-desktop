// Google sign-in: the PC signs in once (desktop OAuth, opens the system browser, loopback redirect),
// the phone signs in with its own native Google Sign-In and sends the PC its ID token. We just check
// whether the two are the same email. This is identity/UX only -- real access control is still the
// LAN link key (?key=...), so a sign-in hiccup can never lock anyone out of the PC.
//
// The client id/secret in google-oauth.json are NOT treated as confidential: this is Google's own
// guidance for installed/desktop/mobile apps (https://developers.google.com/identity/protocols/oauth2/native-app)
// -- the real secret is the LAN key above.
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

let CREDS = null;
try { CREDS = JSON.parse(fs.readFileSync(path.join(__dirname, 'google-oauth.json'), 'utf8')); } catch {}

function openUrl(url) {
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd);
}

function postForm(urlStr, form) {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams(form).toString();
    const u = new URL(urlStr);
    const req = https.request(
      { hostname: u.hostname, path: u.pathname, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } },
      (res) => { let data = ''; res.on('data', (c) => (data += c)); res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } }); }
    );
    req.on('error', reject); req.write(body); req.end();
  });
}
function getJSON(urlStr) {
  return new Promise((resolve, reject) => {
    https.get(urlStr, (res) => { let data = ''; res.on('data', (c) => (data += c)); res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } }); }).on('error', reject);
  });
}
const verified = (v) => v === true || v === 'true';

// Pairing relay (akash-website, backed by MongoDB): lets the phone find this PC by Google
// account instead of pasting a link. Not a security boundary -- just a directory, the same
// way "copy the phone link" was; the real access control is still the ?key= in the link.
const RELAY_URL = 'https://akashsoft.vercel.app/api/connect';
function postJSON(urlStr, data) {
  return new Promise((resolve) => {
    const body = JSON.stringify(data);
    const u = new URL(urlStr);
    const req = https.request(
      { hostname: u.hostname, path: u.pathname, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      (res) => { res.on('data', () => {}); res.on('end', resolve); }
    );
    req.on('error', () => resolve());
    req.write(body); req.end();
  });
}

module.exports = function (DATA) {
  const FILE = path.join(DATA, 'google-account.json');
  const getAccount = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return null; } };
  const logout = () => { try { fs.rmSync(FILE, { force: true }); } catch {} };

  let pending = null; // { server, state, verifier, port }
  function cleanup() { if (pending) { try { pending.server.close(); } catch {} pending = null; } }

  async function finish(code, retState) {
    const p = pending;
    if (!p || retState !== p.state || !code) return cleanup();
    try {
      const redirectUri = `http://127.0.0.1:${p.port}/callback`;
      const tok = await postForm('https://oauth2.googleapis.com/token', {
        client_id: CREDS.desktop.clientId, client_secret: CREDS.desktop.clientSecret,
        code, code_verifier: p.verifier, grant_type: 'authorization_code', redirect_uri: redirectUri
      });
      if (!tok.id_token) throw new Error(tok.error_description || tok.error || 'no id_token');
      const info = await getJSON('https://oauth2.googleapis.com/tokeninfo?id_token=' + tok.id_token);
      if (!verified(info.email_verified)) throw new Error('email not verified');
      fs.mkdirSync(DATA, { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify({ email: info.email, name: info.name || '', picture: info.picture || '', connectedAt: Date.now() }, null, 2));
      console.log('[GOOGLE] PC signed in as', info.email);
    } catch (e) { console.log('[GOOGLE] sign-in failed:', e.message); }
    cleanup();
  }

  function login() {
    if (!CREDS) return { ok: false, error: 'Google sign-in is not configured' };
    if (pending) return { ok: true };
    const state = crypto.randomBytes(16).toString('base64url');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/callback') { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<title>Akash</title><body style="font:16px system-ui;background:#121212;color:#fff;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">Signed in. You can close this tab and go back to Akash.</body>');
      finish(u.searchParams.get('code'), u.searchParams.get('state'));
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      pending = { server, state, verifier, port };
      const redirectUri = `http://127.0.0.1:${port}/callback`;
      const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: CREDS.desktop.clientId, redirect_uri: redirectUri, response_type: 'code',
        scope: 'openid email profile', code_challenge: challenge, code_challenge_method: 'S256',
        state, prompt: 'select_account'
      });
      openUrl(authUrl);
      setTimeout(() => { if (pending && pending.state === state) cleanup(); }, 5 * 60 * 1000); // give up after 5 min
    });
    return { ok: true };
  }

  // The phone sends its own Google ID token (requested with the "web" client as audience); we verify
  // it with Google directly, then just compare the email to the PC's signed-in account.
  async function checkPhoneToken(idToken) {
    if (!idToken) { lastPhone = null; return { pc: getAccount(), phone: null }; }
    try {
      const info = await getJSON('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken));
      if (!CREDS || !CREDS.web || info.aud !== CREDS.web.clientId || !verified(info.email_verified)) throw new Error('bad token');
      lastPhone = { email: info.email, name: info.name || '', picture: info.picture || '' };
    } catch (e) { console.log('[GOOGLE] phone token rejected:', e.message); }
    return { pc: getAccount(), phone: lastPhone };
  }
  let lastPhone = null;

  // Called every so often by the launcher with this PC's current LAN link while someone is signed in.
  function pushConnection(link) {
    const acc = getAccount();
    if (acc) postJSON(RELAY_URL, { email: acc.email, link });
  }

  return { getAccount, login, logout, checkPhoneToken, pushConnection, status: () => ({ pc: getAccount(), phone: lastPhone }) };
};
