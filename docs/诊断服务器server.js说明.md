# 远程诊断收集服务 server.js 说明

> 源码：`tools/diag-server/server.js`（70 行，零依赖，只用 Node 自带的 `http` 和 `fs`）

## 一、这是什么

一个把文件收下来存到硬盘的小型 HTTP 服务，给别克车控 App 远程上传诊断数据用。
它不做任何解析，只负责：接收 → 存盘 → 列目录 → 下载。

## 二、接口

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/diag` | 把上传内容原样存成 `diag-<时间>-<版本>.json` |
| POST | `/capture?name=xxx.bin` | 把上传内容原样存成 `capture-<时间>-<版本>-xxx.bin` |
| GET | `/` 或 `/diag/list` | 返回文件列表 JSON（名字、大小、修改时间，按时间倒序） |
| GET | `/diag/file/<name>` | 下载该文件 |
| GET | `/diag/text/<name>` | 以纯文本返回该文件 |

### 行为细节

- 版本号取自请求头 `x-buick-version`，没有就写 `unknown`。
- 所有文件存在脚本同目录的 `data/` 文件夹，启动时自动创建。
- 单个请求上限 **64 MB**，超过直接断开连接。
- 文件名经 `path.basename` 处理，访问不到 `data/` 以外的路径。
- 监听 `0.0.0.0:8787`，端口可用环境变量 `PORT` 修改。
- 所有响应都带 `Access-Control-Allow-Origin: *`。

### 请求示例

```bash
# 上传诊断 JSON
curl -X POST http://<服务器IP>:8787/diag \
  -H "x-buick-version: 2.1.7" \
  -H "Content-Type: application/json" \
  -d '{"selfTest":{"ok":true}}'

# 上传抓包文件
curl -X POST "http://<服务器IP>:8787/capture?name=upload.bin" \
  -H "x-buick-version: 2.1.7" \
  --data-binary @upload.bin

# 列出已收到的文件
curl http://<服务器IP>:8787/diag/list

# 下载 / 直接查看
curl -O http://<服务器IP>:8787/diag/file/capture-2026-12-16T13-00-00-000Z-2.1.7-upload.bin
curl http://<服务器IP>:8787/diag/text/diag-2026-12-16T13-00-00-000Z-2.1.7.json
```

### 响应示例

```json
// POST 成功
{ "ok": true, "name": "diag-2026-12-16T13-00-00-000Z-2.1.7.json" }

// GET /diag/list
[
  { "name": "diag-2026-12-16T13-00-00-000Z-2.1.7.json", "size": 1832, "time": 1797416400000 }
]
```

## 三、部署

```bash
# 把 tools/diag-server/ 整个目录上传到服务器后
cd diag-server
node server.js            # 需要 Node 16 以上

# 后台常驻（任选其一）
nohup node server.js > diag.log 2>&1 &

# 或者用 pm2
pm2 start server.js --name buick-diag
```

- 阿里云安全组需放行 **8787 端口的 TCP 入站**，否则手机连不上。
- 启动成功会打印：`diag server listening on 0.0.0.0:8787, data dir: .../data`
- 每收到一个文件会打印一行：`[diag] <文件名> <大小>B from <IP>`

## 四、能否复用

### 可以直接复用

任何 App 想把小文件或 JSON 日志传到自己的服务器，改个端口即可。
安卓端也可以接，按上面的格式 POST 就行。

### 不适合直接用的情况

| 问题 | 说明 | 建议 |
|---|---|---|
| 明文传输 | 没有 HTTPS，上传内容在公网上是明文 | 前面挂一层 Nginx 做 HTTPS，或只在内网用 |
| 无鉴权 | 知道 IP 的人都能上传和下载 | 自己补一个 token 校验（例如检查请求头） |
| 全量读入内存 | 整个请求读完再写盘 | 只适合 64 MB 以内的小文件 |
| 无清理机制 | 文件只增不删 | 定时清理或加磁盘监控 |

## 五、常改的位置

| 位置 | 行号 | 说明 |
|---|---|---|
| 端口 | 13 | `const PORT = ... || 8787` |
| 存储目录 | 14 | `const ROOT = path.join(__dirname, 'data')` |
| 请求大小上限 | 46 | `size > 64 * 1024 * 1024` |
| 版本请求头 | 50 | `x-buick-version` |
