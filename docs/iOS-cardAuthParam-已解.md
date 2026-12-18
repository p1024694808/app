# iOS 蓝牙钥匙 `cardAuthParam` —— 已解（2026-12-18）

## 结论

iOS 的 `duid` **不是 ASCII 文本**，而是 **16 字节二进制**（= 32 位 hex 的 `DK_DUIDString`）。
`cardAuthParam` 取它的 **后 14 字节（duid[2:]）**：

```
cardAuthParam = FFFFFFFF || ASCII(guid) || duid_bytes[2:]
```

- 与安卓的区别：安卓的 duid 是 16 个 ASCII 字符（`7A828170-4D92-62`），拼之前取 `duid[1:]`；
  iOS 的 duid 是 UUID 的 16 个原始字节，拼之前取 `duid[2:]`（**按字节，不是按字符**）。
- 长度仍是 30 字节（4 + 12 + 14 = 60 hex）。

**本机（iPhone17,2）的实测值**

```
DK_DUIDString = 52A9983631F64B8196A197860DF270D5        （App 的 NSUserDefaults / Snapshot plist）
duid 16 字节   = 52 A9 98 36 31 F6 4B 81 96 A1 97 86 0D F2 70 D5
duid[2:]       = 98 36 31 F6 4B 81 96 A1 97 86 0D F2 70 D5
guid           = IDPCE244F161
cardAuthParam  = FFFFFFFF494450434532343446313631983631F64B8196A197860DF270D5   （30 字节 / 60 hex）
```

## 验证（用 2026-12-18 10:40 的 iOS 握手逐字节对上）

数据来自 `sysdiagnose_2026.12.18_10-40-58…tar.gz` 里的 `bluetoothd-hci-latest.pklg`
（vkId `1d9c9c6daca0f046`，key 的 `csk2 = 91E2AD2D46F21C81F330196751FE75229425CBC0F6BB0DC7BAB821E67451156B`）：

```
9F37 readerRnd = B3F18DE0EE1EE229
9F3E cardRnd   = 9684735405632817
k2 = AES-CBC(csk[0:8]‖csk[24:32], IV=0, M2(readerRnd‖cardRnd)) 最后一块
   = 49341B8C6ABDF809EB07AD3623E76288
```

- 用 k2/iv (= readerRnd‖cardRnd) 解密 AuthResponse 48 字节 → 
  `d304cf0b18136c87d976f71b065a76cef8ac84d79738a5ba5bbe57f819993938` + `80 00×15`
- 用上面的 cardAuthParam 算 `SHA256(9F31 1E <cardAuthParam> 9F37 08 <readerRnd>)` → 
  **d304cf0b18136c87d976f71b065a76cef8ac84d79738a5ba5bbe57f819993938** ✅ 完全一致
- 再由 `buildAuthResponse` 生成的 AuthResponse 帧与实抓完全一致：
  `0101000100013477309195561131D7BCEB64A8D73FEB983BEE946E31298CAEB727914FE63496834284570756AA11ECB57BE6546266C22305039000`

（同一套 `buildAuthResponse` 在安卓样本上早已验证过，公式本身没问题；此前失败只是因为 iOS 的 duid 是二进制。）

## duid 存哪

iPhone 备份（USB，pymobiledevice3 `backup2 backup`）里 iBuick 的 NSUserDefaults：

```
Snapshot/6b/6b21c9882e66db98af28792b254c4b22eea42de7   (binary plist, 378 keys)
  DK_DUIDString = 52A9983631F64B8196A197860DF270D5     ← 这个 32 hex 就是 16 字节 duid
  flutter.duid  = 19EFD51C38E549A782743B46F367E341     （Flutter 自己的，无关）
```

同值也出现在 `deviceId / activeDevice`（`ownerCreateSGMKey` 请求 / `ownerQueryCardAndKey` 响应）。

## 代码改动

| 文件 | 改动 |
|---|---|
| `www/icce-auth.mjs` | 新增 `buildCardAuthParamFromDuidHex(guid, duidHex)` = `FFFFFFFF ‖ guid ‖ fromHex(duidHex)[2:]` |
| `www/digital-key.js` | `loadMaterial()`：`src.duid` 是 32 位 hex 时走新函数；`cardAuthCandidates()` 新增「iOS 16字节duid」并排第一位 |
| `test/icce-auth.check.mjs` | 新增 iOS cardAuthParam + AuthResponse 实抓向量 |
| `www/app.bundle.js` | 已 `npm run build:web` 重新打包 |

> 注：`test/icce-auth.check.mjs` 原先读的 `captures/handoff-2026-12-15/android-key-material.json` 目前已不在盘上，
> 整个测试文件会先因缺该文件报错；新增的 iOS 向量已单独跑过，通过。
