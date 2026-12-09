#!/usr/bin/env bash
set -euo pipefail

# 君越 3D 车控独立授权服务器 CentOS 一键部署 / 无感升级脚本 (端口 65535 + Ed25519 响应回执签名)
# 首次部署用法:
#   chmod +x deploy-centos.sh
#   LICENSE_PUBLIC_KEY="你的部署公钥" LICENSE_ADMIN_SECRET="你设置的管理密钥(>=12位)" ./deploy-centos.sh
# 已有环境升级用法（自动沿用 /opt/buick-license-server/.env 里的公钥与管理密钥，并自动加载 receipt-key.env）:
#   ./deploy-centos.sh

APP_DIR="/opt/buick-license-server"
DATA_DIR="${LICENSE_DATA_DIR:-/root/buick-license/序列号}"
LEGACY_DATA_DIR="/var/lib/buick-license"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 若本机已部署过，先读取旧 .env 中已有配置（外部显式传入的环境变量优先级更高）
OLD_PUB=""
OLD_ADMIN=""
OLD_RECEIPT=""
OLD_PORT=""
if [[ -f "$APP_DIR/.env" ]]; then
  OLD_PUB="$(grep -E '^LICENSE_PUBLIC_KEY=' "$APP_DIR/.env" | head -n1 | cut -d= -f2- || true)"
  OLD_ADMIN="$(grep -E '^LICENSE_ADMIN_SECRET=' "$APP_DIR/.env" | head -n1 | cut -d= -f2- || true)"
  OLD_RECEIPT="$(grep -E '^RECEIPT_PRIVATE_KEY=' "$APP_DIR/.env" | head -n1 | cut -d= -f2- || true)"
  OLD_PORT="$(grep -E '^PORT=' "$APP_DIR/.env" | head -n1 | cut -d= -f2- || true)"
fi

# 若同目录存在 receipt-key.env（随安装包上传），自动加载回执签名私钥
FILE_RECEIPT=""
if [[ -f "$SCRIPT_DIR/receipt-key.env" ]]; then
  FILE_RECEIPT="$(tr -d '\r' < "$SCRIPT_DIR/receipt-key.env" | grep -E '^RECEIPT_PRIVATE_KEY=' | head -n1 | cut -d= -f2- || true)"
fi

PORT="${PORT:-${OLD_PORT:-65535}}"
LICENSE_PUBLIC_KEY="${LICENSE_PUBLIC_KEY:-$OLD_PUB}"
LICENSE_ADMIN_SECRET="${LICENSE_ADMIN_SECRET:-$OLD_ADMIN}"
RECEIPT_PRIVATE_KEY="${RECEIPT_PRIVATE_KEY:-${FILE_RECEIPT:-$OLD_RECEIPT}}"

if [[ -z "${LICENSE_PUBLIC_KEY:-}" ]]; then
  echo "错误：请传入 LICENSE_PUBLIC_KEY（在 Windows BuickLicenseIssuer.exe 里点「复制部署公钥」获取）"
  exit 1
fi
if [[ -z "${LICENSE_ADMIN_SECRET:-}" || ${#LICENSE_ADMIN_SECRET} -lt 12 ]]; then
  echo "错误：请传入至少 12 位的 LICENSE_ADMIN_SECRET（用于远程查看与吊销序列码）"
  exit 1
fi
if [[ -z "${RECEIPT_PRIVATE_KEY:-}" ]]; then
  echo "错误：未找到 RECEIPT_PRIVATE_KEY，请确认已将 receipt-key.env 一同上传到 $SCRIPT_DIR"
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "错误：服务器未检测到 Node.js，请先安装 Node.js 18+ (推荐 Node 20)"
  exit 1
fi

echo "==> 1. 复制服务端代码到 $APP_DIR 并创建按 VIN 分目录的数据区 $DATA_DIR"
mkdir -p "$APP_DIR" "$DATA_DIR" "/root/buick-license/models"
chmod 700 "$DATA_DIR"
cp "$SCRIPT_DIR/server.js" "$SCRIPT_DIR/licenseCore.js" "$APP_DIR/"
if [[ -d "$SCRIPT_DIR/models" ]]; then
  cp -f "$SCRIPT_DIR/models/"*.glb "/root/buick-license/models/" 2>/dev/null || true
  for f in /root/buick-license/models/*.glb; do
    [[ -f "$f" ]] || continue
    if [[ ! -f "${f}.gz" || "$f" -nt "${f}.gz" ]]; then
      gzip -c -6 "$f" > "${f}.gz" || true
    fi
  done
  echo "已同步云端 3D 车型库到 /root/buick-license/models/"
fi

# 自动把旧目录 /var/lib/buick-license 里的已有记录按 VIN 分文件夹迁移到 /root/buick-license/序列号/
if [[ -d "$LEGACY_DATA_DIR" ]]; then
  "$NODE_BIN" -e '
const fs = require("fs");
const path = require("path");
const srcDir = process.argv[1];
const dstDir = process.argv[2];
const vinRe = /^[A-HJ-NPR-Z0-9]{17}$/;
let migrated = 0;
for (const f of fs.readdirSync(srcDir)) {
  if (!/^[0-9a-f]{32}\.json$/.test(f)) continue;
  const full = path.join(srcDir, f);
  try {
    const rec = JSON.parse(fs.readFileSync(full, "utf8"));
    const v = String(rec.boundVin || rec.lockedVin || "").trim().toUpperCase();
    const folder = vinRe.test(v) ? v : "未绑定VIN";
    const outSub = path.join(dstDir, folder);
    fs.mkdirSync(outSub, { recursive: true, mode: 0o700 });
    const outFile = path.join(outSub, f);
    if (!fs.existsSync(outFile)) {
      fs.copyFileSync(full, outFile);
      fs.chmodSync(outFile, 0o600);
      migrated++;
    }
  } catch {}
}
if (migrated > 0) console.log("已自动从旧目录迁移 " + migrated + " 条序列码记录到 " + dstDir);
' "$LEGACY_DATA_DIR" "$DATA_DIR"
fi

cat > "$APP_DIR/.env" <<EOF
PORT=$PORT
HOST=0.0.0.0
LICENSE_DATA_DIR=$DATA_DIR
LICENSE_PUBLIC_KEY=$LICENSE_PUBLIC_KEY
LICENSE_ADMIN_SECRET=$LICENSE_ADMIN_SECRET
RECEIPT_PRIVATE_KEY=$RECEIPT_PRIVATE_KEY
EOF
chmod 600 "$APP_DIR/.env"

echo "==> 2. 写入 systemd 守护服务 /etc/systemd/system/buick-license.service"
cat > /etc/systemd/system/buick-license.service <<EOF
[Unit]
Description=Buick 3D Control Ed25519 License Server
After=network.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
EnvironmentFile=$APP_DIR/.env
ExecStart=$NODE_BIN $APP_DIR/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable buick-license
systemctl restart buick-license

echo "==> 3. 尝试放行 CentOS firewalld 端口 $PORT/tcp"
if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then
  firewall-cmd --permanent --add-port="${PORT}/tcp" || true
  firewall-cmd --reload || true
fi

sleep 1
echo "==> 4. 健康检查（确认 ready:true 且 receiptSigned:true）："
curl -sS "http://127.0.0.1:${PORT}/api/health" && echo ""
echo ""
echo "部署/升级完成！公网验证地址：http://47.97.90.134:${PORT}/api/health"
