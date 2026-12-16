# 蓝牙数字钥匙 · 死磕路线图

目标：**让手机上你自己的 App 能开这台车的锁，最终不再需要带实体钥匙。**

已经确定的（不用再验证）：

- 车端 BLE：服务 `0236FFF0-CF3A-11E1-EFDE-0002A5D5C51B`，特征 `FFFD`(写) / `FFFC`(通知) / `FFFE`(通知)
- 帧格式：`5A | LEN(2,BE) | CMD(1) | PAYLOAD | CRC16-CCITT-FALSE(2,BE)`，CRC 覆盖 CRC 之前全部字节
- 车端会主动推 `CMD=0x18` 的帧；未认证的写入一律被无视
- 协议栈：ICCE + SRP + SM2（APK 里确认）
- iOS 无法解密 iBuick 的 API（证书钉扎，Reqable 实测 `连接已断开`）

未确定的（必须靠嗅探）：

1. iBuick 发出的**第一帧请求**长什么样（CMD 是什么、payload 是什么）
2. 车端是否对 BLE 链路做了加密（`LL_START_ENC_REQ`）
3. 认证通过后的指令集

---

## P0 · 今天就能做（不需要硬件）

- [ ] 推代码打新包
      ```
      cd /d C:\Users\asus\Desktop\buick-3d-ios
      git add -A
      git commit -m "feat(ble): ICCE 帧编解码 + 协议探测 + 嗅探解析"
      git push origin main
      ```
- [ ] 等 GitHub Actions 出包（约 10–20 分钟）
- [ ] 签名安装到手机
- [ ] 到车旁边（车通电/解锁状态），打开 App：
      我的 → 蓝牙数字钥匙 → 第 3 步 → 扫描车辆 → 选中车 → 等日志出现「订阅」
- [ ] 点「协议探测 · 扫 CMD」，等它跑完（约 6 分钟）

**判定：**

| 结果 | 含义 | 下一步 |
|---|---|---|
| 有 `★ CMD 0xXX` | 找到命令入口 | 直接把那条发我 |
| 全部静默 | 车端只认认证后的帧 | 进 P1 |
| 连不上/没订阅行 | 插件没编进去 | 把日志截图发我 |

---

## P1 · 硬件到货后（约 1 天）

- [ ] 买 `nRF52840 Dongle (PCA10059)`，约 ¥120–200
- [ ] 拖 `.uf2` 固件进 U 盘刷机（nRF Sniffer for Bluetooth LE）
- [ ] 装 Wireshark + nRF Sniffer 插件
- [ ] **站在车旁边**，Wireshark 选 nRF Sniffer 接口，设备列表选 `SGM3DEE8E`
- [ ] 场景一：iBuick 里点一次「解锁」，抓 30 秒
- [ ] 场景二：iBuick 里走一次「生成并激活密钥」（如果允许重新配对），抓全程
- [ ] 导出：`File → Export Packet Dissections → As Plain Text`（勾 Packet details）

**交给我的**：导出的 txt 或 json，一条命令出结果：

```bash
node tools/reverse/bt-att-extract.js sniffer.txt
```

---

## P2 · 判定（我这边做，半小时）

看抓到的包：

| 现象 | 结论 |
|---|---|
| 有 `LL_START_ENC_REQ` / `LL_ENC_REQ` | 链路加密 → P4 |
| 没有加密，能直接看到 `5A ...` 帧 | 明文 → P3 |

同时产出：iBuick 的完整请求帧序列（CMD 表 + payload 结构）。

---

## P3 · 明文路线（最理想）

- [ ] 用 `icce-build.js` 复刻第一帧，nRF Connect 发出去，看车端是否回同样的响应
- [ ] 如果响应一致 → 协议可复刻
- [ ] 把整套流程搬进 App（Android `BleKeyBridge` / iOS `BuickBle` 已经有 GATT 骨架）
- [ ] 补 ICCE 的认证状态机 + 签名（如果需要私钥，转 P4 的 dump）

---

## P4 · 加密路线（需要 Android 真机）

- [ ] 一台能 root 的 Android（Magisk）
- [ ] `frida-server` + `tools/capture/frida/ssl-pinning-bypass.js` 破钉扎
- [ ] `dk-recorder.js` 记录 BLE 全流程 + 密钥类型判定（`exportable` / `hardware-bound`）
- [ ] 私钥可导出 → 复刻；不可导出 → 只留"寄生"方案

---

## 每次给东西时，我需要的最小信息

| 阶段 | 给我什么 | 我产出什么 |
|---|---|---|
| P0 | 探测结果截图 | 命令表 / 是否必须走嗅探 |
| P1 | sniffer.txt | 帧序列 + 加密判定 |
| P4 | dk.log | 密钥类型 + 完整握手 |

## 已就绪的工具

| 文件 | 作用 |
|---|---|
| `www/icce-codec.mjs` | 帧编解码（App 与命令行共用） |
| `tools/reverse/icce-build.js` | 构造/校验/批量生成帧 |
| `tools/reverse/icce-frames.js` | 分析单帧结构 |
| `tools/reverse/bt-att-extract.js` | 解析 Wireshark 嗅探导出 |
| `tools/reverse/body-decode.js` | 二进制报文解压/识别 |
| `tools/capture/frida/dk-recorder.js` | 动态记录 BLE + 密钥 |
| `tools/reverse/dk-frames.js` | 还原 frida 记录的会话 |
| `test/icce-codec.check.mjs` | 帧编解码单测（对齐实测帧） |
