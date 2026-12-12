# 蓝牙数字钥匙 · 本地拦截接入说明

目标：把「安装证书 → 打开 iBuick 生成钥匙 → 本 App 从流量里取出钥匙 → 加密存本机 → 卸载重装后从账号恢复」这条链路做成 App 内的三步向导。

> 适用范围：**你自己名下、已在 iBuick 里完成车主认证的车辆**。抓到的是你这台车的数字钥匙物料，不要外传。

---

## 一、整体结构

```
┌──────────────┐   HTTP(S) 代理    ┌───────────────────────────┐
│ 手机（本 App）│ ────────────────▶ │ 电脑 tools/capture/proxy.js │
│  VpnService   │   MITM 解密       │  自签 CA + 抓包 + 钥匙识别  │
│  3 步向导      │ ◀──────────────── │  HTTP API /__capture/*      │
└──────┬───────┘                   └───────────────────────────┘
       │ 唤起
       ▼
┌──────────────┐   生成钥匙时的 HTTPS 请求被上面那台代理截获
│   iBuick     │ ─────────────────────────────────────────────▶
└──────────────┘
```

| 位置 | 文件 | 作用 |
| --- | --- | --- |
| 抓包代理 | `tools/capture/proxy.js` | HTTP/HTTPS MITM、落盘、REST 接口 |
| 证书签发 | `tools/capture/x509.js` | 纯 Node 生成 CA 与按域名叶证书（不依赖 openssl） |
| 物料识别 | `tools/capture/key-extract.js` | 从 JSON/正文里挑 bleKey / keyMaterial / token 候选 |
| 前端向导 | `www/digital-key.js` + `www/index.html#digitalKeyCard` | 「我的」页三步接入、候选列表、保存/恢复 |
| Android 原生 | `tools/android/DigitalKeyPlugin.java` 等 4 个文件 | VPN、证书下载、唤起 iBuick、Keystore 加密存储、BLE 记录 |
| iOS 原生 | `tools/DigitalKeyBridge.swift` | Keychain 存取、唤起 iBuick（VPN 受限，见第五节） |
| 账号保险箱 | `gateway/server.js` `/api/digital-key/vault` | AES-256-GCM 加密存钥匙，重装后登录即恢复 |
| 绕过校验 | `tools/capture/frida/*.js` | 证书钉扎绕过、钥匙落点/密钥/握手帧 dump |

---

## 二、电脑端：把代理跑起来

```powershell
cd C:\Users\asus\Desktop\buick-3d-ios
npm run capture:proxy            # 默认 0.0.0.0:8899，证书落在 tools/capture/ca/
```

启动后记下打印的 `http://<电脑局域网IP>:8899`，并确认 Windows 防火墙放行 8899。

自检（在电脑上）：

```powershell
curl.exe -k -x http://127.0.0.1:8899 https://quotes.toscrape.com/ -o NUL -w "%{http_code}`n"
curl.exe http://127.0.0.1:8899/__capture/list
```

浏览器打开 `http://127.0.0.1:8899/` 能看到状态页、证书下载和抓包列表。

### 抓包接口一览

| 接口 | 说明 |
| --- | --- |
| `GET /__capture/ping` | 探活 |
| `GET /__capture/list?since=ID` | 精简列表（App 轮询用） |
| `GET /__capture/entry?id=ID` | 单条完整请求/响应（正文截断 32KB） |
| `GET /__capture/keys` | 已识别的钥匙/令牌候选 |
| `GET /__capture/ca.crt` | 根证书下载（iOS 需要它做完全信任） |
| `GET /__capture/export?format=csv` | 导出抓包 |
| `GET /__capture/stream` | SSE 实时推送 |

---

## 三、手机端三步（App 内「我的 → 蓝牙数字钥匙」）

### 第 1 步 · 获取官方授权

1. 填代理地址（电脑局域网 IP）与端口，点 **开启本地拦截**。
   - Android 会申请 VPN 权限，随后 `CaptureVpnService` 用 `setHttpProxy` 把系统 HTTP(S) 代理指向 `IP:8899`。
   - 只建了一条 `10.66.66.0/24` 的假路由，不劫持真实流量；本 App 被排除在 VPN 外，代理走真实网络。
2. 点 **安装根证书** → 下载 `buick-capture-ca.crt` → 系统「加密与凭据 → 安装证书 → CA 证书」。
3. 点 **检查授权状态**：会通过 VPN 代理发一次真实 HTTPS 请求，证书没被信任就会失败。
4. 点 **打开 iBuick 进入「爱车」**，登录车主账号后返回。

> ⚠️ 关键点：Android 7+ 之后，targetSdk ≥ 24 的第三方 App **不会信任用户安装的 CA**。所以第 3 步的检查只证明「你这台机器 + 系统浏览器/本 App」能解；iBuick 自身的流量大概率仍然抓不到。要让 iBuick 也走明文，二选一：
>
> - **root 后把 CA 写进系统证书目录**（推荐，一次到位）：
>   ```bash
>   # 手机 root，adb shell 以 root 运行
>   openssl x509 -inform PEM -subject_hash_old -in buick-capture-ca.crt | head -1   # 得到 8 位 hash
>   cp buick-capture-ca.crt /system/etc/security/cacerts/<hash>.0
>   chmod 644 /system/etc/security/cacerts/<hash>.0
>   # 重启后 设置 → 信任凭据 → 系统 里能看到 Buick Capture Root CA
>   ```
>   Magisk 用户可用 `MagiskTrustUserCerts` 模块把用户证书自动搬进系统库。
> - **Frida 注入放行证书校验**（不用改系统，见第五节）。

### 第 2 步 · 生成并激活密钥

1. 点 **打开 iBuick · 生成并激活密钥**，在 iBuick 里点「生成并激活密钥」，按提示到车旁完成配对。
2. 返回本 App，向导会在 5~10 分钟内每 2.5s 拉一次 `/__capture/keys`。
3. 候选列表里挑评分最高、字段名像 `bleKey` / `digitalKey` / `keyMaterial` 的那条，点 **保存选中的物料**。
   - Android 写进 `AndroidKeyStore`（AES-256-GCM）加密的私有 `SharedPreferences`，不落明文。
   - 保存后自动尝试同步到账号保险箱（需要中转网关已登录）。

识别规则（`tools/capture/key-extract.js`）：字段名命中 `ble/bluetooth/digital/vehicle/keyMaterial/secret/token/pair…` 且值形态像 hex / base64 / JWT / PEM 时打分，分数越高越可能是真钥匙。

### 第 3 步 · 连接并完成

1. 点 **关掉 iBuick 蓝牙权限**（跳到 iBuick 的应用设置页），避免两台 App 抢同一个 BLE 连接。
2. 点 **扫描车辆**，列表里选你的车（BLE MAC 一般能在 iBuick 的钥匙详情或车机里看到）。
3. 连接后 GATT 服务/特征与所有 notify/write 原始帧会实时显示在下方日志里，这就是车端认证流程的原始素材。
   - 需要重放某一帧时，用 `DigitalKey.bleWrite({service, characteristic, hex})`。
4. 连接成功即标记第 3 步完成。

---

## 四、钥匙怎么存、怎么在重装后恢复

三层：

1. **本机加密**：Android `AndroidKeyStore` / iOS `Keychain`，卸载即丢。
2. **账号保险箱**：`POST /api/digital-key/vault`（Bearer 会话），服务端用 `AES-256-GCM` 再加密一次，存 `gateway/data/digital-keys.json`（`vault.key` 0600）。重装登录后 `GET` 自动回填，这就是截图里「退登或卸载重装后重新登录即可自动恢复」。
3. **手动备份**：向导里的 **导出备份 / 导入备份**，一个 JSON 文件，适合换机或没有网关账号时迁移。

保险箱用的是中转网关登录态：

```powershell
npm run gateway
# 然后在 App「我的 → 安吉星账号」登录（demo 驱动也行）
```

---

## 五、抓不到 / 连不上的排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `/__capture/ping` 连不上 | 手机和电脑不在同一网段 / 防火墙拦了 8899 | 换同一 Wi-Fi；Windows 防火墙放行 Node 的 8899 |
| 代理有请求但都是明文 HTTP | iBuick 走 HTTPS，且不信任用户 CA | root 装系统证书，或上 Frida 绕过 |
| iBuick 报「网络异常 / 证书错误」 | 证书钉扎 | `frida -U -f com.shanghaigm.android.ibuick -l tools/capture/frida/ssl-pinning-bypass.js --no-pause` |
| 抓到了但没有候选 | 钥匙走 BLE 本地通道、不走 HTTPS | 用第 3 步的 GATT 记录；或开发者选项打开「启用蓝牙 HCI 侦听日志」抓 `btsnoop_hci.log` 丢进 Wireshark |
| 钥匙在内存/数据库里但接口里没有 | App 本地生成 | `frida -U -f … -l tools/capture/frida/dump-digital-key.js` 看 Cipher/SecretKeySpec/Keystore/SharedPreferences |
| VPN 开了但代理不生效 | Android 10 以下没有 `setHttpProxy`；或代理填了域名 | 系统 Wi-Fi 里手动填代理；地址必须填 IP |
| iBuick 打不开 | 包名不对 / 没装 | 插件按 `com.shanghaigm.android.ibuick` 等 4 个候选逐个尝试，失败会跳应用市场 |

### iOS：自签 IPA 怎么走（重点）

自签 / 万能签 / TrollStore 装的 IPA **没有 Network Extension entitlement**，App 内开不了 VPN，所以 iOS 走两条路，App 里都做了入口：

**路径 A：电脑代理（推荐，能看到解密后的明文）**

1. 电脑 `npm run capture:proxy`，记住 `IP:8899`。
2. iPhone：设置 → Wi-Fi → 当前网络右侧 ⓘ → 配置代理 → 手动 → 服务器填电脑 IP、端口 8899 → 存储。
3. 回到 App 第 1 步 → 「安装根证书」→ Safari 打开 `http://IP:8899/__capture/ca.crt` → 允许下载描述文件。
4. 设置 → 通用 → VPN与设备管理 → 安装该描述文件。
5. 设置 → 通用 → 关于本机 → 证书信任设置 → 打开对该根证书的完全信任。
6. 首次连电脑 IP 时系统会弹「本地网络」权限，必须允许；误点拒绝就去 设置 → 隐私与安全性 → 本地网络 打开（Info.plist 已加 `NSLocalNetworkUsageDescription`）。
7. 回 App 点「检查授权状态」→ 通过后打开 iBuick 走生成钥匙流程。

**路径 B：不用电脑，手机抓包 App 导出 HAR**

Shadowrocket / Thor / Reqable / Stream 都能导出 HAR：

1. 在抓包 App 里选 iBuick，开始抓包 → 去 iBuick 生成数字钥匙 → 停止 → 导出 HAR。
2. 把 HAR 存到「文件」App，回到本 App 第 2 步 → 「导入抓包文件（HAR / JSON）」。
3. 前端会跑同一套解析（`www/capture-analyze.mjs`）：分阶段、接口地图、JWT、protobuf 字段号、钥匙候选，选中后直接加密存 Keychain，不需要电脑在线。

**证书钉扎怎么办**

- 已越狱：Frida 注入 `tools/capture/frida/ssl-pinning-bypass.js`（把 okhttp 那几段换成 iOS 的 `NSURLSession` / `SecTrustEvaluate` 版本），或用 SSL Kill Switch 3。
- 未越狱：只能走**没做钉扎的接口**，或直接用路径 B 让抓包 App 自己解（它有自己的 CA 与 MITM 引擎，部分工具能处理常见钉扎）。
- App 第 1 步会显示设备状态（越狱 / TrollStore），据此决定后面用哪种方式。

**其他说明**

- `installCa` 在 iOS 上等价于用 Safari 打开证书地址；`openSettings` 跳到本 App 设置页，用来检查本地网络权限。
- 钥匙存 Keychain（`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`），卸载即销毁；重装后登录中转网关会从保险箱自动恢复。
- TrollStore 或付费开发者账号理论上可以挂 Packet Tunnel 扩展拿到 App 内 VPN，但这需要单独的 target 与 entitlement 签名，当前工程默认不启用。

---

## 六、编译与分发

```powershell
npm run build:web        # 重新打 www/app.bundle.js（改了 www/digital-key.js 后必须跑）
npm run build:android    # 生成原生工程并同步资源（会自动复制 4 个 Java 文件 + 改 Manifest）
npm run cap:sync         # iOS：build:ios + cap sync + 注入 Swift 桥接
```

`tools/prepare-android.js` 自动完成：

- 复制 `DigitalKeyPlugin/DigitalKeyStore/BleKeyBridge/CaptureVpnService.java`
- 加 `FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_SPECIAL_USE`、`POST_NOTIFICATIONS`、蓝牙读写权限
- 加 `<queries>` 让 Android 11+ 能检测到 iBuick
- 声明 `CaptureVpnService`（`BIND_VPN_SERVICE` + `specialUse` 前台类型）

`tools/prepare-ios-capture.js` 把 Swift 桥接追加进 `AppDelegate.swift`；workflow 里已加 `ibuick` URL scheme 与蓝牙用途描述。

---

## 七、拦截即解析：协议逆向层

抓包只存报文没用，`tools/capture/protocol.js` 会把流量还原成结构，接口是：

```powershell
curl.exe http://127.0.0.1:8899/__capture/analysis
```

App 里第 2 步面板下方会直接渲染这几块：

| 模块 | 内容 | 判断依据 |
| --- | --- | --- |
| 调用链 `keyFlow` | 登录取 token → 拉车辆 → 数字钥匙签发，三段各自命中了哪些请求 | 按 URL/响应体关键词分阶段：`auth` / `vehicle` / `key` / `command` / `telemetry` |
| 接口地图 `endpoints` | 同 host + 路径模板聚合，数字/UUID/token 段归一成 `:id`，带方法、状态码、命中钥匙数 | 路径模板化后去重 |
| 加密/信封 `crypto.findings` | 字段里疑似 AES 密文、hex 密钥、签名、base64 套 JSON 的位置 | 字段名 + 值的长度/字符集 |
| JWT `crypto.jwt` | 解出 header.alg 与 claims 列表 | 三段式 base64url + JSON |
| protobuf `crypto.protobuf` | 二进制体或 base64 内嵌载荷的字段号/类型/嵌套结构 | varint + wire type 试探解析 |
| 提示 `hints` | 最可能的钥匙字段、是否被钉扎挡住、下一步该看哪条 | 综合上面几块 |

解析出来的字段要拿到具体值，看 `/__capture/entry?id=ID`，正文最多保留 32KB。

### 典型逆向路径

1. 先看 `endpoints` 里有没有 `*/key*` 路径——有，说明钥匙确实走 HTTPS，直接盯那条的响应。
2. 响应是 JWT / base64 套 JSON → 点开 `crypto.findings`，按其中的路径逐层解码。
3. 响应是二进制（`application/octet-stream`）→ 已自动试 protobuf，`crypto.protobuf[].fields` 就是字段号；拿字段号去 APK 里搜同名 model 类，或用 `protoc --decode_raw` 交叉验证。
4. 抓不到 key 路径 → 八成是证书钉扎，回头看第三节的 root/Frida 两条路。

---

## 八、APK 静态逆向：先知道对手怎么写的

动态抓不到时，先静态扫一遍安装包：

```powershell
adb shell pm path com.shanghaigm.android.ibuick     # 拿到 base.apk 路径
adb pull /data/app/.../base.apk iBuick.apk
npm run reverse:apk -- iBuick.apk                    # 报告写到 captures/reverse/
```

扫描器做的事（纯 Node，解 zip + 读 dex 字符串表 + 二进制 XML 字符串池）：

- **接口域名/完整 URL**：和动态抓包的 host 对账，确认没漏接口
- **数字钥匙符号**：`digitalKey` / `bleKey` / `keyMaterial` / `DigitalKeyManager` 之类类名、字段名
- **证书钉扎实现**：`okhttp3.CertificatePinner` / TrustKit / `network_security_config`，决定用哪种绕过姿势
- **BLE 128 位 UUID**：第 3 步连车时用来对照服务和特征
- **钥匙存储痕迹**：有没有 `AndroidKeyStore` / `EncryptedSharedPreferences`
- **加密算法符号**：`AES/GCM/NoPadding`、`SM4` 等

报告是 Markdown（`captures/reverse/*.md`），摘要会同步出现在 App 第 2 步面板底部（`/__capture/static`）。

---

## 九、接口速查（原生插件 `DigitalKey`）

| 方法 | 参数 | 说明 |
| --- | --- | --- |
| `startVpn` / `stopVpn` / `vpnStatus` | `{host, port}` | 本地拦截开关 |
| `installCa` | `{url}` | 打开证书下载 |
| `ibuickInstalled` / `openIbuick` | — | 检测并唤起 iBuick |
| `openAppSettings` | `{package}` | 跳到某 App 的设置页 |
| `saveKey` / `loadKey` / `clearKey` | `{payload}` | Keystore / Keychain 加密存取 |
| `bleScan` | `{durationMs}` | BLE 扫描 |
| `bleConnect` | `{address}` | GATT 连接，自动订阅 notify |
| `bleTranscript` | — | 读取握手/读写日志 |
| `bleWrite` | `{service, characteristic, hex}` | 重放一帧 |
| `bleDisconnect` / `bleClearTranscript` | — | 断开 / 清日志 |

---

## 十、怎么测试（从零到跑通）

### 1. 电脑上一条命令自测（不起手机、不装 iBuick）

```powershell
npm run test:capture
```

它会自动起三个服务（随机端口）并跑完 19 项检查：

- 抓包代理起来了吗
- HTTP 抓包（token / 车辆列表 / 数字钥匙签发 / 二进制 protobuf）
- **HTTPS 解密**：真的走 CONNECT + MITM，客户端用我们 CA 校验证书链
- 协议解析：阶段识别、JWT、protobuf 字段、钥匙命中 `bleKey`、调用链
- `/__capture/keys`、CSV 导出
- **HAR 离线解析**（App 里「导入抓包文件」同一份代码）
- 中转网关 + 保险箱保存/恢复

看到 `结果：19 通过 / 0 失败` 就说明链路本身没问题。

### 2. 打开网页手动点一遍

```powershell
npm run test:capture -- --keep
```

保留服务后会打印：

```
UI    : http://127.0.0.1:19000/
代理  : 127.0.0.1:8899
```

打开 UI → 我的 → 蓝牙数字钥匙：

1. 第 1 步填 `127.0.0.1` 和打印的代理端口 → 「检查授权状态」（浏览器没装 CA 只会过代理那一半，属正常）
2. 第 2 步点「重新抓取」→ 应看到模拟接口抓到的 `bleKey` 候选、调用链、接口地图、protobuf、JWT
3. 选一个候选 → 「保存选中的物料」（浏览器存 localStorage，手机上才是 Keychain）
4. 第 2 步「导入抓包文件」选 [test/fixtures/ibuick-mock.har](../test/fixtures/ibuick-mock.har) —— 这条路径完全不依赖代理

### 3. 在你的 IPA 上测（先不用车、不用官方 App）

1. 把 `test/fixtures/ibuick-mock.har` 通过 AirDrop / 文件 App / 微信传到手机
2. 打开 App → 我的 → 蓝牙数字钥匙 → 第 2 步「导入抓包文件（HAR / JSON）」
3. 预期：提示「已导入 3 条请求，命中 5 个候选」，列表里 `bleKey` 排第一（评分 7），点保存后「蓝牙数字钥匙」右上角变「已保存」
4. 成功后可以杀掉 App 重开，钥匙仍在（Keychain）；再登录中转网关会从保险箱恢复

### 4. 再上真机链路（有车 / 装了 iBuick）

- 路径 A：电脑 `npm run capture:proxy` → 手机 Wi-Fi 代理指到电脑 → 装 CA + 完全信任 + 允许本地网络 → 打开 iBuick 生成钥匙 → 回 App「重新抓取」
- 路径 B：Shadowrocket/Thor 抓 iBuick → 导出 HAR → App 导入
- 判定成功：`/__capture/analysis` 里出现 `key` 阶段的接口，`crypto` 里能解出 JWT / protobuf，候选列表里出现真实 `bleKey` / `keyMaterial`

### 常见“测试失败”其实不是失败

| 现象 | 说明 |
| --- | --- |
| 浏览器里「检查授权状态」只过一半 | 浏览器没装我们的 CA，代理通了但证书不受信，手机装完证书才是全通 |
| 保存后重开 App 钥匙没了（浏览器） | 浏览器用 localStorage，清缓存就没了；手机走 Keychain |
| `--keep` 打印的端口不是 8899 | 8899 被占用时自动换端口，UI 里按打印的填 |
| 导入 HAR 后没有候选 | 导出的不是「生成并激活密钥」那段流量，重抓一次 |

---

## 十一、不在同一个局域网怎么连

iPhone 的「Wi-Fi 代理」只能填 `主机:端口`，主机必须是**这台 iPhone 能路由到的地址**。所以只有两种思路：把两台设备弄进同一网段，或者把端口暴露到公网。

### A. 先想办法进同一网段（最省事，推荐）

| 做法 | 电脑侧 IP | iPhone 代理填 |
| --- | --- | --- |
| **iPhone 开个人热点，电脑连这个热点** | `ipconfig` 里的默认网关那网段，通常是 `172.20.10.2` | `172.20.10.2:8899` |
| **电脑开移动热点，iPhone 连电脑** | Windows「移动热点」默认 `192.168.137.1` | `192.168.137.1:8899` |
| 同一个家用路由器 | `ipconfig` 里的 IPv4，例如 `192.168.1.20` | `192.168.1.20:8899` |
| 公司/酒店 Wi-Fi | 同上 | 大概率被 **AP 隔离** 挡掉，换前两种 |

查电脑 IP：

```powershell
ipconfig | Select-String "IPv4"
# 或
Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' } | Select-Object IPAddress,InterfaceAlias
```

Windows 防火墙放行 8899（管理员 PowerShell）：

```powershell
New-NetFirewallRule -DisplayName "Buick Capture 8899" -Direction Inbound -Protocol TCP -LocalPort 8899 -Action Allow
```

> iPhone 开热点时，手机自己走蜂窝，但热点网段里的电脑（`172.20.10.x`）手机是能访问的，所以代理照样生效。反过来电脑热点更稳，因为电脑就是网关。

### B. 真的跨网：把端口暴露出去（必须开鉴权）

代理现在支持两层保护：

```powershell
# user:pass 给 HTTP 代理用（iOS 的代理配置里打开「鉴定」填这个）
# SECRET123 给抓包接口用（App 第 1 步的「访问令牌」）
npm run capture:proxy -- --auth user:pass --api-token SECRET123
```

- iPhone：Wi-Fi → 配置代理 → 手动 → 服务器/端口 → 打开「**鉴定**」→ 填 `user` / `pass`
- App：第 1 步「访问令牌」填 `SECRET123`，否则列表/解析会返回 401
- 根证书 `/__capture/ca.crt` 和探活 `/__capture/ping` 不需要令牌，方便先装证书

暴露方式：

| 方式 | 命令 / 做法 | iPhone 里填 |
| --- | --- | --- |
| 公网 VPS 直接跑 | 把项目拷到 VPS，`node tools/capture/proxy.js --auth … --api-token …`，安全组放行 8899 | `VPS_IP:8899` |
| frp | VPS 跑 `frps`，电脑跑 `frpc tcp` 把本地 8899 映射成 `VPS:7000` | `VPS_IP:7000` |
| ngrok（TCP） | `ngrok tcp 8899` → 给你 `x.tcp.ngrok.io:12345` | 那个域名 + 端口 |
| Cloudflare Tunnel | ❌ 不适用：它是 HTTPS 隧道，iOS 的 HTTP 代理是明文 CONNECT，不能填域名 443 | — |

⚠️ 明文 HTTP 代理相当于把你 App 的流量交给这个端口，公网暴露时务必：密码 + 令牌都设、只在自己抓包时开、抓完立刻 `Ctrl+C`。

### C. 手机只能用蜂窝（不在任何 Wi-Fi）

iOS 的系统代理只对 Wi-Fi 生效，蜂窝下没有代理设置。这种情况直接走**路径 B（本机抓包 App）**：Shadowrocket / Thor / Reqable 抓 iBuick → 导出 HAR → App 第 2 步导入，完全不需要电脑和同一网段。

### 典型报错对照

| 现象 | 原因 |
| --- | --- |
| iPhone 上 App 打不开网页 / 一直转圈 | 代理地址不通：不同网段、防火墙没放行、或 AP 隔离 |
| 代理连上但所有请求 407 | 代理开了 `--auth`，iOS 的「鉴定」没填或填错 |
| App 里 `需要访问令牌` / 401 | 代理开了 `--api-token`，App 第 1 步令牌没填 |
| 装完证书还是提示不受信任 | 描述文件装了但「证书信任设置」没打开完全信任 |
| 蜂窝下完全没有流量 | 系统代理不作用于蜂窝，改本机抓包 App |


