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
SERVER_SOURCES=(server.js licenseCore.js onstarRecovery.js licenseClaim.js leaderboard.js)
CLAIM_ASSETS=(claim-web/index.html claim-web/app.js claim-web/style.css)

# Upgrade a running installation without replacing its environment, systemd unit or firewall rules.
if [[ "${1:-}" == '--upgrade-existing' ]]; then
  if [[ "$EUID" != 0 || ! -f "$APP_DIR/.env" || ! -f "$APP_DIR/server.js" || ! -f "$APP_DIR/licenseCore.js" ]] ||
     ! systemctl is-active --quiet buick-license; then
    echo "错误：需要 root 权限，以及正在运行的 /opt/buick-license-server 现有服务。" >&2
    exit 1
  fi

  NODE_BIN="$(command -v node)"
  for source in "${SERVER_SOURCES[@]}"; do
    "$NODE_BIN" --check "$SCRIPT_DIR/$source"
  done
  PORT="$(sed -n 's/^PORT=//p' "$APP_DIR/.env" | head -n1)"
  PORT="${PORT:-65535}"
  if [[ ! "$PORT" =~ ^[0-9]{1,5}$ ]] || (( 10#$PORT < 1 || 10#$PORT > 65535 )); then
    echo "错误：现有服务的 PORT 配置无效。" >&2
    exit 1
  fi

  RECOVERY_KEY="$(sed -n 's/^ONSTAR_RECOVERY_KEY=//p' "$APP_DIR/.env" | head -n1)"
  if [[ -z "$RECOVERY_KEY" ]]; then
    RECOVERY_KEY="$("$NODE_BIN" -p 'require("node:crypto").randomBytes(32).toString("base64")')"
  fi
  if [[ ! "$RECOVERY_KEY" =~ ^[A-Za-z0-9+/]{43}=$ ]]; then
    echo "错误：现有 ONSTAR_RECOVERY_KEY 无效，已停止升级。" >&2
    exit 1
  fi

  umask 077
  BACKUP_DIR="$(mktemp -d /root/buick-license-backup.XXXXXX)"
  for source in .env "${SERVER_SOURCES[@]}" "${CLAIM_ASSETS[@]}"; do
    if [[ -f "$APP_DIR/$source" ]]; then
      (cd "$APP_DIR" && cp -a --parents "$source" "$BACKUP_DIR/")
    fi
  done
  echo "旧版备份：$BACKUP_DIR"

  UPGRADE_DIR="$(mktemp -d "$APP_DIR/.upgrade.XXXXXX")"
  trap 'rm -f -- "$UPGRADE_DIR/.env" "${SERVER_SOURCES[@]/#/$UPGRADE_DIR/}"; rmdir -- "$UPGRADE_DIR"' EXIT
  sed '/^ONSTAR_RECOVERY_KEY=/d' "$BACKUP_DIR/.env" > "$UPGRADE_DIR/.env"
  printf '\nONSTAR_RECOVERY_KEY=%s\n' "$RECOVERY_KEY" >> "$UPGRADE_DIR/.env"
  for source in "${SERVER_SOURCES[@]}"; do
    install -m 644 "$SCRIPT_DIR/$source" "$UPGRADE_DIR/$source"
  done

  assets_installed=true
  for source in "${CLAIM_ASSETS[@]}"; do
    if ! install -Dm 644 "$SCRIPT_DIR/$source" "$APP_DIR/$source"; then assets_installed=false; break; fi
  done
  if "$assets_installed" && mv -f "$UPGRADE_DIR/.env" "${SERVER_SOURCES[@]/#/$UPGRADE_DIR/}" "$APP_DIR/" &&
     systemctl restart buick-license; then
    BASE="http://127.0.0.1:$PORT"
    for _ in {1..15}; do
      if health="$(curl --fail --silent --max-time 2 "$BASE/api/health")" &&
         "$NODE_BIN" -e 'try {const v=JSON.parse(process.argv[1]); process.exit(v.ok && v.ready && v.receiptSigned ? 0 : 1)} catch {process.exit(1)}' "$health" &&
         probe="$(curl --silent --max-time 2 -H 'X-Forwarded-Proto: https' -H 'Content-Type: application/json' -d '{}' "$BASE/api/onstar/recovery/recover")" &&
         "$NODE_BIN" -e 'try {process.exit(JSON.parse(process.argv[1]).code === "RECOVERY_INVALID_BINDING" ? 0 : 1)} catch {process.exit(1)}' "$probe" &&
         curl --fail --silent --max-time 2 --output /dev/null "$BASE/claim"; then
        echo '升级完成，授权服务和安吉星恢复接口均已通过本机检查。'
        exit 0
      fi
      sleep 1
    done
  fi

  echo '升级检查失败，正在恢复旧版服务。' >&2
  journalctl -u buick-license -n 25 --no-pager >&2 || true
  for source in .env "${SERVER_SOURCES[@]}" "${CLAIM_ASSETS[@]}"; do
    if [[ -f "$BACKUP_DIR/$source" ]]; then
      cp -a "$BACKUP_DIR/$source" "$APP_DIR/$source"
    else
      rm -f -- "$APP_DIR/$source"
    fi
  done
  systemctl restart buick-license
  exit 1
fi

# 若本机已部署过，先读取旧 .env 中已有配置（外部显式传入的环境变量优先级更高）
OLD_PUB=""
OLD_ADMIN=""
OLD_RECEIPT=""
OLD_PORT=""
OLD_MODEL_DOWNLOAD_AUTH_REQUIRED=""
if [[ -f "$APP_DIR/.env" ]]; then
  OLD_PUB="$(grep -E '^LICENSE_PUBLIC_KEY=' "$APP_DIR/.env" | head -n1 | cut -d= -f2- || true)"
  OLD_ADMIN="$(grep -E '^LICENSE_ADMIN_SECRET=' "$APP_DIR/.env" | head -n1 | cut -d= -f2- || true)"
  OLD_RECEIPT="$(grep -E '^RECEIPT_PRIVATE_KEY=' "$APP_DIR/.env" | head -n1 | cut -d= -f2- || true)"
  OLD_PORT="$(grep -E '^PORT=' "$APP_DIR/.env" | head -n1 | cut -d= -f2- || true)"
  OLD_MODEL_DOWNLOAD_AUTH_REQUIRED="$(grep -E '^MODEL_DOWNLOAD_AUTH_REQUIRED=' "$APP_DIR/.env" | head -n1 | cut -d= -f2- || true)"
fi

# 若同目录存在 receipt-key.env（随安装包上传），自动加载回执签名私钥
FILE_RECEIPT=""
if [[ -f "$SCRIPT_DIR/receipt-key.env" ]]; then
  FILE_RECEIPT="$(tr -d '\r' < "$SCRIPT_DIR/receipt-key.env" | grep -E '^RECEIPT_PRIVATE_KEY=' | head -n1 | cut -d= -f2- || true)"
fi

PORT="${PORT:-${OLD_PORT:-65535}}"
MODEL_DOWNLOAD_AUTH_REQUIRED="${MODEL_DOWNLOAD_AUTH_REQUIRED:-${OLD_MODEL_DOWNLOAD_AUTH_REQUIRED:-1}}"
if [[ "$MODEL_DOWNLOAD_AUTH_REQUIRED" != 0 && "$MODEL_DOWNLOAD_AUTH_REQUIRED" != 1 ]]; then
  echo "错误：MODEL_DOWNLOAD_AUTH_REQUIRED 必须为 0 或 1"
  exit 1
fi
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
  echo "错误：服务器未检测到 Node.js，请先安装 Node.js 16 或更新版本"
  exit 1
fi
if ! "$NODE_BIN" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 16 ? 0 : 1)'; then
  echo "错误：授权服务需要 Node.js 16 或更新版本，当前为 $("$NODE_BIN" --version)"
  exit 1
fi
for source in "${SERVER_SOURCES[@]}"; do
  if [[ ! -f "$SCRIPT_DIR/$source" ]]; then
    echo "错误：部署目录缺少 $source，请上传完整的服务端文件"
    exit 1
  fi
  "$NODE_BIN" --check "$SCRIPT_DIR/$source"
done
if [[ -z "${ONSTAR_RECOVERY_KEY:-}" && -f "$APP_DIR/.env" ]]; then
  ONSTAR_RECOVERY_KEY="$(grep -E '^ONSTAR_RECOVERY_KEY=' "$APP_DIR/.env" | head -n1 | cut -d= -f2- || true)"
fi
if [[ -z "${ONSTAR_RECOVERY_KEY:-}" ]]; then
  ONSTAR_RECOVERY_KEY="$("$NODE_BIN" -p 'require("node:crypto").randomBytes(32).toString("base64")')"
fi
if [[ ! "$ONSTAR_RECOVERY_KEY" =~ ^[A-Za-z0-9+/]{43}=$ ]]; then
  echo "错误：ONSTAR_RECOVERY_KEY 必须是 32 字节密钥的 Base64 表示"
  exit 1
fi

echo "==> 1. 复制服务端代码到 $APP_DIR 并创建按 VIN 分目录的数据区 $DATA_DIR"
mkdir -p "$APP_DIR" "$DATA_DIR" "/root/buick-license/models" "/root/buick-license/wallpaper"
chmod 700 "$DATA_DIR"
for source in "${SERVER_SOURCES[@]}"; do
  cp "$SCRIPT_DIR/$source" "$APP_DIR/"
done
for source in "${CLAIM_ASSETS[@]}"; do
  install -Dm 644 "$SCRIPT_DIR/$source" "$APP_DIR/$source"
done
if [[ -d "$SCRIPT_DIR/models" ]]; then
  cp -f "$SCRIPT_DIR/models/"*.glb "/root/buick-license/models/" 2>/dev/null || true
  if [[ -f "$SCRIPT_DIR/models/catalog.json" && ! "$SCRIPT_DIR/models/catalog.json" -ef "/root/buick-license/models/catalog.json" ]]; then
    cp -f "$SCRIPT_DIR/models/catalog.json" "/root/buick-license/models/catalog.json"
  fi
  for f in /root/buick-license/models/*.glb; do
    [[ -f "$f" ]] || continue
    if [[ ! -f "${f}.gz" || "$f" -nt "${f}.gz" ]]; then
      gzip -c -6 "$f" > "${f}.gz" || true
    fi
  done
  echo "已同步云端 3D 车型库到 /root/buick-license/models/"
fi

if [[ -d "$SCRIPT_DIR/wallpaper" ]]; then
  for img in "$SCRIPT_DIR/wallpaper/"*.jpg "$SCRIPT_DIR/wallpaper/"*.jpeg "$SCRIPT_DIR/wallpaper/"*.png "$SCRIPT_DIR/wallpaper/"*.webp; do
    [[ -f "$img" ]] || continue
    cp -f "$img" "/root/buick-license/wallpaper/"
  done
  echo "已同步 CarPlay 壁纸目录到 /root/buick-license/wallpaper/"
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

if [[ -f "$APP_DIR/.env" ]] && grep -q '^ONSTAR_CREDENTIALS_KEY=' "$APP_DIR/.env"; then
  (umask 077; cp "$APP_DIR/.env" "$(mktemp "$APP_DIR/.env.pre-rollback.XXXXXX")")
fi
(umask 077; cat > "$APP_DIR/.env" <<EOF
PORT=$PORT
MODEL_DOWNLOAD_AUTH_REQUIRED=$MODEL_DOWNLOAD_AUTH_REQUIRED
WALLPAPER_DATA_DIR=/root/buick-license/wallpaper
HOST=0.0.0.0
LICENSE_DATA_DIR=$DATA_DIR
LICENSE_PUBLIC_KEY=$LICENSE_PUBLIC_KEY
LICENSE_ADMIN_SECRET=$LICENSE_ADMIN_SECRET
RECEIPT_PRIVATE_KEY=$RECEIPT_PRIVATE_KEY
ONSTAR_RECOVERY_KEY=$ONSTAR_RECOVERY_KEY
EOF
)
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
if ! systemctl restart buick-license; then
  journalctl -u buick-license -n 35 --no-pager >&2 || true
  exit 1
fi

echo "==> 3. 尝试放行 CentOS firewalld 端口 $PORT/tcp"
if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then
  firewall-cmd --permanent --add-port="${PORT}/tcp" || true
  firewall-cmd --reload || true
fi

echo "==> 4. 健康检查（确认 ready:true 且 receiptSigned:true）："
for attempt in {1..15}; do
  if health="$(curl --fail --silent --max-time 2 "http://127.0.0.1:${PORT}/api/health")" &&
    "$NODE_BIN" -e 'try { const h = JSON.parse(process.argv[1]); process.exit(h.ok && h.ready && h.receiptSigned ? 0 : 1); } catch { process.exit(1); }' "$health"; then
    echo "$health"
    echo "部署/升级完成！"
    exit 0
  fi
  if [[ "$attempt" -lt 15 ]]; then sleep 1; fi
done
echo "错误：授权服务未通过健康检查，暂不能发布 OTA。" >&2
systemctl status buick-license --no-pager >&2 || true
journalctl -u buick-license -n 35 --no-pager >&2 || true
exit 1
