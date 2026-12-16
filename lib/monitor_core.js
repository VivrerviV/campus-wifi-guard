'use strict';
/*
 * Pure helper functions shared by the Node.js auth worker and tests.
 * No network or filesystem I/O happens in this module.
 */

const DEFAULT_PROBES = [
  {
    name: 'miui-204',
    url: 'http://connect.rom.miui.com/generate_204',
    expectStatus: 204,
    expectEmpty: true,
  },
  {
    name: 'msft-connecttest',
    url: 'http://www.msftconnecttest.com/connecttest.txt',
    expectStatus: 200,
    expectText: 'Microsoft Connect Test',
  },
];

function normalizeProbes(input) {
  const list = Array.isArray(input) && input.length ? input : DEFAULT_PROBES;
  const out = [];
  for (const raw of list) {
    if (!raw || !raw.url) continue;
    const def = {
      name: String(raw.name || `probe-${out.length + 1}`),
      url: String(raw.url),
      expectStatus: Number.isFinite(Number(raw.expectStatus)) ? Number(raw.expectStatus) : 204,
    };
    if (raw.expectEmpty !== undefined) def.expectEmpty = !!raw.expectEmpty;
    if (raw.expectText !== undefined && raw.expectText !== null && String(raw.expectText) !== '') {
      def.expectText = String(raw.expectText);
    }
    if (!def.expectText && def.expectEmpty === undefined) def.expectEmpty = true;
    out.push(def);
  }
  return out.length ? out : DEFAULT_PROBES.map((p) => ({ ...p }));
}

function summarizeLocation(location) {
  const raw = String(location || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    return (u.host + u.pathname).slice(0, 100);
  } catch {
    return raw.slice(0, 100);
  }
}

/**
 * Classify one HTTP probe result.
 * Returns state: 'online' | 'portal' | 'error'.
 */
function classifyProbeResponse(probeDef, statusCode, headers, body) {
  const probe = typeof probeDef === 'string' ? { name: probeDef } : (probeDef || {});
  const status = Number(statusCode) || 0;
  const h = headers || {};
  const location = h.location || h.Location || '';
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body || '');
  const trimmed = text.trim();
  const expectStatus = Number.isFinite(Number(probe.expectStatus)) ? Number(probe.expectStatus) : 204;
  const expectText = probe.expectText !== undefined && probe.expectText !== null ? String(probe.expectText) : '';
  const expectEmpty = probe.expectEmpty === undefined ? !expectText : !!probe.expectEmpty;

  // Only an exact expected response counts as online. This prevents a captive
  // portal that answers every request with HTTP 200 from looking healthy.
  if (status === expectStatus) {
    if (expectText && trimmed.toLowerCase() === expectText.trim().toLowerCase()) {
      return { state: 'online', via: probe.name || 'probe' };
    }
    if (!expectText && expectEmpty && trimmed.length === 0) {
      return { state: 'online', via: probe.name || 'probe' };
    }
    if (!expectText && !expectEmpty) {
      return { state: 'online', via: probe.name || 'probe' };
    }
  }

  if (status >= 300 && status < 400) {
    const loc = summarizeLocation(location);
    return { state: 'portal', detail: `HTTP ${status}${loc ? '，跳转到 ' + loc : ''}`, location: String(location || '') };
  }
  if (status === 511) {
    return { state: 'portal', detail: 'HTTP 511（需要门户认证）' };
  }
  if (status >= 200 && status < 300) {
    const looksHtml = /<html|<!doctype|<script|<meta/i.test(trimmed);
    return {
      state: 'portal',
      detail: `HTTP ${status} 返回了非预期${looksHtml ? '网页' : '内容'}（可能被认证门户拦截）`,
    };
  }
  if ((status === 401 || status === 403 || status === 407 || status === 404) &&
      /<html|srun|portal|认证|登录|captive/i.test(trimmed)) {
    return { state: 'portal', detail: `HTTP ${status} 返回了认证页面` };
  }
  return { state: 'error', detail: status ? `HTTP ${status}` : '无 HTTP 响应' };
}

/** Probe results: online if any probe is online; else portal if any portal; else offline. */
function combineProbeResults(results) {
  const list = Array.isArray(results) ? results : [];
  const online = list.find((r) => r && r.state === 'online');
  if (online) return { state: 'online', via: online.via, results: list };
  const portal = list.find((r) => r && r.state === 'portal');
  if (portal) {
    return {
      state: 'portal',
      detail: portal.detail || '检测到认证门户',
      location: portal.location || '',
      results: list,
    };
  }
  const detail = list.map((r) => `${r.name || '探测'}: ${r.detail || r.error || '失败'}`).join('；') || '探测失败';
  return { state: 'offline', detail, results: list };
}

function isConnectedState(state) {
  const s = String(state || '').trim().toLowerCase();
  return s === 'connected' || s === '已连接' || s === '已連接';
}

/** Parse `netsh wlan show interfaces` output (English and Chinese Windows). */
function parseNetshInterfaces(text) {
  const list = [];
  let cur = {};
  const push = () => {
    if (cur.name || cur.state || cur.description || cur.ssid) list.push(cur);
    cur = {};
  };
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) { push(); continue; }
    const m = line.match(/^\s*([^:：]+?)\s*[:：]\s*(.*)$/);
    if (!m) continue;
    const key = m[1].trim().toLowerCase();
    const val = m[2].trim();
    if (key === 'name' || key === '名称') cur.name = val;
    else if (key === 'description' || key === '描述') cur.description = val;
    else if (key === 'state' || key === '状态') cur.state = val;
    else if (key === 'ssid') cur.ssid = val;
    else if (key === 'signal' || key === '信号') cur.signal = val;
    else if (key === 'profile' || key === '配置文件') cur.profile = val;
  }
  push();
  return list.filter((i) => i && (i.name || i.state));
}

/** Parse SSID names from `netsh wlan show networks mode=bssid`. */
function parseNetshSsids(text) {
  const ssids = [];
  const seen = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*SSID\s+\d+\s*[:：]\s*(.*?)\s*$/i);
    if (m && m[1] && !seen.has(m[1])) {
      seen.add(m[1]);
      ssids.push(m[1]);
    }
  }
  return ssids;
}

/** Delay in seconds after the given failed attempt: base * 2^(attempt-1), capped at max. */
function nextBackoffSec(attempt, baseSec, maxSec) {
  const a = Math.max(1, Number(attempt) || 1);
  const base = Math.max(1, Number(baseSec) || 30);
  const max = Math.max(base, Number(maxSec) || 900);
  return Math.min(max, base * (2 ** Math.min(20, a - 1)));
}

module.exports = {
  DEFAULT_PROBES,
  normalizeProbes,
  summarizeLocation,
  classifyProbeResponse,
  combineProbeResults,
  isConnectedState,
  parseNetshInterfaces,
  parseNetshSsids,
  nextBackoffSec,
};