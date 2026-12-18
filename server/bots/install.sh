#!/usr/bin/env bash
# 一次性安装 tp-bots（部署入口 + 运行环境）。只新增自己的文件和服务，不碰 tpq-query、sniper-*、openmausbot。
# 用法（在 bootstrap 包解压目录里）：sudo bash install.sh <部署公钥>
# 装完后：机器人代码、密钥、切换都由 GitHub 工作流签名推送，不需要再登录服务器。
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "请用 sudo 运行"; exit 1; }
HERE="$(cd "$(dirname "$0")" && pwd)"
BASE=/opt/tp-bots
NODE_MIN=22.19.0
NODE_MAJOR=22

KEY="${1:-}"
# 公钥用 a–p 十六个字母表示（避免日志打码），这里换回十六进制
HEX=$(printf %s "$KEY" | tr 'abcdefghijklmnop' '0123456789abcdef')
[[ "$HEX" =~ ^[0-9a-f]{64}$ ]] || { echo "部署公钥格式不对"; exit 1; }
[ "$(uname -m)" = x86_64 ] || { echo "只支持 x86_64"; exit 1; }
for f in /etc/sniper/agproxy.secret /etc/sniper/dash-tls/fullchain.pem /etc/sniper/dash-tls/key.pem; do
  [ -s "$f" ] || { echo "缺少 $f，停止"; exit 1; }
done

echo "== 1/5 Node.js"
ver_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; }
SYS_NODE=$(node -v 2>/dev/null | tr -d v || true)
if [ -n "$SYS_NODE" ] && ver_ge "$SYS_NODE" "$NODE_MIN" && command -v npm >/dev/null; then
  echo "用系统 Node $SYS_NODE"
elif [ -x $BASE/node/bin/node ] && ver_ge "$($BASE/node/bin/node -v | tr -d v)" "$NODE_MIN"; then
  echo "用已装的 $($BASE/node/bin/node -v)"
else
  echo "系统 Node（${SYS_NODE:-无}）太旧，装一份独立的 Node $NODE_MAJOR 到 $BASE/node（不影响系统里的）"
  T=$(mktemp -d)
  curl -fsSL "https://nodejs.org/dist/latest-v${NODE_MAJOR}.x/SHASUMS256.txt" -o "$T/SUMS"
  F=$(grep -oE "node-v[0-9.]+-linux-x64\.tar\.xz" "$T/SUMS" | head -1)
  curl -fsSL "https://nodejs.org/dist/latest-v${NODE_MAJOR}.x/$F" -o "$T/$F"
  (cd "$T" && grep " $F\$" SUMS | sha256sum -c -)
  mkdir -p $BASE/node && tar xJf "$T/$F" -C $BASE/node --strip-components=1
  rm -rf "$T"
fi
export PATH=$BASE/node/bin:$PATH
node -v

echo "== 2/5 用户和目录"
id tpbots >/dev/null 2>&1 || useradd --system --home-dir /var/lib/tp-bots --shell /usr/sbin/nologin tpbots
mkdir -p $BASE/releases $BASE/deps $BASE/agent /etc/tp-bots /var/lib/tp-bots
chown tpbots:tpbots /var/lib/tp-bots && chmod 700 /var/lib/tp-bots
chown root:tpbots /etc/tp-bots && chmod 750 /etc/tp-bots
[ -f /etc/tp-bots/secrets.json ] || { echo '{}' > /etc/tp-bots/secrets.json; }
chown root:tpbots /etc/tp-bots/secrets.json && chmod 640 /etc/tp-bots/secrets.json
[ -f /var/lib/tp-bots/state.json ] || { echo '{"active":{}}' > /var/lib/tp-bots/state.json; chown tpbots:tpbots /var/lib/tp-bots/state.json; chmod 600 /var/lib/tp-bots/state.json; }
printf %s "$HEX" > /etc/tp-bots/deploy.pub && chmod 644 /etc/tp-bots/deploy.pub

echo "== 3/5 运行库（miniflare，Cloudflare 官方的 Worker 运行时）"
cp "$HERE/package.json" $BASE/deps/package.json
(cd $BASE/deps && npm install --omit=dev --no-audit --no-fund --loglevel=error)

echo "== 4/5 服务"
install -m 644 "$HERE/agent.mjs" $BASE/agent/agent.mjs
install -m 644 "$HERE/tp-bots.service" /etc/systemd/system/tp-bots.service
install -m 644 "$HERE/tp-bots-agent.service" /etc/systemd/system/tp-bots-agent.service
systemctl daemon-reload
systemctl enable tp-bots tp-bots-agent >/dev/null 2>&1
systemctl restart tp-bots-agent
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then ufw allow 8791/tcp >/dev/null && echo "本机防火墙已放行 8791"; fi

echo "== 5/5 自检"
sleep 2
systemctl is-active tp-bots-agent
curl -s --max-time 5 --resolve 18-140-17-186.sslip.io:8791:127.0.0.1 https://18-140-17-186.sslip.io:8791/health || echo "（部署入口暂时不通）"
echo
echo "装好了。机器人现在都还没有接管，Cloudflare 上的照常运行；下一步由 GitHub 推送代码和切换。"
