# 蓝牙数字钥匙（安卓）

「我的」页的 **蓝牙数字钥匙** 卡片。钥匙只存在本机，不经过任何服务器。

## 流程

1. **取钥匙**：App 启动时静默调用 `prepareKeySilently()` → `importKeyViaShizuku(false)` → 插件 `dkImportIbuickLogShizuku`，通过 Shizuku 借 adb 权限读 iBuick 私有日志
   `/sdcard/Android/data/com.buick/cache/log/sgm-log-*`，解析出 `deStr`（csk / vk / vkId / calibration）、`cardAuthParam`、`duidHex`。
   - 没装 Shizuku → 卡片显示「去安装 Shizuku」；没授权 → 弹 Shizuku 授权窗，点一次「允许」即可。
   - 日志里还没有钥匙 → 显示分步引导（打开 iBuick → 数字钥匙页生成一次 → 回到本 App），App 每 30 秒自动再读一次。
   - 已经生成过钥匙（`buick.dk.hadkey=1`）→ 引导保留，但提示「已获取过钥匙，无需重新生成」。
2. **保存**：`applyImportedMaterial()` → 插件 `dkSecureSet`，AES-GCM 加密，密钥在 AndroidKeyStore，密文在 App 私有 SharedPreferences。运行期只在内存里（`materialCache`）。
3. **连接认证**（`connectAndAuth()`）：BLE 连车 → 0208 前导 → 车端 GET DATA → 推导会话密钥 k2 → 应答 8080 挑战 → s2 校验 → 私钥尾 → 会话建立。每次连接 k2 都由「车随机 + 手机随机」重新推导，断开即失效。
4. **控车**（`rke()`）：0204 请求 → 车端 token → 0203 下发 → 0303 结果；成功后计数器 atc +1 并保存。认证成功但车端不回应挑战时，会把 atc 自动 +1 重试（本次启动最多 3 次）。

## 自动模式（三个开关，默认全关）

- 自动连接：链路通时每 2 秒巡检；链路断时持续扫描（每轮最长 20 秒，扫到信号 ≥ -80 dBm 的车立即连接），人走到车旁基本 1 秒内开始连接，不会因为 30 秒周期罚站。
- 靠近自动解锁：连接认证成功后自动下发解锁（依赖自动连接，打开时自动把自动连接也打开）。
- 离开自动落锁：连续 3 次读到信号 ≤ -85 dBm 视为离开 → 自动落锁并断开，转为持续扫描。

## 用户能看到的日志

「车控联动指令记录」只记连接成功 / 失败及原因（`authLog()` → 插件 `bleLog`），不展示原始报文。

## 代码位置

| 文件 | 作用 |
| --- | --- |
| `www/digital-key.js` | 卡片 UI、状态机、认证与控车流程 |
| `www/icce-codec.mjs` / `www/icce-auth.mjs` | ICCE 帧格式、k2 推导、加解密 |
| `tools/android/DigitalKeyPlugin.java` | Capacitor 插件入口（Shizuku 读钥匙、Keystore 存储、BLE） |
| `tools/android/ShizukuLogReader.java` | 主进程代理：把请求转发到 `:android_interconnect` 进程 |
| `tools/android/ShizukuBridgeService.java` | `:android_interconnect` 进程的桥接 Service（Messenger，MSG 1-5） |
| `tools/android/ShizukuLogCore.java` | Shizuku 状态 / 权限 / UserService 绑定，分片拉取 |
| `tools/android/LogService.java` | 跑在 Shizuku 进程里，shell 扫描日志并只回传钥匙相关行（96KB 分片） |
| `tools/android/aidl/.../ILogService.aidl` | UserService 接口 |

ShizukuProvider 必须声明在 `:android_interconnect` 进程且 `multiprocess="false"`（库强校验），主进程拿不到 binder，所以需要桥接 Service。

## 构建

```powershell
npm run build:android:hypercar
```

iOS 版本暂未开放，卡片只显示「暂未开放」。

## 已清理的逆向物料（2026-12-15）

以下只用于逆向安卓版 iBuick，协议结论已固化在 `www/icce-auth.mjs`，日常开发用不到，已删除：
`iBuick.apk`、`_device_dump/`（APK 拆包 / jadx / 内存 dump / 明密文对照）、`captures/`、`captures-logs/`、`_max_import/`、`_tools/`、`tools/capture|reverse|xposed|tunnel/`。

需要时重新获取：iBuick APK 可从手机 `adb shell pm path com.buick` 导出；钥匙物料由 App 自己通过 Shizuku 从 iBuick 日志读取，不需要手工备份。
iOS 对接需要的是 iOS 版 iBuick 的 ipa 与 iOS 蓝牙（CoreBluetooth），与上述安卓物料无关。
