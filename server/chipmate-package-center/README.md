# 包发布中心文字交流口

为现有 Python 包发布中心增加登录后可用的文字页面，复用原服务的账号、会话、CSRF 校验和安全响应头。不启动 Bug 修复任务，不调用模型。

## 使用范围与验收

- 用户：已有包发布中心账号的内部用户。管理员和下载账号均可交流文字，包管理权限保持原样。
- 人工基线：原来需要另找聊天工具或创建、传输、定位文本文件，再人工复制给读取方。
- 输入：非空 UTF-8 纯文字，每条不超过 16,000 字节；支持中文、多行、代码和表情，按原文保存。
- 完成条件：从真实页面提交，正式接口读回相同文字，刷新和重启后仍存在；未登录读写被拒绝，同一次提交只入库一次。
- 质量门槛：固定样本原文回读一致率 100%，鉴权和防跨站写入反例全部被拒绝，并验证并发、分页和断线后的重复提交。
- 人工节省比例需要实际使用基线和样本才能量化；本次不把固定回归测试等同于已达到减少人工 80%。

## 页面与接口

- 页面：`/exchange/`，可提交、查看历史、复制文字、手动刷新，并在页面可见时每 10 秒读取新记录。
- `GET /exchange/api/messages`：最近记录，默认 30 条、最多 100 条，按编号倒序。
- `GET /exchange/api/messages?before=编号&limit=数量`：读取更早的记录。
- `GET /exchange/api/messages?after=编号&limit=数量`：从该编号之后增量读取，按编号升序；初次完整读取使用 `after=0`。
- 列表返回 `messages`、`has_more`；每条包含 `id`、`author`、`text`、`created_at`。
- `GET /exchange/api/latest.txt`：最新一条的原文；尚无记录时返回 404。
- `GET /exchange/api/messages/编号.txt`：读取指定记录的原文。
- `POST /exchange/api/messages`：JSON 对象包含 `text` 和客户端生成的 UUID `request_id`；首次返回 201，重复提交相同内容返回 200，不同内容复用编号返回 409。
- 所有接口要求原有登录会话；写入还要求同源 `Origin` 和从 `/api/session` 获得的 `X-CSRF-Token`。请求体不得超过 60 KiB，作者由服务端登录身份决定。

所有登录用户共享记录，请勿填写密码、密钥或其他不适合共享的内容。文字只按纯文本显示，不解释 HTML，也不提供删除或编辑功能。

接口置于 `/exchange/` 下，避开现有其他应用的根路径 `/api/` 反向代理规则。SQLite 数据保存在现有可写目录的 `text-exchange.sqlite3`，备份运行中的数据库应使用 SQLite backup API，不能逐个复制 WAL 文件。

## 验证与部署

依赖 Python 3.9 及以上和现有发布中心源码，不增加第三方依赖。先指定原服务源码运行真实 HTTP 集成测试：

```bash
cd server/chipmate-package-center
KILO_PACKAGE_BASE_APP=/Users/archer/.local/share/kilo-package-deploy/app.py python3 -B -m unittest -v
```

`exchange.py` 默认加载同目录现有的 `app.py`，使用原服务的环境和端口。部署时由 `deploy.sh` 核对当前入口、备份已有扩展和覆盖配置、安装新增文件及 systemd 覆盖配置，再重启原服务；不读取认证配置，不修改 Nginx 或其他应用。首页入口只在响应时添加，原始首页文件保持原样。

```bash
sudo bash deploy.sh
```

首次部署的回退只需删除本功能的 `/etc/systemd/system/kilo-package.service.d/exchange.conf`，执行 `systemctl daemon-reload`、`systemctl restart kilo-package`。再次部署时可从脚本输出的备份路径恢复旧扩展和配置。数据库保留，回退不删除文字。
