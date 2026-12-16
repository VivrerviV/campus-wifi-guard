'use strict';
const assert = require('assert');
const http = require('http');
const srun = require('../lib/srun');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ok ${passed} - ${name}`);
}

test('基础哈希与深澜编码可重复', () => {
  assert.strictEqual(srun.md5Hex('password'), '5f4dcc3b5aa765d61d8327deb882cf99');
  assert.strictEqual(srun.sha1Hex('abc'), 'a9993e364706816aba3e25717850c26c9cd0d89d');
  assert.strictEqual(srun.hmacMd5Hex('key', 'The quick brown fox jumps over the lazy dog'), '80070713463e7749b90c2dc24911e275');
  const info = srun.encodeInfo({ username: 'u', password: 'p', ip: '10.0.0.2', acid: '1', enc_ver: 'srun_bx1' }, 'token');
  assert.ok(info.startsWith('{SRBX1}'));
  assert.strictEqual(info, srun.encodeInfo({ username: 'u', password: 'p', ip: '10.0.0.2', acid: '1', enc_ver: 'srun_bx1' }, 'token'));
});

test('解析 JSONP 风格返回', () => {
  assert.deepStrictEqual(srun.parseJsonLoose('jQuery123_456({"ecode":0,"error":"ok"})'), { ecode: 0, error: 'ok' });
  assert.deepStrictEqual(srun.parseJsonLoose('{"a":1}'), { a: 1 });
});

async function integration() {
  let mode = 'ok';
  let lastQuery = null;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/v2/srun_portal_captcha_image_info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"code":0,"data":"0"}');
      return;
    }
    if (u.pathname === '/cgi-bin/get_challenge') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(`${u.searchParams.get('callback')}({"challenge":"test-token","client_ip":"10.0.0.2"})`);
      return;
    }
    if (u.pathname === '/cgi-bin/srun_portal') {
      lastQuery = u.searchParams;
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      if (mode === 'already') {
        res.end(`${u.searchParams.get('callback')}({"ecode":0,"error":"ok","suc_msg":"ip_already_online_error"})`);
      } else {
        res.end(`${u.searchParams.get('callback')}({"ecode":0,"error":"ok","suc_msg":"login_ok"})`);
      }
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const ok = await srun.loginSrunPortal({
      portalBaseUrl: base,
      acid: '7',
      loginPath: '/srun_portal_pc?ac_id=7&theme=pro',
      ip: '10.0.0.2',
      username: 'tester',
      password: 'secret',
    });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.alreadyOnline, false);
    assert.strictEqual(lastQuery.get('action'), 'login');
    assert.strictEqual(lastQuery.get('username'), 'tester');
    assert.strictEqual(lastQuery.get('ac_id'), '7');
    assert.ok(lastQuery.get('info').startsWith('{SRBX1}'));
    assert.strictEqual(lastQuery.get('chksum').length, 40);

    mode = 'already';
    const again = await srun.loginSrunPortal({
      portalBaseUrl: base,
      acid: '7',
      loginPath: '/srun_portal_pc?ac_id=7&theme=pro',
      ip: '10.0.0.2',
      username: 'tester',
      password: 'secret',
    });
    assert.strictEqual(again.ok, true);
    assert.strictEqual(again.alreadyOnline, true);
    passed++;
    console.log(`  ok ${passed} - 本地模拟 Srun 门户接口登录`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

integration().then(() => {
  console.log(`\nsrun: ${passed} tests passed.`);
}).catch((e) => {
  console.error('srun test failed:', e && e.stack ? e.stack : e);
  process.exit(1);
});