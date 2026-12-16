'use strict';
/*
 * Opens the captive portal in an isolated Chromium (Edge/Chrome) profile and
 * signs in through the Chrome DevTools Protocol (CDP). It never reads or
 * changes the user's normal browser profile or saved passwords.
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DEFAULT_SELECTORS = {
  username: '#username',
  password: '#password',
  submit: '#login-account',
  captcha: '#captcha',
  captchaPanel: '.panel-captcha',
};
const DEFAULT_SUCCESS_PATTERN = 'srun_portal_success';

function normalizeSelectors(input) {
  const merged = { ...DEFAULT_SELECTORS, ...(input || {}) };
  const out = {};
  for (const [k, v] of Object.entries(merged)) out[k] = String(v || '');
  return out;
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect(timeoutMs = 8000) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接浏览器调试接口超时')), timeoutMs);
      let ws;
      try { ws = new WebSocket(this.wsUrl); } catch (e) { clearTimeout(timer); reject(e); return; }
      this.ws = ws;
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('无法连接浏览器调试接口')); });
      ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(String(ev.data)); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result || {});
        }
      });
      ws.addEventListener('close', () => {
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('浏览器调试连接已关闭'));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, timeoutMs = 12000) {
    if (!this.ws || this.ws.readyState !== 1) return Promise.reject(new Error('浏览器调试连接未就绪'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`浏览器调试命令超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, timeoutMs = 8000) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, timeoutMs);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description || d.text || '页面脚本执行失败');
    }
    return r.result ? r.result.value : undefined;
  }

  close() {
    try { if (this.ws) this.ws.close(); } catch {}
  }
}

function resolveBrowserPath(configured) {
  const candidates = [
    configured,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : '',
  ].filter(Boolean);
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}
// Backwards-compatible alias.
const resolveEdgePath = resolveBrowserPath;

function isProcessAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function closeBrowserSession({ pid, port, browserWsPath, pageClient }) {
  try { if (pageClient) pageClient.close(); } catch {}
  if (port && browserWsPath) {
    try {
      const b = new CDPClient(`ws://127.0.0.1:${port}${browserWsPath}`);
      await b.connect(3000);
      try { await b.send('Browser.close', {}, 3000); } catch {}
      b.close();
    } catch {}
  }
  for (let i = 0; i < 12 && isProcessAlive(pid); i++) await sleep(200);
  if (isProcessAlive(pid)) {
    try {
      spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    } catch {}
  }
}

function pageStateScript(selectors, successPattern) {
  return `(() => {
    const sel = ${JSON.stringify(selectors)};
    const successPattern = ${JSON.stringify(successPattern)};
    const vis = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length));
    const q = (s) => (s ? document.querySelector(s) : null);
    const u = q(sel.username);
    const p = q(sel.password);
    const btn = q(sel.submit);
    const capInput = q(sel.captcha);
    const capPanel = q(sel.captchaPanel);
    const txt = (document.body && document.body.innerText ? document.body.innerText : '').replace(/\\s+/g, ' ');
    let successUrl = false;
    try { successUrl = new RegExp(successPattern, 'i').test(location.href); } catch {}
    return {
      url: location.href,
      title: document.title,
      ready: document.readyState,
      loginVisible: vis(u) && vis(p),
      buttonVisible: vis(btn),
      captchaVisible: !!(vis(capInput) && (!capPanel || vis(capPanel))),
      successUrl,
      bodySnippet: txt.slice(0, 240)
    };
  })()`;
}

async function loginViaBrowser(opts) {
  const {
    browserPath: configuredBrowserPath,
    edgePath: legacyEdgePath,
    profileDir,
    portalLoginUrl,
    portalBaseUrl,
    username,
    password,
    selectors: rawSelectors,
    successUrlPattern: rawSuccessPattern,
    headless = false,
    keepBrowserOpen = false,
    keepOpenOnCaptcha = true,
    totalTimeoutMs = 45000,
    isOnline = async () => false,
    log = () => {},
  } = opts;

  const selectors = normalizeSelectors(rawSelectors);
  const successPattern = String(rawSuccessPattern || DEFAULT_SUCCESS_PATTERN);
  try { new RegExp(successPattern, 'i'); } catch {
    return { status: 'failed', error: 'successUrlPattern 不是有效的正则表达式' };
  }

  const browserPath = resolveBrowserPath(configuredBrowserPath || legacyEdgePath);
  if (!browserPath) return { status: 'failed', error: '找不到 Microsoft Edge 或 Google Chrome 可执行文件' };

  try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(profileDir, { recursive: true });

  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-features=msEdgeFirstRunExperience,msEdgeWelcomePage,msEdgeOnRamp',
    '--window-size=1080,800',
    '--new-window',
    portalLoginUrl,
  ];
  if (headless) args.unshift('--headless=new', '--disable-gpu');

  let child;
  try {
    child = spawn(browserPath, args, { stdio: 'ignore', detached: true, windowsHide: false });
    child.unref();
  } catch (e) {
    return { status: 'failed', error: `启动浏览器失败：${e.message}` };
  }
  const pid = child.pid;
  const session = { pid, port: null, browserWsPath: null, pageClient: null, keepOpen: false };
  const cleanup = async () => {
    await closeBrowserSession(session);
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(profileDir, { recursive: true, force: true }); break; } catch { await sleep(300); }
    }
  };

  try {
    const portFile = path.join(profileDir, 'DevToolsActivePort');
    const deadline = Date.now() + Math.min(totalTimeoutMs, 25000);
    while (!fs.existsSync(portFile) && Date.now() < deadline) await sleep(200);
    if (!fs.existsSync(portFile)) throw new Error('浏览器启动后未开放调试接口');
    const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
    const port = parseInt(lines[0], 10);
    const browserWsPath = lines[1] || '';
    if (!port) throw new Error('浏览器调试端口无效');
    session.port = port;
    session.browserWsPath = browserWsPath;

    let target = null;
    const targetDeadline = Date.now() + 15000;
    while (Date.now() < targetDeadline) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
        const pages = (list || []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        target = pages.find((t) => (t.url || '').startsWith(portalBaseUrl)) || pages[0] || null;
        if (target) break;
      } catch {}
      await sleep(250);
    }
    if (!target) throw new Error('未找到浏览器页面');

    const page = new CDPClient(target.webSocketDebuggerUrl);
    await page.connect(8000);
    session.pageClient = page;
    await page.send('Page.enable').catch(() => {});
    await page.send('Runtime.enable').catch(() => {});

    let navigatedAt = 0;
    if (!(target.url || '').startsWith(portalBaseUrl)) {
      await page.send('Page.navigate', { url: portalLoginUrl }).catch(() => {});
      navigatedAt = Date.now();
    }
    if (!navigatedAt && !target.url) navigatedAt = Date.now();

    const started = Date.now();
    let state = null;
    let loginFormSeenAt = 0;
    while (Date.now() - started < totalTimeoutMs) {
      try {
        state = await page.evaluate(pageStateScript(selectors, successPattern));
      } catch { state = null; }
      if (state) {
        if (state.successUrl) {
          log('门户页面已跳转到认证成功页');
          if (!keepBrowserOpen) await cleanup(); else session.keepOpen = true;
          return { status: 'success', alreadyOnline: true };
        }
        if (state.loginVisible && state.buttonVisible) { loginFormSeenAt = Date.now(); break; }
        if (Date.now() - started > 6000 && await isOnline().catch(() => false)) {
          log('打开门户时网络已经在线');
          if (!keepBrowserOpen) await cleanup(); else session.keepOpen = true;
          return { status: 'success', alreadyOnline: true };
        }
      }
      await sleep(400);
    }
    if (!state || !loginFormSeenAt) throw new Error('等待门户登录表单超时');

    const fillScope = `(() => {
      const sel = ${JSON.stringify(selectors)};
      const vis = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length));
      const q = (s) => (s ? document.querySelector(s) : null);
      const setVal = (el, val) => {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        desc.set.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const u = q(sel.username);
      const p = q(sel.password);
      const btn = q(sel.submit);
      if (!u || !p) return { ok: false, reason: 'missing inputs' };
      setVal(u, ${JSON.stringify(username)});
      setVal(p, ${JSON.stringify(password)});
      if (!btn) return { ok: false, reason: 'missing button' };
      return { ok: true };
    })()`;
    const fillResult = await page.evaluate(fillScope);
    if (!fillResult || !fillResult.ok) throw new Error('无法填写门户登录表单');

    await sleep(250);
    state = await page.evaluate(pageStateScript(selectors, successPattern)).catch(() => state);
    if (state && state.captchaVisible) {
      log('门户要求图形验证码，等待人工输入');
      if (keepOpenOnCaptcha) session.keepOpen = true; else await cleanup();
      return { status: 'need_captcha' };
    }

    await page.evaluate(`(() => {
      const sel = ${JSON.stringify(selectors)};
      const btn = sel.submit ? document.querySelector(sel.submit) : null;
      if (btn) btn.click();
      return true;
    })()`);
    log('已在门户页面点击登录，等待认证结果...');

    const afterClick = Date.now();
    const waitMs = 28000;
    let lastOnlineCheck = 0;
    while (Date.now() - afterClick < waitMs) {
      await sleep(600);
      try {
        state = await page.evaluate(pageStateScript(selectors, successPattern));
      } catch { state = null; }
      if (state) {
        if (state.successUrl) {
          log('门户页面已跳转到认证成功页');
          if (!keepBrowserOpen) await cleanup(); else session.keepOpen = true;
          return { status: 'success' };
        }
        if (state.captchaVisible) {
          log('门户要求图形验证码，等待人工输入');
          if (keepOpenOnCaptcha) session.keepOpen = true; else await cleanup();
          return { status: 'need_captcha' };
        }
      }
      if (Date.now() - lastOnlineCheck > 3000) {
        lastOnlineCheck = Date.now();
        if (await isOnline().catch(() => false)) {
          log('网络连通性检测通过，门户登录成功');
          if (!keepBrowserOpen) await cleanup(); else session.keepOpen = true;
          return { status: 'success' };
        }
      }
    }

    const snippet = state ? state.bodySnippet : '';
    if (!keepBrowserOpen) await cleanup();
    else session.keepOpen = true;
    return { status: 'failed', error: `等待门户登录结果超时${snippet ? '（页面：' + snippet.slice(0, 80) + '）' : ''}` };
  } catch (e) {
    if (!session.keepOpen) await cleanup();
    return { status: 'failed', error: e.message || String(e) };
  }
}

module.exports = {
  DEFAULT_SELECTORS,
  DEFAULT_SUCCESS_PATTERN,
  normalizeSelectors,
  resolveBrowserPath,
  resolveEdgePath,
  closeBrowserSession,
  loginViaBrowser,
};