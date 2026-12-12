# 全新一代君越 3D 车控 iOS App（未签名 `.ipa` 自动打包 + 安吉星信号中转指南）

> **工程目录**：`C:\Users\asus\Desktop\buick-3d-ios\`  
> **适用对象**：拥有 **万能签 / 轻松签 / 巨魔（TrollStore）** 的 iPhone 用户，在 Windows 电脑上通过 GitHub Actions 免费云端 macOS 一键编译未签名 `.ipa`。

---

## 一、如何用 GitHub Actions 云端自动出未签名 `.ipa`（给万能签用）

Windows 本机没有 macOS + Xcode 无法编译 iOS ARM64 可执行程序；本工程已内置 `.github/workflows/build-ios-ipa.yml`，只需 3 步就能免费在云端 macOS 编出真 `.ipa`：

1. 在 GitHub 新建一个仓库（**私有仓库 Private 也可以**，如 `buick-3d-ios`）。
2. 在 `C:\Users\asus\Desktop\buick-3d-ios\` 目录打开终端，推送代码：
   ```bash
   git init
   git add .
   git commit -m "init buick 3d ios app"
   git branch -M main
   git remote add origin https://github.com/<你的用户名>/buick-3d-ios.git
   git push -u origin main
   ```
3. 打开 GitHub 仓库的 **Actions** → **Build Unsigned iOS IPA**。推送主分支会触发 macOS 上的 Xcode 编译，也可以手动运行。完成后，从 **Artifacts** 下载 `BuickControl-1.2.3-unsigned-ipa`。
4. 解压后导入 `BuickControl-1.2.3-unsigned.ipa`，签名后安装。

本地可运行 `npm run build:ios` 生成 iOS 发布资源 `dist/web`，运行 `npm run cap:sync` 可重新构建并同步资源。发布包内的 JS 已压缩，离线车模也随包分发。安吉星账号配置请在安装后通过 App 内导入，发布包不会打入 `www/onstar-config.json`。

发布 OTA 热更新前也请运行 `npm run build:ios`，并在热更新工具中使用 `dist/web`，以便分发同一份压缩脚本。

安卓使用 JDK 17 和 Android SDK 34。先运行 `npm run build:android` 生成原生工程并同步同一份发布资源，再在 `android` 目录用 Gradle 执行 `assembleRelease`，最后使用既有签名密钥签名 APK。Release 构建启用 R8，方便安装覆盖的前提是 APK 签名与旧版本一致。

---

## 二、关于「本机安吉星自动获取」与「信号中转控车」说明

### 1. 为什么无法直接自动读取本机已登录的安吉星 App？
- 苹果 iOS 强制开启 **App 沙盒与 Keychain 隔离机制**，第三方自签 App（含万能签）在系统层面**无权读取**已安装的官方安吉星 / 爱别克 App 的本地登录 Cookie、Token 或 Keychain 数据。
- 因此我们在「我的 → 安吉星账号与车控连接」里把配置做到了最简：
  - **自动探测局域网网关**：留空网关地址时自动探测同局域网 `:19000` 端口；
  - **一键粘贴导入**：复制 VIN 或 JSON 配置后点「粘贴导入」自动识别填入；
  - **内置获取指引**：每项参数点开“不知道怎么获取？”都有明确位置提示。

### 2. 开源安吉星项目对照与 3 种中转驱动
- 本工程的 `gateway/` 目录已内置零依赖 Node.js 信号中转服务（监听 `19000` 端口），并已融合开源项目 **[`w-sguang/ha-onstar-china`](https://github.com/w-sguang/ha-onstar-china)**（MIT 协议）的中国区安吉星协议，App 严格遵循 **「下发指令 → 等待实车回执 → 同步车况并驱动 3D 车模动画」** 闭环：
  1. **`onstar_china`（中国区安吉星直连 · 内置 `ha-onstar-china` 协议，推荐）**：
     - 直接对接上汽通用中国区安吉星（`https://api.shanghaionstar.com`），无需自建第三方上游服务；
     - 支持 `perm_token` 自动刷新 `access_token`、服务密码（PIN）校验与 Cookie 持久化（防 `E7011`）、云端网关冷启动自动续连；
     - 支持实车指令：**上锁车门、解锁车门、远程启动、取消启动、闪灯鸣笛、取消闪灯鸣笛、获取实时车辆位置（含 GCJ-02→WGS-84 坐标转换与地图跳转）、读取快照车况与唤醒车机刷新实时车况**；
     - 凭据获取：用 Stream / Thor / Reqable / Charles 抓一次微信「安吉星」小程序重新登录请求，搜 `perm_token` 复制整段登录响应 JSON，在 App「我的 → 切至安吉星中转 → 粘贴导入」即可自动填入 `username`（`idpUserId`）与 `perm_token`，再填 17 位 VIN（可选自动识别）与 6 位服务密码 PIN 即可连接。
     - 可选服务端默认环境变量：`ONSTAR_CN_USERNAME`、`ONSTAR_CN_PERM_TOKEN`、`ONSTAR_CN_VIN`、`ONSTAR_CN_PIN`。
  2. **`demo`（中转闭环测试，内置即用）**：模拟真实车联网 900ms 延迟与状态回执，立刻验证「登录 → 发指令 → 等回执 → 3D 车模联动」全链路。
  3. **`onstarjs`（开源 `samrum/OnStarJS` / `onstarjs2`）**：已按开源库接口封装好 `gateway/drivers/onstarjsDriver.js`（仅支持北美 GM 安吉星账号）。

---

## 三、本机立即启动信号中转测试

```powershell
cd C:\Users\asus\Desktop\buick-3d-ios
node gateway/server.js
```

启动后打开 `http://127.0.0.1:18999/`（或手机同 Wi-Fi 打开 `http://172.16.20.195:18999/`）：
1. 切到底部 **「我的」** → 点 **「切至：安吉星中转」**；
2. 选 `中转闭环测试`，输入任意演示账号密码点 **「登录并连接中转服务」**；
3. 回到 **「爱车」或「安吉星」** 点击任意车控按钮，即可体验真实「下发指令 → 等待安吉星回执 → 收到成功后再驱动 3D 车模」的完整联动！

---

## 四、蓝牙数字钥匙：本地拦截 → 抓取 → 保存 → 重装恢复

「我的」页新增 **蓝牙数字钥匙** 卡片，三步接入（详细说明见 [docs/digital-key.md](docs/digital-key.md)）：

1. **获取官方授权**：开启本地拦截（Android VpnService 把系统 HTTP(S) 代理指到电脑上的抓包代理）、安装并信任根证书、打开 iBuick 登录「爱车」；
2. **生成并激活密钥**：在 iBuick 里生成钥匙后返回，向导从抓到的报文里挑出 `bleKey / keyMaterial / token` 等候选，确认后加密存进 AndroidKeyStore / iOS Keychain；
3. **连接并完成**：关掉 iBuick 蓝牙权限，扫描车辆、GATT 连接，实时记录服务/特征与握手帧，完成验证。

```powershell
npm run capture:proxy     # 电脑端抓包代理（0.0.0.0:8899，自签 CA + 钥匙识别 + REST 接口）
npm run gateway           # 账号保险箱：登录后钥匙加密同步，重装重登即可恢复
npm run reverse:apk -- iBuick.apk   # APK 静态逆向：接口域名/钥匙符号/钉扎/BLE UUID
```

抓到的流量不会只存着：`/__capture/analysis` 会把报文还原成「登录取 token → 拉车辆 → 数字钥匙签发」的调用链、接口地图、JWT claims、protobuf 字段号与加密信封位置，App 第 2 步面板直接渲染。

- 证书钉扎绕不过时：`tools/capture/frida/ssl-pinning-bypass.js`
- 钥匙只在内存/本地库生成时：`tools/capture/frida/dump-digital-key.js`
- 换机或没有网关账号：向导内「导出备份 / 导入备份」一个 JSON 文件
- iOS（自签 IPA 没有 Network Extension）：用电脑 Wi-Fi 代理，或用 Shadowrocket/Thor 导出 HAR 在第 2 步「导入抓包文件」离线解析
