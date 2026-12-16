# 别克 Control 远程诊断服务部署（阿里云服务器）

把整个 `tools/diag-server` 目录拷到服务器上任意位置，例如 `/opt/buick-diag/`。

## 1. 启动（两种方式任选）

直接后台运行：

```bash
cd /opt/buick-diag && nohup node server.js > server.log 2>&1 &
```

或用 pm2（装了的话）：

```bash
pm2 start /opt/buick-diag/server.js --name buick-diag && pm2 save
```

## 2. 放行端口

默认端口 `8787`。阿里云安全组（控制台 → ECS → 安全组 → 入方向）添加：协议 TCP，端口 8787/8787，授权对象 0.0.0.0/0。
服务器本机如果有防火墙：`firewall-cmd --add-port=8787/tcp --permanent && firewall-cmd --reload`（CentOS）或 `ufw allow 8787`（Ubuntu）。

## 3. 验证

浏览器打开 `http://<服务器公网IP>:8787/diag/list`，返回 `[]` 即正常。

## 4. App 里的用法

App 内置的服务器地址是 `http://47.97.90.134:8787`。如果 IP 或端口不同，告诉我改一下重新出包即可。
在 App 的数字钥匙卡片里点「自检并上传诊断」，会把 VPN 抓包日志、自检结果和最近抓到的 iBuick 上传包一起发到服务器；导入失败时也会自动上传一次。

## 5. 查看收集到的内容

```bash
curl http://127.0.0.1:8787/diag/list                      # 文件列表
curl http://127.0.0.1:8787/diag/text/<diag-xxx.json>     # 看诊断 JSON
```

抓到的上传包（`capture-*.bin`）可以直接下载回来解压分析。
