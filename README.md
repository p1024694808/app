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

## 二、安吉星车控：App 内直连

- 安卓版通过原生网络模块直接对接中国区安吉星（账号 / PIN 在「我的 → 安吉星账号与车控连接」里填一次），不再需要自建信号中转服务。
- 支持 `perm_token` 自动刷新 `access_token`、服务密码校验与 Cookie 持久化；指令走「下发 → 等待实车回执 → 同步车况并驱动 3D 车模动画」闭环。

---

## 三、蓝牙数字钥匙：Shizuku 自动读取 → 本机保存 → 蓝牙连车

「我的」页 **蓝牙数字钥匙** 卡片（详细说明见 [docs/digital-key.md](docs/digital-key.md)）：

1. **获取钥匙**：手机装好 Shizuku 并启动服务后，App 通过 Shizuku 借 adb 权限读取 iBuick 私有日志里的钥匙 JSON（`/sdcard/Android/data/com.buick/cache/log/sgm-log-*`），启动时静默完成，只需在 Shizuku 授权弹窗里点一次「允许」；
2. **保存**：钥匙只存本机（AndroidKeyStore 加密），不上传任何服务器；
3. **连接并完成**：扫描车辆、GATT 连接，完成认证与解锁 / 上锁；iBuick 的蓝牙权限可以关掉。

- 换机 / 清空钥匙：重新打开一次 iBuick 让钥匙下发到本机，App 启动时会自动再读一次
- iOS 版本暂未开放，卡片只显示「暂未开放」
