#!/usr/bin/env node
'use strict';
/*
 * On-demand authentication worker for Campus WiFi Guard.
 *
 * Called by monitor_daemon.py only when the Internet probe detects a captive
 * portal. Strategy:
 *   1. Srun (深澜) HTTP API (silent, ~1 second) when portal.type == "srun"
 *   2. Headless Chromium form login with configurable CSS selectors
 *   3. Visible Chromium window for captcha / manual sign-in
 *
 * Prints one final line: AUTH_RESULT={...} for the Python daemon to parse.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const core = require('./lib/monitor_core');

const ROOT = __dirname;
const DATA_DIR = process.env.CAMPUS_WIFI_GUARD_DATA_DIR
  ? path.resolve(process.env.CAMPUS_WIFI_GUARD_DATA_DIR)
  : ROOT;
const CONFIG_FILE = process.env.CAMPUS_WIFI_GUARD_CONFIG
  ? path.resolve(process.env.CAMPUS_WIFI_GUARD_CONFIG)
  : path.join(DATA_DIR, 'config.json');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'monitor.log');
const RUN_LOCK_FILE = path.join(DATA_DIR, 'run.lock');
const CRED_FILE = path.join(DATA_DIR, 'credentials.dat');
const CRED_DECRYPT_SCRIPT = path.join(ROOT, 'scripts', 'decrypt_secret.ps1');

const RAW_ARGV = process.argv.slice(2);
const ARGS = new Set(RAW_ARGV);
const TRIGGER = (() => {
  const hit = RAW_ARGV.find((a) => a.startsWith('--trigger='));
  return hit ? hit.slice('--trigger='.length).slice(0, 120) : '后台监控触发';
})();
const NO_POPUP = ARGS.has('--no-popup');

let config = {};
try {
  config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
} catch (e) {
  console.error(`读取配置失败（${CONFIG_FILE}）：${e.message}`);
  process.exit(2);
}

const NETWORK = config.network || {};
const PORTAL = config.portal || {};
const SSID = String(NETWORK.ssid || '').trim();
if (!SSID) {
  console.error('配置缺少 network.ssid');
  process.exit(2);
}
const PORTAL_TYPE = String(PORTAL.type || 'srun').toLowerCase();
const PORTAL_AC_ID = String(PORTAL.acId || '1');
const LOGIN_PATH = String(PORTAL.loginPath || (PORTAL_TYPE === 'srun'
  ? `/srun_portal_pc?ac_id=${PORTAL_AC_ID}&theme=pro`
  : '/'));
const BROWSER_CFG = PORTAL.browser || {};
const BROWSER_SELECTORS = BROWSER_CFG.selectors || {};
const SUCCESS_URL_PATTERN = String(BROWSER_CFG.successUrlPattern || 'srun_portal_success');
const PROBES = core.normalizeProbes(config.probes);
const MON = Object.assign({
  checkIntervalSec: 10,
  probeTimeoutMs: 3000,
  portalProbeTimeoutMs: 3500,
  ssidRefreshSec: 60,
  reconnectCooldownSec: 25,
  reconnectWaitSec: 20,
  authRetryBaseSec: 30,
  authRetryMaxSec: 900,
  stateHeartbeatSec: 60,
  heartbeatLogMin: 60,
  autoReconnect: true,
  useBrowserFallback: true,
  showNotifications: true,
  openPortalOnFailure: true,
}, config.monitor || {});

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errText = (e) => String((e && e.message) ? e.message : (e || '未知错误')).replace(/\s+/g, ' ').slice(0, 300);
const clampSec = (v, d, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.min(max, Math.max(min, n));
};

function timestamp() {
  try {
    return new Date().toLocaleString('sv-SE', { hour12: false });
  } catch {
    return new Date().toISOString();
  }
}

function log(message) {
  const line = `[${timestamp()}] ${message}`;
  try { console.log(line); } catch {}
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch {}
}

// ---------- Process helpers ----------
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

function readPidFile(file) {
  try { return parseInt(fs.readFileSync(file, 'utf8').trim(), 10) || 0; } catch { return 0; }
}

let runLockHeld = false;
function acquireRunLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(RUN_LOCK_FILE, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      runLockHeld = true;
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') return false;
      const pid = readPidFile(RUN_LOCK_FILE);
      if (pid && pid !== process.pid && pidAlive(pid)) return false;
      try { fs.unlinkSync(RUN_LOCK_FILE); } catch {}
    }
  }
  return false;
}

function releaseRunLock() {
  if (!runLockHeld) return;
  runLockHeld = false;
  try {
    if (readPidFile(RUN_LOCK_FILE) === process.pid) fs.unlinkSync(RUN_LOCK_FILE);
  } catch {}
}

function decodeOutput(buf) {
  if (!buf) return '';
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch {}
  try { return new TextDecoder('gbk').decode(b); } catch { return b.toString('utf8'); }
}

function runCmd(cmd, args, timeoutMs = 12000) {
  try {
    const r = spawnSync(cmd, args, { timeout: timeoutMs, windowsHide: true });
    return {
      status: r.status,
      stdout: decodeOutput(r.stdout),
      stderr: decodeOutput(r.stderr),
      error: r.error ? r.error.message : '',
    };
  } catch (e) {
    return { status: -1, stdout: '', stderr: '', error: errText(e) };
  }
}

// ---------- WLAN status ----------
function getIPv4ForInterface(preferredName) {
  const all = os.networkInterfaces();
  const usable = (addr) => addr && (addr.family === 'IPv4' || addr.family === 4) &&
    !addr.internal && !String(addr.address).startsWith('169.254.');
  if (preferredName) {
    for (const [name, addrs] of Object.entries(all)) {
      if (name.toLowerCase() === preferredName.toLowerCase()) {
        const hit = (addrs || []).find(usable);
        if (hit) return hit.address;
      }
    }
  }
  const skip = /vethernet|vmware|virtualbox|vbox|hyper-v|wsl|loopback|bluetooth|tailscale|zerotier|tap|tun/i;
  for (const [name, addrs] of Object.entries(all)) {
    if (skip.test(name)) continue;
    const hit = (addrs || []).find(usable);
    if (hit) return hit.address;
  }
  return '';
}

function getWlanStatus() {
  const r = runCmd('netsh', ['wlan', 'show', 'interfaces'], 8000);
  const ifaces = core.parseNetshInterfaces(r.stdout);
  const connectedList = ifaces.filter((i) => core.isConnectedState(i.state) && i.ssid);
  const connected = connectedList.find((i) => i.ssid === SSID) || connectedList[0] || null;
  const chosen = connected || ifaces.find((i) => i.name) || ifaces[0] || null;
  const ssid = connected ? String(connected.ssid || '') : '';
  const name = (chosen && chosen.name) || (connected && connected.name) || '';
  const target = !!(connected && ssid === SSID);
  const ip = target ? getIPv4ForInterface(name) : (connected ? getIPv4ForInterface(connected.name) : '');
  return {
    present: !!ifaces.length && !!(chosen && (chosen.name || chosen.state || chosen.description)),
    name,
    state: (chosen && chosen.state) || '',
    ssid: ssid || (chosen && chosen.ssid) || '',
    connected: !!connected,
    target,
    other: !!(connected && ssid !== SSID),
    ip,
    error: r.status === 0 ? '' : ((r.error || r.stderr || '').trim().slice(0, 140) || `netsh exit=${r.status}`),
  };
}

// ---------- Internet probes ----------
async function probeOnce(def, timeoutMs) {
  try {
    const res = await fetch(def.url, {
      redirect: 'manual',
      headers: {
        'User-Agent': USER_AGENT,
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const headers = {};
    res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    const buf = Buffer.from(await res.arrayBuffer());
    const c = core.classifyProbeResponse(def, res.status, headers, buf.subarray(0, 8192));
    return { name: def.name, state: c.state, via: c.via, detail: c.detail, location: c.location, status: res.status };
  } catch (e) {
    const detail = (e && e.name === 'TimeoutError') ? 'timeout' : errText(e);
    return { name: def.name, state: 'error', detail, error: detail };
  }
}

async function probeInternet(timeoutMs) {
  const results = [];
  for (const def of PROBES) {
    const r = await probeOnce(def, timeoutMs);
    results.push(r);
    if (r.state === 'online') return { state: 'online', via: r.via, results };
  }
  const combined = core.combineProbeResults(results);
  combined.results = results;
  return combined;
}

async function waitOnline(totalMs, timeoutMs) {
  const started = Date.now();
  let last = { state: 'offline', detail: '未检测' };
  while (true) {
    last = await probeInternet(timeoutMs);
    if (last.state === 'online') return last;
    const left = totalMs - (Date.now() - started);
    if (left <= 0) return last;
    await sleep(Math.min(1200, left));
  }
}

// ---------- Credentials & portal ----------
let credCache = null;
let credMtime = 0;
function loadCredentials() {
  if (!fs.existsSync(CRED_FILE)) {
    throw new Error('尚未保存登录凭据，请先运行 cmd\\set-credentials.cmd 设置');
  }
  let st;
  try { st = fs.statSync(CRED_FILE); } catch { throw new Error('无法读取本机加密凭据文件'); }
  if (credCache && st.mtimeMs === credMtime) return credCache;
  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', CRED_DECRYPT_SCRIPT, '-Path', CRED_FILE,
  ], { timeout: 15000, windowsHide: true });
  if (r.status !== 0) throw new Error('读取本机加密凭据失败，请重新运行 cmd\\set-credentials.cmd');
  const b64 = decodeOutput(r.stdout).replace(/\s+/g, '');
  if (!b64) throw new Error('读取本机加密凭据失败（无返回）');
  let obj;
  try { obj = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')); } catch { throw new Error('本机加密凭据内容无效'); }
  if (!obj || !obj.username || !obj.password) {
    throw new Error('本机凭据不完整，请重新运行 cmd\\set-credentials.cmd');
  }
  credCache = { username: String(obj.username), password: String(obj.password) };
  credMtime = st.mtimeMs;
  return credCache;
}

function compilePortalPattern() {
  const raw = String(PORTAL.pageMatchPattern || 'CONFIG|srun_portal|srun_portal_pc|校园网认证|password|username');
  try { return new RegExp(raw, 'i'); } catch {
    return /\bCONFIG\b|srun_portal|srun_portal_pc|校园网认证|password|username/i;
  }
}

async function resolvePortal(wlan) {
  const pagePattern = compilePortalPattern();
  const bases = [...new Set([PORTAL.baseUrl, ...(PORTAL.fallbackBaseUrls || [])]
    .map((u) => String(u || '').replace(/\/+$/, '')).filter(Boolean))];
  if (!bases.length) throw new Error('配置缺少 portal.baseUrl');
  let localIp = (wlan && wlan.target && wlan.ip) || '';
  if (!localIp) {
    const w = getWlanStatus();
    localIp = (w.target && w.ip) || '';
  }
  let lastErr = '';
  for (const base of bases) {
    const loginUrl = base + LOGIN_PATH;
    try {
      const res = await fetch(loginUrl, {
        redirect: 'manual',
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(6000),
      });
      if (res.status !== 200) { lastErr = `HTTP ${res.status}`; continue; }
      const text = await res.text();
      if (!pagePattern.test(text)) { lastErr = '返回内容不符合 portal.pageMatchPattern'; continue; }
      const acidM = text.match(/\bacid\s*:\s*["']?(\d+)/i) || text.match(/\bac_id=(\d+)/i);
      const ipM = text.match(/\bip\s*:\s*["']([0-9a-fA-F:.]+)["']/i);
      const ip = localIp || (ipM ? ipM[1] : '');
      if (!ip) { lastErr = '无法确定当前 WLAN 的 IPv4 地址'; continue; }
      return {
        baseUrl: base,
        loginUrl,
        acid: acidM ? acidM[1] : PORTAL_AC_ID,
        ip,
        portalIp: ipM ? ipM[1] : '',
      };
    } catch (e) {
      lastErr = errText(e);
    }
  }
  throw new Error(`无法访问认证门户（${lastErr || '连接失败'}）`);
}

// ---------- Notifications / browser ----------
function psSingleQuote(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }
function notify(title, message) {
  if (NO_POPUP || MON.showNotifications === false) return;
  try {
    const script = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show(${psSingleQuote(message)}, ${psSingleQuote(title)}, [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Information) | Out-Null`;
    const b64 = Buffer.from(script, 'utf16le').toString('base64');
    const p = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', b64], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    p.unref();
  } catch {}
}

function openPortalInDefaultBrowser(url) {
  if (NO_POPUP || MON.openPortalOnFailure === false) return;
  try {
    const b = require('./lib/browser');
    const browser = b.resolveBrowserPath(BROWSER_CFG.executablePath || '');
    if (browser) {
      const p = spawn(browser, [url], { detached: true, stdio: 'ignore' });
      p.unref();
    } else {
      const p = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
      p.unref();
    }
  } catch {}
}

function cleanupOldBrowserProfiles() {
  const dir = path.join(DATA_DIR, 'browser-profile');
  if (!fs.existsSync(dir)) return;
  const cutoff = Date.now() - 24 * 3600 * 1000;
  try {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      try {
        const st = fs.statSync(p);
        if (st.isDirectory() && st.mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}

async function runBrowserLogin({ visible, portal, cred, keepOpenOnCaptcha }) {
  const { loginViaBrowser } = require('./lib/browser');
  const profileDir = path.join(DATA_DIR, 'browser-profile', `auth-${Date.now()}-${Math.floor(Math.random() * 100000)}`);
  const timeoutMs = clampSec(MON.probeTimeoutMs, 3000, 1000, 8000);
  return await loginViaBrowser({
    browserPath: BROWSER_CFG.executablePath || '',
    profileDir,
    portalLoginUrl: portal.loginUrl,
    portalBaseUrl: portal.baseUrl,
    username: cred.username,
    password: cred.password,
    selectors: BROWSER_SELECTORS,
    successUrlPattern: SUCCESS_URL_PATTERN,
    headless: !visible,
    keepBrowserOpen: false,
    keepOpenOnCaptcha,
    totalTimeoutMs: 45000,
    isOnline: async () => (await probeInternet(Math.min(timeoutMs, 2500))).state === 'online',
    log: (m) => log(m),
  });
}

// ---------- Authentication flow ----------
async function verifyOnlineAfterLogin(waitMs) {
  const timeoutMs = clampSec(MON.probeTimeoutMs, 3000, 1000, 5000);
  return await waitOnline(waitMs, timeoutMs);
}

async function performAuth(trigger, wlan) {
  if (!acquireRunLock()) {
    return { ok: false, skipped: true, error: '其他认证任务正在运行' };
  }
  try {
    const pre = await probeInternet(clampSec(MON.probeTimeoutMs, 3000, 1000, 5000));
    if (pre.state === 'online') {
      log('自动认证前复查：网络已恢复在线，本次无需登录');
      return { ok: true, method: 'recheck-online', already: true };
    }

    let cred;
    try {
      cred = loadCredentials();
    } catch (e) {
      return { ok: false, error: errText(e), credential: true };
    }

    log(`检测到需要重新认证（${trigger}），开始自动认证`);
    let portal;
    try {
      portal = await resolvePortal(wlan);
      log(`认证门户可访问：${portal.baseUrl}（ac_id=${portal.acid}，IP=${portal.ip}）`);
    } catch (e) {
      return { ok: false, error: errText(e) };
    }

    let apiErr = '';
    if (PORTAL_TYPE === 'srun') {
      const ss = require('./lib/srun');
      const apiTimeout = Math.max(8000, clampSec(MON.probeTimeoutMs, 3000, 1000, 6000) + 3000);
      let apiRes = null;
      try {
        apiRes = await ss.loginSrunPortal({
          portalBaseUrl: portal.baseUrl,
          acid: portal.acid,
          loginPath: LOGIN_PATH,
          ip: portal.ip,
          username: cred.username,
          password: cred.password,
          timeoutMs: apiTimeout,
          log: (m) => log(m),
        });
      } catch (e) {
        apiErr = errText(e);
        log('门户接口认证异常：' + apiErr);
      }

      if (apiRes && apiRes.ok) {
        log(apiRes.alreadyOnline ? '接口提示当前 IP 已在线，正在确认外网...' : '接口认证成功，正在确认外网...');
        const on = await verifyOnlineAfterLogin(10000);
        if (on.state === 'online') return { ok: true, method: apiRes.alreadyOnline ? 'api-already' : 'api' };
        log('接口返回成功，但外网探测未通过：' + (on.detail || '未知原因'));
      } else if (apiRes && !apiRes.needCaptcha) {
        log(`接口认证未成功：${apiRes.message}（ecode=${apiRes.ecode}）`);
      }

      if (apiRes && apiRes.needCaptcha) {
        log('门户要求图形验证码，打开可见浏览器窗口...');
        const v = await runBrowserLogin({ visible: true, portal, cred, keepOpenOnCaptcha: true });
        if (v.status === 'success') {
          const on = await verifyOnlineAfterLogin(8000);
          if (on.state === 'online') return { ok: true, method: 'browser-captcha' };
          return { ok: false, error: '浏览器显示登录成功，但外网探测未通过' };
        }
        if (v.status === 'need_captcha') {
          return { ok: false, manual: true, error: '门户要求图形验证码，已在浏览器中填好账号密码，请手动输入验证码并登录' };
        }
        return { ok: false, error: '可见浏览器自动认证未成功：' + (v.error || '未知原因') };
      }

      if (MON.useBrowserFallback === false) {
        return { ok: false, error: apiErr || (apiRes ? `${apiRes.message}（ecode=${apiRes.ecode}）` : '接口认证失败') };
      }
    }

    // Headless browser attempt (or first attempt for portal.type == "browser").
    log('改用无窗口浏览器打开认证网页自动登录...');
    const h = await runBrowserLogin({ visible: false, portal, cred, keepOpenOnCaptcha: false });
    if (h.status === 'success') {
      const on = await verifyOnlineAfterLogin(8000);
      if (on.state === 'online') return { ok: true, method: 'browser-headless' };
      log('无窗口浏览器显示登录完成，但外网探测未通过');
    } else if (h.status === 'need_captcha') {
      log('认证网页要求图形验证码，切换到可见浏览器窗口...');
      const v = await runBrowserLogin({ visible: true, portal, cred, keepOpenOnCaptcha: true });
      if (v.status === 'success') {
        const on = await verifyOnlineAfterLogin(8000);
        if (on.state === 'online') return { ok: true, method: 'browser-captcha' };
        return { ok: false, error: '浏览器显示登录成功，但外网探测未通过' };
      }
      if (v.status === 'need_captcha') {
        return { ok: false, manual: true, error: '门户要求图形验证码，已在浏览器中填好账号密码，请手动输入验证码并登录' };
      }
      return { ok: false, error: '可见浏览器自动认证未成功：' + (v.error || '未知原因') };
    } else {
      log('无窗口浏览器自动认证未成功：' + (h.error || '未知原因'));
    }

    // Last attempt: visible browser window, also useful for manual takeover.
    log('改用可见浏览器窗口再尝试一次...');
    const v = await runBrowserLogin({ visible: true, portal, cred, keepOpenOnCaptcha: true });
    if (v.status === 'success') {
      const on = await verifyOnlineAfterLogin(8000);
      if (on.state === 'online') return { ok: true, method: 'browser-visible' };
      return { ok: false, error: '浏览器显示登录成功，但外网探测未通过' };
    }
    if (v.status === 'need_captcha') {
      return { ok: false, manual: true, error: '门户要求图形验证码，已在浏览器中填好账号密码，请手动输入验证码并登录' };
    }
    return { ok: false, error: '浏览器自动认证未成功：' + (v.error || '未知原因') };
  } finally {
    releaseRunLock();
  }
}

async function main() {
  cleanupOldBrowserProfiles();
  let res;
  try {
    res = await performAuth(TRIGGER, getWlanStatus());
  } catch (e) {
    res = { ok: false, error: errText(e) };
  }
  if (res.ok) {
    log(`自动认证成功（方式：${res.method || 'unknown'}）`);
  } else if (res.skipped) {
    log(`自动认证暂缓：${res.error || '其他认证任务正在运行'}`);
  } else if (res.manual) {
    log(`需要人工完成认证：${res.error}`);
    notify('Campus WiFi Guard：需要完成认证', `${res.error}\n\n请在已打开的浏览器窗口中完成登录；登录成功后监控会自动恢复在线状态。`);
  } else if (res.credential) {
    log(`自动认证失败：${res.error}`);
  } else {
    log(`自动认证失败：${res.error || '未知原因'}`);
    const base = String(PORTAL.baseUrl || '').replace(/\/+$/, '');
    if (base) openPortalInDefaultBrowser(base + LOGIN_PATH);
    notify('Campus WiFi Guard：自动认证未成功', `${res.error || '自动认证失败'}\n\n已打开认证页面，可手动登录；后台监控稍后会自动重试。`);
  }
  try { process.stdout.write('\nAUTH_RESULT=' + JSON.stringify(res) + '\n'); } catch {}
  process.exit(res.ok ? 0 : (res.skipped ? 4 : (res.manual ? 3 : 2)));
}

if (require.main === module) main();

module.exports = { performAuth, resolvePortal, getWlanStatus, loadCredentials, probeInternet };