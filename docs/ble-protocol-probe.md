# 蓝牙协议探测 · 操作手册

目标：在**你自己的 App 里**自动把 CMD 0x01–0xFF 全试一遍，找出车端会回应的命令字。

---

## 前提

1. App 必须打进了 `DigitalKey` 原生插件（`npm run cap:sync` 之后编译）
2. 车在旁边、通电
3. iBuick 的蓝牙权限先关掉（设置 → iBuick → 蓝牙 关），避免抢连接

---

## 步骤

### 1. 打开页面

我的 → 蓝牙数字钥匙 → 第 3 步「连接并完成」→ 开始

### 2. 扫描并连接

点 **「扫描车辆」** → 列表里出现 `SGMxxxxxx` → 点它

连接成功后，日志框里会出现：

```
连接状态 state=2 status=0
服务发现 status=0
service 0236fff0-cf3a-11e1-efde-0002a5d5c51b
  char 0000fffc-0000-1000-8000-00805f9b34fb props=16
  char 0000fffd-0000-1000-8000-00805f9b34fb props=8
  char 0000fffe-0000-1000-8000-00805f9b34fb props=16
  订阅 0000fffc-...
  订阅 0000fffe-...
```

**必须看到这两行「订阅」**，否则收不到车端回包。

### 3. 点「协议探测 · 扫 CMD」

程序会：

1. 先从日志里解析出车端服务 UUID（按车生成，不能写死）
2. 静默 3 秒，记录车端**周期性推送**的帧，作为基线（避免把心跳误判成回应）
3. 三种 payload 依次扫 CMD 0x01–0xFF：
   - 空 payload
   - 16 字节 0x00
   - 32 字节 0x00
4. 每帧格式：`5A | LEN | CMD | payload | CRC16-CCITT-FALSE`
5. 每个 CMD 等 500ms，比对新增通知

预计耗时：3 × 256 × 0.5s ≈ 6.5 分钟。

### 4. 看结果

- 出现 `★ CMD 0xXX [payload] → <hex>` = 这个命令车端有反应
- 全是 `…进度` 到最后 = 全部静默

---

## 结果怎么读

| 现象 | 含义 |
|---|---|
| 全部静默 | 车端只认「认证后的帧」，改 CMD 试不出来。必须拿到 iBuick 真正发的那一帧 |
| 某几个 CMD 有回应 | 找到了命令入口，下一步是逐个解析 payload 结构 |
| 有回应但内容是错误码 | 说明车端认这个 CMD 但参数不对，可以顺着错误码往下试 |

---

## 帧格式（已实测确认）

```
5A | LEN(2, 大端, = 1 + payload长度) | CMD(1) | PAYLOAD(LEN-1) | CRC16(2, 大端)

CRC = CRC-16/CCITT-FALSE（多项式 0x1021，初值 0xFFFF，不反转、不异或）
覆盖范围：从 0x5A 到 payload 最后一个字节
```

实测样本：

```
5A 00 12 18 00 F6 2C 38 F0 17 F3 1F 44 52 F9 EA 52 77 8B 90 6B 58 EB
                    └──────────── 17 字节 payload ────────────┘ └CRC┘
```

命令行复核：

```bash
node tools/reverse/icce-build.js check 5A00121800F62C38F017F31F4452F9EA52778B906B58EB
node test/icce-codec.check.mjs
```

---

## 工具清单

| 文件 | 作用 |
|---|---|
| `www/icce-codec.mjs` | 帧编解码唯一实现（App 与命令行共用） |
| `tools/reverse/icce-build.js` | 构造 / 校验 / 批量生成探测帧 |
| `tools/reverse/icce-frames.js` | 分析抓到的帧（长度自洽性、CRC、两帧对比） |
| `test/icce-codec.check.mjs` | 单测：对齐实测帧 + 200 组随机帧自洽 |
