'use strict';
/*
 * End-to-end test of auth_worker.js against a local fake Srun portal and probe.
 * Requires Windows PowerShell DPAPI to create the temporary credentials.dat.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

if (process.platform !== 'win32') {
  console.log('auth_worker integration test skipped (Windows DPAPI required).');
  process.exit(0);
}

const ROOT = path.resolve(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwg-auth-'));
let authenticated = false;
let loginRequests = 0;

function writeConfig(base) {
  const cfg = {
    network: { ssid: 'TestCampusWiFi' },
    probes: [{ name: 'local-probe', url: `${base}/probe`, expectStatus: 204, expectEmpty: true }],
    portal: {
      type: 'srun',
      baseUrl: base,
      acId: '1',
      loginPath: '/srun_portal_pc?ac_id=1&theme=pro',
      pageMatchPattern: 'srun_portal_pc|CONFIG',
      browser: { selectors: {}, successUrlPattern: 'srun_portal_success' },
    },
    monitor: {
      probeTimeoutMs: 1500,
      useBrowserFallback: false,
      showNotifications: false,
      openPortalOnFailure: false,
    },
  };
  fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');
}

function writeCredentials() {
  const credPath = path.join(tmpDir, 'credentials.dat');
  const ps = "Add-Type -AssemblyName System.Security; " +
    "$json = '{\"username\":\"testuser\",\"password\":\"testpass\"}'; " +
    "$bytes = [Text.Encoding]::UTF8.GetBytes($json); " +
    "$p = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); " +
    "[IO.File]::WriteAllBytes($env:TEST_CRED_PATH, $p)";
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    env: { ...process.env, TEST_CRED_PATH: credPath },
    encoding: 'utf8',
    windowsHide: true,
  });
  if (r.status !== 0 || !fs.existsSync(credPath)) {
    throw new Error('failed to create test credentials.dat: ' + (r.stderr || r.stdout || r.error));
  }
}

async function main() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const cb = u.searchParams.get('callback') || 'cb';
    if (u.pathname === '/probe') {
      if (authenticated) {
        res.writeHead(204);
        res.end();
      } else {
        res.writeHead(302, { Location: '/srun_portal_pc?ac_id=1&theme=pro' });
        res.end();
      }
      return;
    }
    if (u.pathname === '/srun_portal_pc') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><script>var CONFIG={acid: 1, ip: "10.0.0.2"}; // srun_portal_pc</script></html>');
      return;
    }
    if (u.pathname === '/v2/srun_portal_captcha_image_info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"code":0,"data":"0"}');
      return;
    }
    if (u.pathname === '/cgi-bin/get_challenge') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(`${cb}({"challenge":"test-token","client_ip":"10.0.0.2"})`);
      return;
    }
    if (u.pathname === '/cgi-bin/srun_portal') {
      loginRequests++;
      assert.strictEqual(u.searchParams.get('action'), 'login');
      assert.strictEqual(u.searchParams.get('username'), 'testuser');
      authenticated = true;
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(`${cb}({"ecode":0,"error":"ok","suc_msg":"login_ok"})`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    writeConfig(base);
    writeCredentials();
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'auth_worker.js'), '--no-popup'], {
        cwd: ROOT,
        env: {
          ...process.env,
          CAMPUS_WIFI_GUARD_DATA_DIR: tmpDir,
          CAMPUS_WIFI_GUARD_CONFIG: path.join(tmpDir, 'config.json'),
        },
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, 30000);
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ status: code, stdout, stderr: timedOut ? `${stderr}\n[test timeout]` : stderr });
      });
    });
    const out = `${r.stdout || ''}\n${r.stderr || ''}`;
    assert.strictEqual(r.status, 0, `auth_worker exit=${r.status}\n${out}`);
    const line = out.split(/\r?\n/).reverse().find((l) => l.startsWith('AUTH_RESULT='));
    assert.ok(line, `missing AUTH_RESULT line\n${out}`);
    const result = JSON.parse(line.slice('AUTH_RESULT='.length));
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.method, 'api');
    assert.strictEqual(loginRequests, 1);
    assert.ok(out.includes('自动认证成功'));
    assert.ok(!out.includes('testpass'), 'password must never be logged');
    console.log('auth_worker integration: local fake portal -> detection -> Srun API login -> online (OK)');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error('auth_worker integration failed:', e && e.stack ? e.stack : e);
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  process.exit(1);
});