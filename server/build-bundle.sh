#!/usr/bin/env bash
# 把查询服务器需要的文件打成 tar.gz → base64，写进 src/tpq-bundle.js，随 Worker 一起部署，
# 服务器用 GET /tpq/bundle（带 x-tpq-key）下载。部署前运行；仓库里只提交空占位。
set -euo pipefail
cd "$(dirname "$0")/.."
FILES="package.json server/tpq-server.mjs server/tpq-query.service server/install.sh src/tpquery.js src/csrelay.js src/tpq-remote.js src/tpq-period.js src/ai-qa.js src/bot-settings.js src/kb-default.js"
tar czf - --owner=0 --group=0 --mtime='2026-01-01' $FILES > /tmp/tpq-bundle.tgz
echo "tpq bundle sha256: $(sha256sum /tmp/tpq-bundle.tgz | cut -d' ' -f1)  size: $(stat -c %s /tmp/tpq-bundle.tgz)"
printf '// 部署时由 server/build-bundle.sh 生成，勿手改。\nexport default "%s";\n' "$(base64 -w0 /tmp/tpq-bundle.tgz)" > src/tpq-bundle.js
