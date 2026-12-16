# 补充发现（2026-12-15 上午）

另一条思路（来自其他 AI 的提示）已经验证，并新增了两个关键点：

## 1. `73 20` 字段 = AES-CBC(k2) 加密的 TLV(ATC ‖ 车随机)

19:31 场手机第一条握手帧（162 字节）：

```
010100010001819A7781955A080000000000000000
9F3B 08 1D97DC8A2020F029          vkId
9F3E 08 7A4BBE567E9E6852          手机随机 prnd
9F05 50 <vk 前 80 字节>
73 20 B6323BC6323484AA4143CB96A715334E7421B0A17C32558E9B35A7BAFBF6EB67   ← 32 字节
9000
```

用该场 k2（`3D657739E24283CEC0C5DEFEA433C563`）和 iv（`AF1AC9333B43AF247A4BBE567E9E6852`）解密 `73 20` 字段：

```
9F36 04 00000001 9F37 08 AF1AC9333B43AF24 80 00 …
       ATC=1        车随机 vrnd
```

→ **`73 20` 的值是 TLV(9F36 ATC ‖ 9F37 车随机) 的密文**，AES-128-CBC，0x80 填充，key=k2，iv=iv_vrnd_prnd。

日志对应：

```
19:31:33.722  蓝牙认证 step1 取出 ks = 1D7797F3FFE81A6D85A75918116450B0
19:31:33.722  cardATC = 00000001
19:31:33.722  cartATC_readerRnd is : 9f3604000000019f3708af1ac9333b43af24
```

## 2. ks 找到了

```
ks = 1D7797F3FFE81A6D85A75918116450B0   （16 字节）
```

它 = **csk[0:8] ‖ csk[24:32]**（csk 的 1 段 + 4 段，各 8 字节）。

日志里的 `蓝牙认证 step1 取出 ks = ...` 证明了这一点。

## 3. 其它日志（同一场 19:31，可作为 KDF 的输入）：

```
s2 decrypt is : 9f3604000000019f3e087a4bbe567e9e6852      （ATC ‖ 手机随机）
cardAuthParameterTLV = 9f311effffffff4944504345323434463136313832383137302d344439322d3632
readerRndTLV2 = 9f3708af1ac9333b43af24
sha256 = 716480e4f9af89cf46c5c79490d51b1044b0c7bd2425b824b28fa901d8878106
value = HFLATjFbGH1X9GT8CyAIvvXZ+2qiQ4r/...（base64，135 字节）
AuthResponse = 0001000134773055ca52f908f463ae6615e227b7fd079032f282018c0869ca4056933d38160a2ed195d8f6fcfe7d20939aebfa228f7c359000
车 32B（2277）= BBCCEAF2F731F07D28676C39537364107538E61380DF8AFA26416EF206E4AA98
手机 48B（3477）= 55CA52F908F463AE6615E227B7FD079032F282018C0869CA4056933D38160A2ED195D8F6FCFE7D20939AEBFA228F7C359
```

## 4. 已试过并对 19:31 场不成立的 k2 推导（避免重复）

```
sha256 / sm3 / md5 / sha1 的 2~3 段拼接（ks, csk, csk0, csk1, vrnd, prnd, atc,
   challenge, tlv, vkId, vk, calibration, sha256field, car32, phone48, cardAuthParam）
HMAC(ks, *)
AES-128-ECB/CBC 和 SM4-ECB，key=ks，对上述各输入加密
SM2 KDF（SM3/sha256 计数器链）对 两段输入
HKDF（sha256）
带 "session_key" 等 label 的 hash 组合
（以及更早的：AES/SM4 用 csk 两段、全 0 iv 等）
```

均未命中 → 还没找到 k2 的算法。

## 5. 待查线索

- `libwhite-box.so`（白盒密码）——白盒 AES/SM4 可能参与 k2 的派生
- 日志里 `value = <base64 135B>`、`sha256=7164...` 的用途未明
- `s2 decrypt is : 9F36 04 ATC 9F3E 08 prnd` —— 车端也发了加密的 ATC‖手机随机，
  说明双方用同一套密钥/算法互通，k2 很可能由 `ks + ATC + 两个随机数 + challenge` 派生
