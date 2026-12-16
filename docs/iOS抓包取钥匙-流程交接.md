# iOS 抓包取钥匙 · 流程与现状交接

> 给接手的 AI：目标、现状、每个文件干什么、已经验证了什么、还没验证什么、下一步怎么做。
> 工程 `C:\Users\asus\Desktop\buick-3d-ios`，GitHub `p1024694808/app`（main），CI 自动出未签名 IPA（全能签安装）。

---

## 1. 要解决的问题

安卓端拿钥匙是 Shizuku 直接读 iBuick 本地日志文件，不走网络。iOS 沙盒读不到别的 App 的文件，唯一出路：iBuick 自己会把日志上传到服务器（`fileservice.apps.sgmlink.com/file/part/upload`），上传包里包含完整钥匙物料（vk / csk / vkid / guid / vin）。我们要在手机上把这个上传包截下来。

约束：
- 用户没有开发者账号，用全能签共享证书签名安装（已验证带 Network Extension 权限）。
- 不能让用户改 Wi-Fi 代理、不能装电脑证书、不能 root。
- iBuick 主接口（`vcvv.apps.sgmlink.com` 等）有 SSL Pinning，一解密就「数据获取失败」；只有 `fileservice.apps.sgmlink.com` 没有 pinning，可以解密。

## 2. 方案架构（App 内置 VPN 扩展）

```
iBuick ──(系统代理：仅 sgmlink / sgmsonline / onstar / buick 域名)──▶ 127.0.0.1:8899
                                                                      │
                                              CaptureVPN.appex 里的本地代理
                                              ├─ host == fileservice → 用内置 leaf 证书做 TLS 接管（MITM），
                                              │     解析 HTTP，把 /file/part/upload 请求体落盘
                                              └─ 其他域名 → 盲隧道透传（不解密，只记域名）

主 App（DigitalKeyPlugin）
  ├─ 开关 VPN（NETunnelProviderManager）
  ├─ 下载 CA：VPN 开着时打开 http://127.0.0.1:8899/ca.crt
  ├─ captureImportKey：从 127.0.0.1:8899/captures/<name> 下载抓包文件 → 流式 gzip 解压 → 正则提取钥匙
  ├─ captureSelfTest：自己走一次代理访问 fileservice，验证代理与证书
  └─ uploadDiag：把 vpn.log + 最近抓包发到远程服务器
```

**必须先做的事（用户侧）**：开启 VPN → 下载证书 → 设置里安装描述文件 → 证书信任设置里打开「Buick Capture CA」完全信任。没信任的话，iBuick 对 fileservice 的 TLS 握手会失败，什么都抓不到。

## 3. 文件清单

| 文件 | 作用 |
|---|---|
| `tools/ios-vpn/PacketTunnelProvider.swift` | VPN 扩展主体：代理设置、8899 监听、MITM、盲隧道、CA 下载、诊断日志 |
| `tools/ios-vpn/assets/ca.crt` `ca.der` `leaf.p12` | 内置根 CA（CN=Buick Capture CA）和 fileservice 叶证书（p12 密码 `buick`） |
| `tools/prepare-ios-vpn.js` | CI 里把扩展 target 注入 Xcode 工程（pbxproj）、拷资源、写 entitlements（含 App Group） |
| `tools/DigitalKeyBridge.swift` | 主 App 的 Capacitor 插件（注入到 AppDelegate.swift）：VPN 控制、证书下载、抓包导入、自检、远程上传、BLE |
| `tools/prepare-ios-capture.js` | 把上面的 Swift 注入 AppDelegate |
| `www/digital-key.js` | 前端：iOS 三步引导 + 第 4 步「自检并上传诊断」；导入失败自动上传 |
| `www/index.html` | `#dkIosNotice` 内的 iOS 向导 UI |
| `tools/diag-server/server.js` | 部署在阿里云的诊断收集服务（8787 端口） |
| `.github/workflows/build-ios-ipa.yml` | CI：`IOS_VERSION` / `IOS_BUILD` 在这里改 |

当前版本：**2.1.7 / build 129**。产物 `dist/BuickControl-2.1.7-unsigned.ipa`。

## 4. 已经验证的事实

- 全能签可以安装带 Network Extension 的扩展，VPN 能开（用户反馈「VPN 已开启 扩展已启动」）。
- 主 App 能访问 127.0.0.1:8899（诊断日志里有 App 自己的 GET 请求），说明扩展里的监听是活的。
- iBuick 在 Wi-Fi 代理（PAC）模式下**会**走代理上传日志：用电脑代理抓到过 9.8MB 的上传包，解压后有完整钥匙物料（`C:\Users\asus\Desktop\ibuick_upload_post_activation.log` 第 295790-295803 行）。
- 旧版诊断日志里 **没有任何 `CONNECT`**，即 VPN 开启期间 iBuick 的流量没进过代理。

## 5. 还没验证 / 可能的故障点

1. **用户手机上一直没装上新版**：最后一张截图日志里还有 `HTTP GET /diag` 刷屏行，这只存在于 build ≤123，124 起已删。说明跑的还是旧扩展进程。处理：关 VPN → 删 App → 重启手机 → 装新版。验证标准：新日志里不能出现 `HTTP GET /diag`。
2. **代理没套到 iBuick**：build ≤123 用 PAC（`autoProxyConfigurationEnabled`），iOS 可能没把 PAC 应用到别的 App；124 起改为手动代理 + `matchDomains`，尚未在真机验证是否生效。
3. **证书没信任**：日志会出现 `client TLS handshake failed status=…`。处理：重新走证书安装步骤。
4. **iBuick 复用了旧连接**：开 VPN 前已经连着 fileservice 的长连接不会改道。处理：开 VPN 后彻底退出 iBuick 再打开。
5. **激活时不上传**：iKey 激活 / 扫描不一定触发上传，iBuick 只在「意见反馈 → 提交日志」时确定上传。上传的日志是历史快照，所以只要当天激活过，提交一次日志就能把钥匙带出来。
6. **iOS 日志里没有 `cardAuthParam / duid`**：这是拿到钥匙之后的下一个坎，见第 8 节。

## 6. 诊断怎么读

App 里点「自检并上传诊断」后，状态栏或服务器上的 `diag-*.json` 里：

| 现象 | 含义 | 下一步 |
|---|---|---|
| 自检 HTTP 4xx/5xx | 代理 + 证书都正常（能连到上游拿到响应） | 问题在 iBuick 没上传，去 iBuick 提交日志 |
| 自检有 error（证书相关） | CA 没安装/没信任 | 重做证书步骤 |
| 自检无响应 + 日志无 `CONNECT fileservice` | 代理没生效 | 检查 VPN 是否真的在跑新版扩展；检查 `matchDomains` |
| 日志有 `CONNECT xxx.sgmlink.com:443` 但无 fileservice | iBuick 在联网，只是没上传 | 让用户在 iBuick 提交日志 |
| 日志有 `CONNECT fileservice…` + `HTTP POST /file/part/upload` + `saved upload …` | 抓到了 | 点「从抓包导入钥匙」 |

## 7. 远程诊断服务器

`tools/diag-server/server.js` 部署到阿里云 `47.97.90.134:8787`（已内置到 App，可用 `uploadDiag({server})` 覆盖）。接口：
- `POST /diag`：诊断 JSON（版本、vpn.log 全文、抓包文件列表、自检结果）
- `POST /capture?name=`：原始抓包二进制
- `GET /diag/list`、`GET /diag/file/<name>`、`GET /diag/text/<name>`

拿到 `capture-*.bin` 后：找 `1f 8b 08` 的 gzip 头，解压，搜「添加钥匙」，下面几行就是 `vkid / vk / csk / guid / vin`。

## 8. 拿到钥匙之后

- iOS 日志里的物料字段：`vkid`、`vk`(512 hex)、`csk`(64 hex)、`guid`、`vin`、`validTime`、`consistentParameter`(16 字节)。
- **没有** `cardAuthParam`(30 字节) 和 `duid`。ICCE 握手第 3 步 `ar = SHA256(9F31 1E <CardAuthParam> …)` 必须有它。
- 安卓的构造方式：`FFFFFFFF + guid(12 ASCII) + duid[1:]`。可验证方向：安卓日志里的 `duidHex` 对应的 `duid`，是否就是 iBuick 请求头里的 `deviceId/uuId`（iOS 日志里是 `CAF6EBD39E274CAA996C930FF420C197`）。如果是，iOS 可以用同样方式拼出来。
- 另外 iOS SDK 的 Auth 帧是 66 字节，安卓 JS 实现是 59 字节，真机连车时需要核对。
- ICCE 协议与引擎循环是纯 JS（`www/icce-auth.mjs`、`www/digital-key.js`），iOS 可直接复用；`loadMaterial()` 已放宽为 iOS 不强制要求 `cardAuthParam`。

## 9. 建议的下一步

1. 让用户把阿里云诊断服务跑起来（放行 8787）。
2. 用户装 129（删旧版 + 重启手机），开 VPN，点「自检并上传诊断」。
3. 从服务器拉 `diag-*.json`，按第 6 节的表定位。
4. 若代理正常但没上传：让用户在 iBuick「意见反馈 → 提交日志」，再点一次「从抓包导入钥匙」。
5. 导入成功后，回到第 8 节解决 `cardAuthParam`，再真车验证握手。

## 10. 构建与发布

- 改版本：`.github/workflows/build-ios-ipa.yml` 顶部 `IOS_VERSION` / `IOS_BUILD`，push main 自动构建。
- 查询构建：GitHub API `actions/runs?per_page=3`，token 用 `git credential fill` 取（不要写进文件）。
- 构建失败的日志：`actions/jobs/<id>/logs`，搜 `error:`。
