#!/usr/bin/env bash
set -euo pipefail

source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
target=/usr/local/lib/kilo-package
dropin=/etc/systemd/system/kilo-package.service.d
expected=14c1c6dd86a34166efb02f51c8d9be94e91ee0b4c8cb5bb96bdade47a35df008

[[ $(id -u) == 0 ]] || { echo '请使用管理员权限部署。'; exit 1; }
[[ -f "$target/app.py" ]] || { echo '未找到原发布中心服务。'; exit 1; }
actual=$(sha256sum "$target/app.py" | cut -d ' ' -f 1)
[[ "$actual" == "$expected" ]] || { echo '原服务源码已变化，需要先重新审查兼容性。'; exit 1; }
entry=$(systemctl show kilo-package -p ExecStart --value)
[[ "$entry" == *"$target/app.py"* || "$entry" == *"$target/exchange.py"* ]] || { echo '服务入口与已审查的部署不一致。'; exit 1; }
[[ -f "$source_dir/exchange.html" && -f "$source_dir/exchange.py" ]] || { echo '部署文件不完整。'; exit 1; }
python3 - "$source_dir/exchange.py" <<'PY'
import ast
import pathlib
import sys
ast.parse(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
print("服务源码语法检查通过。")
PY

backup="$target/backups/text-exchange-$(date -u +%Y%m%dT%H%M%SZ)-$$"
install -d -m 0700 "$backup"
install -d -m 0755 "$dropin"
for name in exchange.py exchange.html; do
  [[ ! -f "$target/$name" ]] || cp -p "$target/$name" "$backup/$name"
done
[[ ! -f "$dropin/exchange.conf" ]] || cp -p "$dropin/exchange.conf" "$backup/exchange.conf"

rollback() {
  echo '部署未通过，正在恢复原服务入口。'
  for name in exchange.py exchange.html; do
    if [[ -f "$backup/$name" ]]; then cp -p "$backup/$name" "$target/$name"; fi
  done
  if [[ -f "$backup/exchange.conf" ]]; then
    cp -p "$backup/exchange.conf" "$dropin/exchange.conf"
  else
    rm -f "$dropin/exchange.conf"
  fi
  systemctl daemon-reload
  systemctl restart kilo-package
}
trap rollback ERR

for name in exchange.py exchange.html; do
  install -m 0644 "$source_dir/$name" "$target/$name.new"
  mv -f "$target/$name.new" "$target/$name"
done
cat > "$dropin/exchange.conf.new" <<'CONF'
[Service]
ExecStart=
ExecStart=/usr/bin/python3 /usr/local/lib/kilo-package/exchange.py
CONF
chmod 0644 "$dropin/exchange.conf.new"
mv -f "$dropin/exchange.conf.new" "$dropin/exchange.conf"
systemctl daemon-reload
systemctl restart kilo-package
# 等待服务完成启动，不重试失败部署或重新执行写入。
for attempt in {1..20}; do
  if curl -fsS --max-time 2 http://127.0.0.1:8766/health >/dev/null 2>/dev/null; then break; fi
  sleep 0.2
done
systemctl is-active --quiet kilo-package
curl -fsS --max-time 3 http://127.0.0.1:8766/health >/dev/null
status=$(curl -sS --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:8766/exchange/api/messages)
[[ "$status" == 401 ]]
trap - ERR
echo "文字交流口已部署，未登录访问已确认被拒绝。回退备份：$backup"
