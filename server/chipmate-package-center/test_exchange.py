"""通过真实原登录服务和 HTTP 接口验证文字交流闭环。"""

import concurrent.futures
import hashlib
import http.client
import importlib
import json
import os
import pathlib
import secrets
import tempfile
import threading
import unittest
import urllib.parse
import uuid


# 所有认证数据都临时生成，仅供隔离验收；不读取线上认证配置。
os.environ.update({
    "KILO_AUTH_USER": "验收管理员",
    "KILO_AUTH_PASSWORD": "pbkdf2_sha256$1000$" + "占位",
    "KILO_VIEWER_USER": "验收下载用户",
    "KILO_VIEWER_PASSWORD": "验收占位",
    "KILO_SESSION_SECRET": secrets.token_urlsafe(32),
})
exchange = importlib.import_module("exchange")
base = exchange.base
PASSWORD = "仅供隔离验收的临时密码"
salt = secrets.token_bytes(16)
encoded = "pbkdf2_sha256$1000$" + base.encode(salt) + "$" + base.encode(
    hashlib.pbkdf2_hmac("sha256", PASSWORD.encode(), salt, 1000)
)
base.ACCOUNTS[base.ADMIN_USER]["password"] = encoded
base.ACCOUNTS[base.VIEWER_USER]["password"] = encoded
base.RESERVE = 0
base.LOG.disabled = True


class ExchangeTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="chipmate-exchange-")
        self.addCleanup(self.directory.cleanup)
        self.root = pathlib.Path(self.directory.name)
        base.ROOT = self.root
        base.WWW = pathlib.Path(os.environ.get("KILO_PACKAGE_BASE_WWW", exchange.source.parent))
        self.path = self.root / "text-exchange.sqlite3"
        self.server = exchange.Server(("127.0.0.1", 0), exchange.Store(self.path))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop)
        self.host = "127.0.0.1:" + str(self.server.server_port)
        self.cookie, self.csrf = self.login(base.ADMIN_USER)

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def request(self, method, path, data=None, cookie=None, proof=None, origin=True, raw=None):
        headers = {"Host": self.host, "X-Forwarded-Proto": "https"}
        if cookie:
            headers["Cookie"] = cookie
        if proof:
            headers["X-CSRF-Token"] = proof
        if origin:
            headers["Origin"] = "https://" + self.host
        body = raw
        if data is not None:
            body = json.dumps(data, ensure_ascii=True).encode()
            headers["Content-Type"] = "application/json"
        if method == "POST" and path == "/login":
            body = urllib.parse.urlencode({"username": raw, "password": PASSWORD}).encode()
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=15)
        try:
            connection.request(method, path, body=body, headers=headers)
            response = connection.getresponse()
            content = response.read()
            return response.status, dict(response.getheaders()), content
        finally:
            connection.close()

    def login(self, user):
        status, headers, _ = self.request("POST", "/login", raw=user)
        self.assertEqual(status, 303)
        cookie = headers["Set-Cookie"].split(";", 1)[0]
        status, _, body = self.request("GET", "/api/session", cookie=cookie)
        self.assertEqual(status, 200)
        return cookie, json.loads(body)["csrf"]

    def post(self, text, request=None, cookie=None, proof=None):
        return self.request(
            "POST", "/exchange/api/messages",
            {"text": text, "request_id": request or str(uuid.uuid4())},
            cookie or self.cookie, proof or self.csrf,
        )

    def test_page_and_original_consumers(self):
        for path, needle in (("/", "文字交流"), ("/exchange/", "提交文字")):
            status, headers, body = self.request("GET", path, cookie=self.cookie)
            self.assertEqual(status, 200)
            self.assertIn(needle, body.decode())
            self.assertIn("nonce-", headers["Content-Security-Policy"])
            self.assertNotIn("__NONCE__", body.decode())
            self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(self.request("GET", "/health")[0], 200)

    def test_no_anonymous_read_or_write(self):
        self.assertEqual(self.request("GET", "/exchange/")[0], 303)
        for method, path in (("GET", "/exchange/api/messages"), ("GET", "/exchange/api/latest.txt"), ("POST", "/exchange/api/messages")):
            self.assertEqual(self.request(method, path, data={})[0], 401)

    def test_origin_and_csrf_are_required(self):
        data = {"text": "不得写入", "request_id": str(uuid.uuid4())}
        self.assertEqual(self.request("POST", "/exchange/api/messages", data, self.cookie)[0], 403)
        self.assertEqual(self.request("POST", "/exchange/api/messages", data, self.cookie, self.csrf, origin=False)[0], 403)
        self.assertEqual(self.request("POST", "/exchange/api/messages", data, self.cookie, "invalid")[0], 403)
        self.assertEqual(self.server.store.list(10)["messages"], [])

    def test_unicode_and_exact_plaintext(self):
        samples = ["中文数据交流", "首行\n\n第二行\t缩进\r\n末行  ", "表情 🧪🙂 与繁體", '<script>window.不应执行 = true</script> & "引号"', " " + "最大边界" * 1000 + " ", "甲" * 5333 + "a"]
        for sample in samples:
            status, _, body = self.post(sample)
            self.assertEqual(status, 201)
            record = json.loads(body)["message"]
            self.assertEqual(record["text"], sample)
            self.assertEqual(record["author"], base.ADMIN_USER)
            status, headers, body = self.request("GET", f'/exchange/api/messages/{record["id"]}.txt', cookie=self.cookie)
            self.assertEqual(status, 200)
            self.assertEqual(headers["Content-Type"], "text/plain; charset=utf-8")
            self.assertEqual(body.decode(), sample)
        self.assertEqual(self.request("GET", "/exchange/api/latest.txt", cookie=self.cookie)[2].decode(), samples[-1])

    def test_retries_and_concurrent_submissions(self):
        request = str(uuid.uuid4())
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as executor:
            results = list(executor.map(lambda _: self.post("重复提交只保存一次", request), range(16)))
        self.assertEqual(sum(result[0] == 201 for result in results), 1)
        self.assertEqual(sum(result[0] == 200 for result in results), 15)
        self.assertEqual(len(self.server.store.list(100)["messages"]), 1)
        self.assertEqual(self.post("不同文字", request)[0], 409)
        self.assertEqual(self.server.store.list(10)["messages"][0]["text"], "重复提交只保存一次")

    def test_viewer_can_exchange_without_package_management(self):
        cookie, proof = self.login(base.VIEWER_USER)
        self.assertEqual(self.post("下载用户也能交流", cookie=cookie, proof=proof)[0], 201)
        for path in ("/api/upload", "/api/delete"):
            self.assertEqual(self.request("POST", path, {}, cookie, proof)[0], 403)
        status, _, body = self.request("GET", "/exchange/api/messages", cookie=self.cookie)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["messages"][0]["author"], base.VIEWER_USER)

    def test_validation_and_empty_database(self):
        self.assertEqual(self.request("GET", "/exchange/api/latest.txt", cookie=self.cookie)[0], 404)
        for value in ("", " \n\t", None, 123, "甲" * 5334, "a" * 16001, "\ud800"):
            self.assertEqual(self.post(value)[0], 400)
        for data in ([], None, {"text": "文字"}, {"text": "文字", "request_id": "不是编号"}):
            self.assertEqual(self.request("POST", "/exchange/api/messages", data, self.cookie, self.csrf)[0], 400)
        for query in ("limit=0", "limit=101", "after=-1", "after=9999999999999999999", "before=1&after=0", "limit=2&limit=3", "未知=1"):
            self.assertEqual(self.request("GET", "/exchange/api/messages?" + urllib.parse.quote(query, safe="=&"), cookie=self.cookie)[0], 400)

    def test_incremental_pagination_has_no_gaps(self):
        for index in range(7):
            self.assertEqual(self.post(f"记录{index}")[0], 201)
        cursor, collected = 0, []
        while True:
            status, _, body = self.request("GET", f"/exchange/api/messages?after={cursor}&limit=2", cookie=self.cookie)
            self.assertEqual(status, 200)
            data = json.loads(body)
            collected.extend(item["text"] for item in data["messages"])
            cursor = data["messages"][-1]["id"]
            if not data["has_more"]:
                break
        self.assertEqual(collected, [f"记录{index}" for index in range(7)])
        status, _, body = self.request("GET", "/exchange/api/messages?before=5&limit=2", cookie=self.cookie)
        self.assertEqual([item["id"] for item in json.loads(body)["messages"]], [4, 3])

    def test_persistence_and_head(self):
        self.assertEqual(self.post("刷新与重启后仍可读取")[0], 201)
        self.stop()
        self.server = exchange.Server(("127.0.0.1", 0), exchange.Store(self.path))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.host = "127.0.0.1:" + str(self.server.server_port)
        self.assertEqual(self.request("GET", "/exchange/api/latest.txt", cookie=self.cookie)[2].decode(), "刷新与重启后仍可读取")
        for path in ("/exchange/", "/exchange/api/messages", "/exchange/api/latest.txt"):
            status, headers, body = self.request("HEAD", path, cookie=self.cookie)
            self.assertEqual(status, 200)
            self.assertGreater(int(headers["Content-Length"]), 0)
            self.assertEqual(body, b"")
        with self.server.store.connect() as connection:
            self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")


if __name__ == "__main__":
    unittest.main()
