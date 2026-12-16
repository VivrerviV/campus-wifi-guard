#!/usr/bin/env python3
# -*- coding: utf-8 -*-
import importlib.util
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TEMP_DATA = Path(tempfile.mkdtemp(prefix="cwg-test-"))
CONFIG = {
    "network": {"ssid": "TestCampusWiFi"},
    "probes": [
        {"name": "custom-204", "url": "http://127.0.0.1:9/p1", "expectStatus": 204, "expectEmpty": True},
        {"name": "custom-text", "url": "http://127.0.0.1:9/p2", "expectStatus": 200, "expectText": "OK"},
    ],
    "portal": {
        "type": "srun",
        "baseUrl": "http://127.0.0.1:9",
        "acId": "3",
        "loginPath": "/login",
        "pageMatchPattern": "srun_portal|password",
    },
    "monitor": {"checkIntervalSec": 10},
}
(TEMP_DATA / "config.json").write_text(json.dumps(CONFIG, ensure_ascii=False), encoding="utf-8")
os.environ["CAMPUS_WIFI_GUARD_DATA_DIR"] = str(TEMP_DATA)
os.environ["CAMPUS_WIFI_GUARD_CONFIG"] = str(TEMP_DATA / "config.json")

spec = importlib.util.spec_from_file_location("cwg_monitor_daemon", ROOT / "monitor_daemon.py")
md = importlib.util.module_from_spec(spec)
spec.loader.exec_module(md)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        phase = getattr(self.server, "phase", "online")
        if self.path == "/login":
            body = b"<!doctype html><html><body>srun_portal login form</body></html>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == "/p1":
            if phase == "online":
                self.send_response(204)
                self.end_headers()
            else:
                body = b"<!doctype html><html><body>captive portal</body></html>"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            return
        if self.path == "/p2":
            if phase == "online":
                body = b"OK"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(302)
                self.send_header("Location", "http://127.0.0.1:9/srun_portal_pc?ac_id=1")
                self.end_headers()
            return
        self.send_response(404)
        self.end_headers()


class MonitorDaemonTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), Handler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        shutil.rmtree(TEMP_DATA, ignore_errors=True)

    def test_config_loading(self):
        self.assertEqual(md.SSID, "TestCampusWiFi")
        self.assertEqual(md.PORTAL_TYPE, "srun")
        self.assertEqual(md.LOGIN_PATH, "/login")
        self.assertEqual(len(md.INTERNET_PROBES), 2)
        self.assertEqual(md.INTERNET_PROBES[1]["expectText"], "OK")

    def test_probe_classification(self):
        p204 = {"name": "x", "expectStatus": 204, "expectEmpty": True}
        ptext = {"name": "y", "expectStatus": 200, "expectText": "OK"}
        self.assertEqual(md.classify_probe_response(p204, 204, {}, b"")["state"], "online")
        self.assertEqual(md.classify_probe_response(ptext, 200, {}, b"ok\r\n")["state"], "online")
        self.assertEqual(md.classify_probe_response(ptext, 200, {}, b"<html>login</html>")["state"], "portal")
        r = md.classify_probe_response(p204, 302, {"location": "http://10.0.0.1/srun_portal_pc"}, b"")
        self.assertEqual(r["state"], "portal")
        self.assertIn("10.0.0.1", r["detail"])
        self.assertEqual(md.classify_probe_response(p204, 511, {}, b"")["state"], "portal")
        self.assertEqual(md.classify_probe_response(p204, 200, {}, b"<html>hi</html>")["state"], "portal")
        self.assertEqual(md.classify_probe_response(p204, 500, {}, b"")["state"], "error")

    def test_probe_internet_and_portal_page(self):
        base = "http://127.0.0.1:%d" % self.port
        saved_probes = md.INTERNET_PROBES
        saved_base, saved_login = md.PORTAL_BASE_URL, md.LOGIN_PATH
        try:
            md.INTERNET_PROBES = [
                {"name": "custom-204", "url": base + "/p1", "expectStatus": 204, "expectEmpty": True},
                {"name": "custom-text", "url": base + "/p2", "expectStatus": 200, "expectText": "OK"},
            ]
            md.PORTAL_BASE_URL, md.LOGIN_PATH = base, "/login"
            self.server.phase = "online"
            r = md.probe_internet(1500)
            self.assertEqual(r["state"], "online")
            self.assertEqual(r["via"], "custom-204")

            self.server.phase = "portal"
            r = md.probe_internet(1500)
            self.assertEqual(r["state"], "portal")
            portal = md.check_portal_page(1500)
            self.assertTrue(portal["reachable"])
        finally:
            md.INTERNET_PROBES = saved_probes
            md.PORTAL_BASE_URL, md.LOGIN_PATH = saved_base, saved_login

    def test_netsh_parsing(self):
        text = """系统上有 1 个接口:

    名称                   : WLAN
    描述                   : Intel Wi-Fi
    状态                   : 已连接
    SSID                   : TestCampusWiFi
    信号                   : 80%
"""
        items = md.parse_netsh_interfaces(text)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["name"], "WLAN")
        self.assertEqual(items[0]["ssid"], "TestCampusWiFi")
        self.assertTrue(md.is_connected_state(items[0]["state"]))
        ssids = md.parse_netsh_ssids("SSID 1 : A\n    BSSID 1 : aa\nSSID 2 : TestCampusWiFi\nSSID 3 : TestCampusWiFi\n")
        self.assertEqual(ssids, ["A", "TestCampusWiFi"])

    def test_backoff(self):
        self.assertEqual(md.next_backoff_sec(1, 30, 900), 30)
        self.assertEqual(md.next_backoff_sec(2, 30, 900), 60)
        self.assertEqual(md.next_backoff_sec(3, 30, 900), 120)
        self.assertEqual(md.next_backoff_sec(99, 30, 900), 900)

    def test_portal_type_none_supported(self):
        cfg = dict(CONFIG)
        cfg["portal"] = {"type": "none"}
        tmp = Path(tempfile.mkdtemp(prefix="cwg-none-"))
        try:
            cfg_file = tmp / "config.json"
            cfg_file.write_text(json.dumps(cfg), encoding="utf-8")
            old_cfg = os.environ.get("CAMPUS_WIFI_GUARD_CONFIG")
            os.environ["CAMPUS_WIFI_GUARD_CONFIG"] = str(cfg_file)
            try:
                spec2 = importlib.util.spec_from_file_location("cwg_monitor_none", ROOT / "monitor_daemon.py")
                md2 = importlib.util.module_from_spec(spec2)
                spec2.loader.exec_module(md2)
                self.assertEqual(md2.PORTAL_TYPE, "none")
            finally:
                if old_cfg is not None:
                    os.environ["CAMPUS_WIFI_GUARD_CONFIG"] = old_cfg
                else:
                    os.environ.pop("CAMPUS_WIFI_GUARD_CONFIG", None)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(MonitorDaemonTests)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    sys.exit(0 if result.wasSuccessful() else 1)