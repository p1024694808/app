# ICCE 蓝牙钥匙协议（逆向结论）

来源：`libvecentek.so`（53 KB，符号完整）+ 实车抓包 + 安卓钥匙物料。

## 1. 帧格式

```
偏移  长度  说明
0     1     固定 0x5A
1     2     长度字段 = 整帧长度 - 5（大端）
3     1     标志位
              bit3 (0x08) = 帧体已加密
              bit2 (0x04) = PackSendMsg 参数 c
              bit4 (0x10) = PackSendMsg 参数 a
4     1     保留，固定 0x00
5     N     帧体：2 字节命令 + 负载（加密时整体 AES 密文）
末尾  2     CRC16-CCITT-FALSE，覆盖前面全部字节，大端
```

对应 `DL_ICCE_PackSendMsg` 的写法：

```
frame[0] = 0x5A
frame[1..2] = BE(total - 5)
frame[3] = (encFlag<<3) | (c<<2) | (a<<4)
frame[4] = 0
memcpy(frame+5, data, len)          // data = 2字节命令 + 负载
```

`DL_ICCE_MsgSplitSend` 内部先调 `DL_ICCE_MsgBodyCheckCipher`（加密），
再调 `DL_ICCE_MakeCheckSum`（CRC 覆盖**密文**）。

## 2. 会话密钥

`DL_ICCE_SetICCESessionKey(mac6, key16, iv16)`：最多 20 个槽位，每槽 48 字节。

```
struct {
  u8  mac[6];      // 车辆 BLE MAC，如 00:02:A5:D5:C5:1B
  u8  pad[6];
  u8  key[16];     // +0x0c
  u8  iv[16];      // +0x1c
  u8  flag;        // +0x2c：key 全 0 时置 1（表示不加密）
}
```

云端下发的 `csk` 正好 32 字节 → `key = csk[0:16]`，`iv = csk[16:32]`。

## 3. 加密

```
DL_Crypto_AesEncAutoPadding(key, iv, data, len, out, &outLen)
  → DL_Crypto_Padding: len = (len/16 + 1) * 16      // PKCS#7，永远补满一块
  → mbedtls AES-128-CBC
```

所以：**AES-128-CBC + PKCS#7**，密钥和 IV 都取自会话密钥。

## 4. 云端下发的钥匙物料

安卓 iBuick 的日志（`/sdcard/Android/data/com.buick/cache/log/sgm-log-*`）里有明文：

```json
{
  "vkId": "1d97dc552af1c02f",
  "vin": "LSGZJ55L9SS006962",
  "guid": "IDPCE244F161",
  "csk": "<32 字节 hex>",
  "vk": "<256 字节 hex>",
  "sha256": "<32 字节 hex>",
  "calibration": "<16 字节 hex>",
  "cardATC": "00000000",
  "validTime": "7258003200000"
}
```

`validTime` → 2199-12-31（长期有效）。

钥匙由 **VKM 云端签发**，与蓝牙配对无关，可重复下载。

## 5. 待办

- [ ] 抓一次真实解锁会话（HCI snoop），解密出命令字
- [ ] 补全认证流程（vk / sha256 的用法）
- [ ] 在自有客户端实现

## 6. 工具

| 文件 | 用途 |
|---|---|
| `www/icce-crypto.mjs` | 帧编解码 + 纯 JS AES-128-CBC（浏览器/Node 一致） |
| `test/icce-crypto.check.mjs` | 自测（含实车帧 CRC、FIPS-197 向量） |
| `tools/reverse/elf-disasm.py` | ELF64/ARM64 反汇编（capstone） |
| `tools/reverse/btsnoop-att.js` | 解析安卓 HCI snoop 日志，抽 ATT 并按 csk 解密 |

## 7. 会话密钥 k2 / IV（来自 App 日志 + 握手帧）

App 日志里每个 BLE 请求都带：

```
k2=[16 字节]   iv_vrnd_prnd=[16 字节]
```

- `iv_vrnd_prnd` = 车发的 8 字节 (TLV 9F37) ++ 手机发的 8 字节 (TLV 9F3E)
- `k2` 每次连接都不同（由握手协商），AES-128-CBC 的 key 就用它

实测两场：

| 场次 | k2 | iv |
|---|---|---|
| 18:54 | 7DF937C2CEE1CF7333688B094DB6CF6D | 8B95DE7AA9B7CBBF2E550627265446B4 |
| 19:31 | 3D657739E24283CEC0C5DEFEA433C563 | AF1AC9333B43AF247A4BBE567E9E6852 |

**填充是 0x80 + 零**（ISO 7816-4），不是 PKCS#7。

## 8. 解锁 / 落锁 指令（已实测）

消息体 = `messageID(1) + commonID(1) + data`：

```
① 手机 → 车   m=2 c=4   data = 01 01 03                      （请求挑战）
② 车 → 手机   m=2 c=4   data = 00 01 00 01 04 XX XX XX XX     （4 字节随机 token）
③ 手机 → 车   m=2 c=3   data = 02 05 03 XX XX XX XX          ← 解锁
              或        data = 02 05 01 XX XX XX XX          ← 落锁
④ 车 → 手机   m=3 c=3   data = 01 0E 01 0C <token> 00 00 05 04 02 02 02 02   ← 解锁成功
                                  01 0E 01 0C <token> 00 00 05 04 01 01 01 01   ← 落锁成功
```

`functionCode`：3 = All Doors Unlock，1 = All Doors Lock（来自日志 CmdType）。

## 9. 还差的一环：k2 的推导

k2 不是 iv 的哈希（sha256/sm3/md5 都试过），也不是 csk 直接拼接。
握手帧里手机发的 80 字节 9F05 = vk 的前 80 字节；每次握手的随机数不同，
k2 应该是**握手（vk 参与）协商出来的**。

要把协议搬进自有客户端，还需要：解开握手（9F05/9F3B/9F3E 那组）里 k2 怎么算出来的。
