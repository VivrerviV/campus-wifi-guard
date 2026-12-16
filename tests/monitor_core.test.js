'use strict';
const assert = require('assert');
const core = require('../lib/monitor_core');
const browser = require('../lib/browser');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ok ${passed} - ${name}`);
}

const miui = { name: 'miui-204', expectStatus: 204, expectEmpty: true };
const msft = { name: 'msft', expectStatus: 200, expectText: 'Microsoft Connect Test' };

test('204 空响应判定为在线', () => {
  assert.deepStrictEqual(core.classifyProbeResponse(miui, 204, {}, Buffer.alloc(0)).state, 'online');
});

test('预期文本匹配才判定为在线', () => {
  const ok = core.classifyProbeResponse(msft, 200, {}, Buffer.from('Microsoft Connect Test\r\n'));
  assert.strictEqual(ok.state, 'online');
  const bad = core.classifyProbeResponse(msft, 200, {}, Buffer.from('<html>login</html>'));
  assert.strictEqual(bad.state, 'portal');
});

test('3xx 跳转识别为门户并提取 location', () => {
  const r = core.classifyProbeResponse(miui, 302, { location: 'http://10.0.0.1/srun_portal_pc?ac_id=1' }, Buffer.alloc(0));
  assert.strictEqual(r.state, 'portal');
  assert.ok(r.detail.includes('10.0.0.1'));
  assert.strictEqual(r.location, 'http://10.0.0.1/srun_portal_pc?ac_id=1');
});

test('HTTP 200 网页 / 511 / 401 网页识别为门户', () => {
  assert.strictEqual(core.classifyProbeResponse(miui, 200, {}, Buffer.from('<!doctype html><html></html>')).state, 'portal');
  assert.strictEqual(core.classifyProbeResponse(miui, 511, {}, Buffer.alloc(0)).state, 'portal');
  assert.strictEqual(core.classifyProbeResponse(miui, 401, {}, Buffer.from('<html>请登录 captive portal</html>')).state, 'portal');
});

test('其他状态识别为 error', () => {
  assert.strictEqual(core.classifyProbeResponse(miui, 500, {}, Buffer.alloc(0)).state, 'error');
  assert.strictEqual(core.classifyProbeResponse(miui, 0, {}, Buffer.alloc(0)).state, 'error');
});

test('自定义 probe 配置生效', () => {
  const custom = { name: 'custom', expectStatus: 200, expectText: 'OK' };
  assert.strictEqual(core.classifyProbeResponse(custom, 200, {}, Buffer.from('ok')).state, 'online');
  assert.strictEqual(core.classifyProbeResponse(custom, 200, {}, Buffer.from('OK')).via, 'custom');
});

test('汇总：任一在线即在线，否则有门户即门户', () => {
  const online = core.combineProbeResults([
    { name: 'a', state: 'error', detail: 'timeout' },
    { name: 'b', state: 'online', via: 'b' },
  ]);
  assert.strictEqual(online.state, 'online');
  assert.strictEqual(online.via, 'b');
  const portal = core.combineProbeResults([
    { name: 'a', state: 'error', detail: 'timeout' },
    { name: 'b', state: 'portal', detail: 'HTTP 302', location: 'http://x' },
  ]);
  assert.strictEqual(portal.state, 'portal');
  assert.strictEqual(portal.location, 'http://x');
  const offline = core.combineProbeResults([{ name: 'a', state: 'error', detail: 'timeout' }]);
  assert.strictEqual(offline.state, 'offline');
});

test('normalizeProbes 填充默认值和过滤无效项', () => {
  const list = core.normalizeProbes([{ url: 'http://example.test/204' }, { name: 'bad' }]);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].name, 'probe-1');
  assert.strictEqual(list[0].expectStatus, 204);
  assert.strictEqual(list[0].expectEmpty, true);
});

test('解析中英文 netsh 接口输出', () => {
  const en = `There is 1 interface on the system:\n\n    Name                   : WLAN\n    State                  : connected\n    SSID                   : TestWiFi\n    Signal                 : 80%\n`;
  const zh = `系统上有 1 个接口:\n\n    名称                   : WLAN\n    状态                   : 已连接\n    SSID                   : TestWiFi\n    信号                   : 80%\n`;
  for (const text of [en, zh]) {
    const list = core.parseNetshInterfaces(text);
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].name, 'WLAN');
    assert.strictEqual(list[0].ssid, 'TestWiFi');
    assert.strictEqual(core.isConnectedState(list[0].state), true);
  }
});

test('解析可见 SSID 列表并去重', () => {
  const text = 'SSID 1 : Guest\n    BSSID 1 : aa\nSSID 2 : TestWiFi\nSSID 3 : TestWiFi\nSSID 4 : Other\n';
  assert.deepStrictEqual(core.parseNetshSsids(text), ['Guest', 'TestWiFi', 'Other']);
});

test('退避按 30,60,120... 增长并封顶', () => {
  assert.strictEqual(core.nextBackoffSec(1, 30, 900), 30);
  assert.strictEqual(core.nextBackoffSec(2, 30, 900), 60);
  assert.strictEqual(core.nextBackoffSec(3, 30, 900), 120);
  assert.strictEqual(core.nextBackoffSec(10, 30, 900), 900);
});

test('浏览器选择器可配置并与默认值合并', () => {
  const sel = browser.normalizeSelectors({ username: '#user', password: '#pass' });
  assert.strictEqual(sel.username, '#user');
  assert.strictEqual(sel.password, '#pass');
  assert.strictEqual(sel.submit, '#login-account');
});

console.log(`\nmonitor_core: ${passed} tests passed.`);