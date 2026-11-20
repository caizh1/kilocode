#!/usr/bin/env python3
"""复用包发布中心原登录服务，提供持久化的文字交流口。"""

import contextlib
import datetime
import importlib.util
import json
import os
import pathlib
import re
import shutil
import sqlite3
import urllib.parse
import uuid


source = pathlib.Path(os.environ.get("KILO_PACKAGE_BASE_APP", pathlib.Path(__file__).with_name("app.py")))
spec = importlib.util.spec_from_file_location("package_center_base", source)
if spec is None or spec.loader is None:
    raise RuntimeError("无法加载现有包发布中心服务")
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)

MAXIMUM = 16000
PREFIX = "/exchange/api/"


class Store:
    def __init__(self, path):
        self.path = pathlib.Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        descriptor = os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600)
        os.close(descriptor)
        with self.connect() as connection:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("""
                CREATE TABLE IF NOT EXISTS messages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    author TEXT NOT NULL,
                    text TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    request_id TEXT NOT NULL,
                    UNIQUE(author, request_id)
                )
            """)

    @contextlib.contextmanager
    def connect(self):
        connection = sqlite3.connect(self.path, timeout=10)
        connection.row_factory = sqlite3.Row
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    @staticmethod
    def record(row):
        return {key: row[key] for key in ("id", "author", "text", "created_at")}

    def create(self, author, text, request):
        stamp = datetime.datetime.now(datetime.timezone.utc).isoformat()
        with self.connect() as connection:
            cursor = connection.execute(
                "INSERT INTO messages(author, text, created_at, request_id) VALUES (?, ?, ?, ?) "
                "ON CONFLICT(author, request_id) DO NOTHING",
                (author, text, stamp, request),
            )
            row = connection.execute(
                "SELECT * FROM messages WHERE author = ? AND request_id = ?", (author, request)
            ).fetchone()
            if row["text"] != text:
                raise ValueError("同一提交编号已用于不同文字，请重新提交")
            return self.record(row), cursor.rowcount == 1

    def list(self, limit, before=None, after=None):
        condition, arguments, order = "", [], "DESC"
        if before is not None:
            condition, arguments = "WHERE id < ?", [before]
        if after is not None:
            condition, arguments, order = "WHERE id > ?", [after], "ASC"
        with self.connect() as connection:
            rows = connection.execute(
                f"SELECT * FROM messages {condition} ORDER BY id {order} LIMIT ?",
                [*arguments, limit + 1],
            ).fetchall()
        return {"messages": [self.record(row) for row in rows[:limit]], "has_more": len(rows) > limit}

    def get(self, number=None):
        with self.connect() as connection:
            row = connection.execute(
                "SELECT * FROM messages ORDER BY id DESC LIMIT 1" if number is None
                else "SELECT * FROM messages WHERE id = ?",
                () if number is None else (number,),
            ).fetchone()
        return self.record(row) if row else None


def number(value, maximum=9223372036854775807):
    if not re.fullmatch(r"[0-9]{1,19}", value) or int(value) > maximum:
        raise ValueError("分页编号或数量无效")
    return int(value)


class Handler(base.Handler):
    def send_html(self, code, name, error=""):
        # 首页只增加入口，保留原始模板和其他应用已有入口。
        if name != "index.html":
            return super().send_html(code, name, error)
        original = base.WWW / name
        body = original.read_text(encoding="utf-8")
        marker = '<div class="actions">'
        link = '<a class="pill" href="/exchange/">文字交流</a>'
        if 'href="/exchange/"' not in body and marker in body:
            body = body.replace(marker, marker + "\n          " + link, 1)
        self.page(body, code)

    def page(self, body, code=200):
        nonce = base.secrets.token_urlsafe(18)
        data = body.replace("__NONCE__", nonce).encode("utf-8")
        self.send_response(code)
        self.common("text/html; charset=utf-8", len(data))
        self.send_header(
            "Content-Security-Policy",
            "default-src 'none'; "
            f"script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; "
            "img-src 'self' data:; connect-src 'self'; form-action 'self'; "
            "base-uri 'none'; frame-ancestors 'none'",
        )
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def send_json(self, code, data):
        if self.command != "HEAD":
            return super().send_json(code, data)
        self.send_response(code)
        self.common("application/json; charset=utf-8", len(json.dumps(data, ensure_ascii=False).encode("utf-8")))
        self.end_headers()

    def do_HEAD(self):
        path = urllib.parse.urlsplit(self.path).path
        if path in ("/exchange", "/exchange/") or path.startswith(PREFIX):
            self.do_GET()
            return
        super().do_HEAD()

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        page = url.path in ("/exchange", "/exchange/")
        if not page and not url.path.startswith(PREFIX):
            return super().do_GET()
        if not self.require(api=not page):
            return
        try:
            if page:
                if url.path == "/exchange":
                    self.redirect("/exchange/")
                    return
                self.page((pathlib.Path(__file__).with_name("exchange.html")).read_text(encoding="utf-8"))
                return
            if url.path == PREFIX + "messages":
                query = urllib.parse.parse_qs(url.query, keep_blank_values=True)
                if any(key not in ("before", "after", "limit") or len(values) != 1 for key, values in query.items()):
                    raise ValueError("分页参数无效")
                if "before" in query and "after" in query:
                    raise ValueError("不能同时指定前向和后向分页")
                limit = number(query.get("limit", ["30"])[0], 100)
                if limit == 0:
                    raise ValueError("每页数量必须大于零")
                before = number(query["before"][0]) if "before" in query else None
                after = number(query["after"][0]) if "after" in query else None
                self.send_json(200, self.server.store.list(limit, before, after))
                return
            match = re.fullmatch(re.escape(PREFIX) + r"messages/([0-9]+)\.txt", url.path)
            if url.path == PREFIX + "latest.txt" or match:
                record = self.server.store.get(number(match[1]) if match else None)
                if record is None:
                    self.send_json(404, {"错误": "暂无对应文字"})
                    return
                data = record["text"].encode("utf-8")
                self.send_response(200)
                self.common("text/plain; charset=utf-8", len(data))
                self.send_header("X-Exchange-Id", str(record["id"]))
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)
                return
            self.send_json(404, {"错误": "交流接口不存在"})
        except (ValueError, UnicodeError) as error:
            self.send_json(400, {"错误": str(error)})
        except (sqlite3.Error, OSError):
            base.LOG.exception("读取文字记录失败")
            self.send_json(503, {"错误": "暂时无法读取文字，请稍后刷新"})

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        if not path.startswith(PREFIX):
            return super().do_POST()
        token = self.require(api=True)
        if not token:
            return
        if not self.verify(token):
            self.send_json(403, {"错误": "请求验证失败，请刷新页面后重试"})
            return
        if path != PREFIX + "messages":
            self.send_json(404, {"错误": "交流接口不存在"})
            return
        try:
            if self.headers.get_content_type() != "application/json":
                raise ValueError("请使用 JSON 提交文字")
            data = self.read_json(maximum=60 * 1024)
            if not isinstance(data, dict):
                raise ValueError("请求内容必须是 JSON 对象")
            text, request = data.get("text"), data.get("request_id")
            if not isinstance(text, str) or not text.strip():
                raise ValueError("请输入非空文字")
            if len(text.encode("utf-8")) > MAXIMUM:
                raise ValueError(f"每条文字最多 {MAXIMUM:,} 个 UTF-8 字节")
            if not isinstance(request, str) or str(uuid.UUID(request)) != request:
                raise ValueError("提交编号必须是规范的 UUID")
            if shutil.disk_usage(base.ROOT).free < base.RESERVE:
                self.send_json(503, {"错误": "服务器可用空间不足，文字尚未保存"})
                return
            record, created = self.server.store.create(self.identity()[1]["user"], text, request)
            self.send_json(201 if created else 200, {"message": record, "created": created})
        except (ValueError, UnicodeError) as error:
            self.send_json(409 if str(error).startswith("同一提交编号") else 400, {"错误": str(error)})
        except (sqlite3.Error, OSError):
            base.LOG.exception("保存文字记录失败")
            self.send_json(503, {"错误": "暂时无法保存，原文已保留在输入框，可再次提交"})


class Server(base.Server):
    def __init__(self, address, store):
        self.store = store
        super().__init__(address, Handler)


if __name__ == "__main__":
    store = Store(base.ROOT / "text-exchange.sqlite3")
    base.LOG.info("包发布中心文字交流口启动 host=%s port=%d", base.HOST, base.PORT)
    Server((base.HOST, base.PORT), store).serve_forever()
