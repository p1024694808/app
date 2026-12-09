#!/usr/bin/env bash
set -euo pipefail

# 君越 3D 车控独立授权服务器 CentOS 一键部署脚本 (端口 65535)
# 用法:
#   chmod +x deploy-centos.sh
#   LICENSE_PUBLIC_KEY="你的部署公钥" LICENSE_ADMIN_SECRET="你设置的管理密钥(>=12位)" ./deploy-centos.sh

APP_DIR="/opt/buick-license-server"
DATA_DIR="/var/lib/buick-license"
PORT="${PORT:-65535}"

if [[ -z "${LICENSE_PUBLIC_KEY:-}" ]]; then
  echo "错误：请传入 LICENSE_PUBLIC_KEY（在 Windows Buick授权工具.exe 里点「复制部署公钥」获取）"
  exit 1
fi
if [[ -z "${LICENSE_ADMIN_SECRET:-}" || ${#LICENSE_ADMIN_SECRET} -lt 12 ]]; then
  echo "错误：请传入至少 12 位的 LICENSE_ADMIN_SECRET（用于远程查看与吊销序列码）"
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "错误：服务器未检测到 Node.js，请先安装 Node.js 18+ (推荐 Node 20)"
  exit 1
fi

echo "==> 1. 复制服务端代码到 $APP_DIR 并创建持久化数据目录 $DATA_DIR"
mkdir -p "$APP_DIR" "$DATA_DIR"
chmod 700 "$DATA_DIR"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cp "$SCRIPT_DIR/server.js" "$SCRIPT_DIR/licenseCore.js" "$APP_DIR/"

cat > "$APP_DIR/.env" <<EOF
PORT=$PORT
HOST=0.0.0.0
LICENSE_DATA_DIR=$DATA_DIR
LICENSE_PUBLIC_KEY=$LICENSE_PUBLIC_KEY
LICENSE_ADMIN_SECRET=$LICENSE_ADMIN_SECRET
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
echo "==> 4. 健康检查："
curl -sS "http://127.0.0.1:${PORT}/api/health" && echo ""
echo ""
echo "部署完成！请确认阿里云安全组已放行入方向 TCP ${PORT} 端口。"
echo "公网验证地址：http://47.97.90.134:${PORT}/api/health"
