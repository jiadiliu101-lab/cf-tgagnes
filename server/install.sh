#!/usr/bin/env bash
# 在 agnes-relay-2gb 上安装 / 更新 TP 查询服务（tpq-query）。只新增自己的文件和服务，不碰 sniper-*、openmausbot。
#
# 1) 下载并解压（ubuntu 用户执行；密钥只在命令里读取，不显示）：
#    curl -fsS -H "x-tpq-key: $(sudo cat /etc/sniper/agproxy.secret)" https://cf-tgagnes.jiadiliu101.workers.dev/tpq/bundle | base64 -d > /tmp/tpq.tgz && sudo mkdir -p /opt/tpq-query && sudo tar xzf /tmp/tpq.tgz -C /opt/tpq-query && sudo bash /opt/tpq-query/server/install.sh
# 2) 第一次需要设置看板备注密钥（交互输入，不回显）：
#    sudo bash /opt/tpq-query/server/install.sh set-notes-token
# 3) 自检：sudo bash /opt/tpq-query/server/install.sh check
# 卸载：sudo bash /opt/tpq-query/server/install.sh uninstall
set -euo pipefail
APP=/opt/tpq-query
UNIT=/etc/systemd/system/tpq-query.service
DROPIN_DIR=/etc/systemd/system/tpq-query.service.d
HOST=18-140-17-186.sslip.io
PORT=8790

if [ "$(id -u)" != 0 ]; then echo "请用 sudo 运行"; exit 1; fi

check() {
  echo "== 服务状态"; systemctl is-active tpq-query || true
  echo "== 健康检查"; curl -s --max-time 5 --resolve "$HOST:$PORT:127.0.0.1" "https://$HOST:$PORT/tpq/health" || echo "（不通）"; echo
  echo "== 试查一个地址（主人模式）"
  local t0; t0=$(date +%s%3N)
  curl -s --max-time 60 --resolve "$HOST:$PORT:127.0.0.1" -H "content-type: application/json" \
    -H "x-tpq-key: $(cat /etc/sniper/agproxy.secret)" \
    -d '{"mode":"owner","addr":"0x67da98ba1cf366375a2613a656c89c6d466fc1d9"}' \
    "https://$HOST:$PORT/tpq/query" | head -c 400; echo
  echo "用时 $(( $(date +%s%3N) - t0 )) ms"
  echo "== 内存"; systemctl show tpq-query -p MemoryCurrent -p MemoryMax
  echo "== 最近日志"; journalctl -u tpq-query -n 8 --no-pager || true
}

case "${1:-install}" in
  set-notes-token)
    mkdir -p /etc/tpq
    read -rsp "请粘贴看板备注密钥（不会显示），然后回车：" T; echo
    [ -n "$T" ] || { echo "没有输入，未保存"; exit 1; }
    umask 077; printf %s "$T" > /etc/tpq/notes_token; unset T
    chmod 600 /etc/tpq/notes_token
    echo "已保存到 /etc/tpq/notes_token"
    if systemctl is-active --quiet tpq-query; then systemctl restart tpq-query; echo "已重启 tpq-query"; fi
    ;;
  install)
    node --version >/dev/null
    for f in /etc/sniper/agproxy.secret /etc/sniper/dash-tls/fullchain.pem /etc/sniper/dash-tls/key.pem; do
      [ -s "$f" ] || { echo "缺少 $f，停止"; exit 1; }
    done
    chown -R root:root "$APP"; chmod -R go-w "$APP"
    install -m 644 "$APP/server/tpq-query.service" "$UNIT"
    mkdir -p "$DROPIN_DIR"
    cat > "$DROPIN_DIR/10-creds.conf" <<EOF
[Service]
LoadCredential=tpq_key:/etc/sniper/agproxy.secret
LoadCredential=notes_token:/etc/tpq/notes_token
LoadCredential=tls_cert:/etc/sniper/dash-tls/fullchain.pem
LoadCredential=tls_key:/etc/sniper/dash-tls/key.pem
EOF
    systemctl daemon-reload
    if [ ! -s /etc/tpq/notes_token ]; then
      echo "已安装，但还没设置看板备注密钥。请运行：sudo bash $APP/server/install.sh set-notes-token  然后再运行：sudo bash $APP/server/install.sh start"
      exit 0
    fi
    systemctl enable tpq-query >/dev/null 2>&1
    systemctl restart tpq-query
    sleep 2
    check
    ;;
  start)
    systemctl enable tpq-query >/dev/null 2>&1
    systemctl restart tpq-query; sleep 2; check ;;
  check) check ;;
  uninstall)
    systemctl disable --now tpq-query 2>/dev/null || true
    rm -rf "$DROPIN_DIR" "$UNIT"; systemctl daemon-reload
    echo "已停止并移除服务（/opt/tpq-query 和 /etc/tpq 保留，可手动删除）" ;;
  *) echo "用法：install | set-notes-token | start | check | uninstall"; exit 1 ;;
esac
