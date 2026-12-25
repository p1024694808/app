# CarPlay 壁纸免重启刷新对接说明

> 适用版本：`6.4.0` build `277`。本文件描述当前分支的真实实现状态，供后续接手的 AI 直接续做。build 273 增加了 loopback 扩展状态诊断；build 274 补上 iOS 27.3 的 class-7 `0x800000000`（bit 35）flag 回退；build 275 增加扩展读包/转发计数；build 276 增加 LaunchServices 容器路径回退；build 277 修复 pinless 配对与设置页配对码输入提示。
>
> 最新产物：`deliverables/BuickControl-6.4.0-unsigned.ipa`，6.4.0 build 277，GitHub run [51774570303](https://github.com/p1024694808/app/actions/runs/51774570303)，源码提交 `db69f016`。277 的关键验证点：`allows_pinless_pairing=false`（系统设置必须出现随机 6 位配对码输入框）、取消配对能关闭已 accept 的连接、通知/UI 明确“不在本 App 输入”。**真机验收仍未完成**：需要用户安装 277 后确认系统设置出现配对码输入框并完成配对，再验证 KAMUI 的 `lookups/lookupHits/tokens`、loopback 的 `扩展读包/转发`、AppService 刷新和写入后的自动刷新。
>
> **状态**：代码已实现并通过 GitHub Actions 的 Xcode 编译；真机的本机配对、RemotePairing 反射、CoreDevice 信号和旧系统兼容性仍需要逐项验收。不要把“编译通过”写成“真机刷新成功”。

## 1. 范围和约束

- 只保留原厂壁纸库 + DIY 图片两类素材；不接入激活、授权、语音、额外在线壁纸、购买、策略、更新检查等功能。
- 壁纸素材在服务端 `/root/buick-license/wallpaper` 动态读取，接口为 `GET /api/wallpapers/catalog` 与 `GET /api/wallpapers/<filename>`；新增文件后不需要编辑 JSON 或重启 Node。相关部署见 [服务器壁纸目录对接](CarPlay壁纸服务器目录.md)。
- 参考程序是 **CarPlayWallpaperStudio 1.9.84 b106**，不是 CarPlayMaker。CarPlayMaker 只作为 flag/参数旁证。
- 原厂图与 DIY 图必须使用同一套目标画布坐标；坐标约束和真机验收要求见 [CarPlay 壁纸插件对接](CarPlay壁纸插件对接.md) 第 2.6 节。实测记录文件为 [CarPlay 壁纸坐标实测](carplay-wallpaper-coordinates.md)。
- 不修改 Widget、数字钥匙、3D 车模和其它无关业务。

## 2. 当前文件

| 文件 | 作用 |
|---|---|
| `plugins/carplay-wallpaper/ios/CarPlayKamuiCore.m` | KAMUI/MCM 缓存访问；class-2 容器路径查询；class-7 沙盒 token；目标目录/备份由上层管理 |
| `plugins/carplay-wallpaper/ios/CarPlayWallpaperPlugin.swift` | Capacitor 插件；缓存目标、写入/恢复、坐标渲染、配对与刷新桥接 public 方法 |
| `tools/ios-refresh/CarPlayRefreshBridge.swift` | 注入 `AppDelegate.swift` 的本机配对、Bonjour、loopback VPN、RSD/AppService 刷新 |
| `tools/ios-refresh/idevice/` | `libidevice_ffi.a`、`idevice.h`、module map 和 MIT 许可文本 |
| `tools/ios-vpn/PacketTunnelProvider.swift` | 原 CaptureVPN 代理；新增 `mode=loopback` 的 CarPlay 反射 |
| `tools/prepare-ios-refresh.js` | 注入刷新桥接和 idevice，修改 Info.plist，写 Xcode 搜索/链接设置 |
| `tools/prepare-ios-vpn.js` | 准备 CaptureVPN extension target 并注入 loopback 模式 |
| `www/carplay-wallpaper.mjs` | 打开壁纸面板、读取缓存、写入/恢复、配对卡片、自动刷新 |
| `www/index.html` | 壁纸面板和“免重启刷新”卡片 |
| `www/ota.js` / `.github/workflows/build-ios-ipa.yml` | 版本与构建号（当前 `6.4.0` / `277`） |
| `deliverables/BuickControl-6.4.0-unsigned.ipa` | 最新交付 IPA；需要用户重签 |

原厂/DIY 素材、服务端目录、列表 API 和 UI 仍按现有实现；不要在本刷新链路里重新引入固定 23 张本地素材作为唯一来源。

## 3. KAMUI / MCM 缓存访问（271/272 重点）

### 3.1 之前的失败点

`screenshots by user (build 269)` 的诊断为：

```
未找到 CarPlayApp 的容器或系统壁纸缓存
(fastOK=0 fastItems=0 inodeRoots=6 candidates=1105 tokens=0 rejected=0 swapFail=0 ...)
```

`tokens=0` 不是缓存目录权限的普通错误。旧实现使用：

- App Group 的 `Library/Caches` 符号链接指向每个候选的 **容器根**；
- class-7 MCM 查询固定 `set_group_identifiers(groupId)`、part 3；
- 遍历 fsgetpath 才找 `com.apple.CarPlayApp` 容器。

在 iOS 27.3（Build 24C69）上，容器根目标的 class-7 查询能返回 result，但 `container_copy_sandbox_token` 为空；因此所有候选都失败，且从未把目标缩到缓存的 `Library/Caches` 或精确壁纸目录。

### 3.2 当前流程

`CarPlayKamuiCore.m` 现在的访问顺序：

1. 从自身 entitlements 解析真实 App Group；失败时回退到 Info.plist 的 `BuickWidgetAppGroup` 和 `group.com.buick.lacrosse3d.widget`。
2. **先做 MCM class-2 路径解析**（`CPKQueryContainerPath(2, identifier, 0, 0x900000000)`）：
   - `com.apple.CarPlayWallpaper`
   - `com.apple.CarPlayApp`（回退）
   - 使用 `container_query_set_identifiers`、`container_query_operation_set_flags(0x900000000)`、`part=0`、`container_object_get_path`；不要求复制 sandbox token。
   - **LaunchServices 回退**：MCM 路径查询没有返回时，通过 `LSApplicationWorkspace` 的 `allInstalledApplications`/`allApplications` 与 proxy 的 `dataContainerURL` 查找 `com.apple.CarPlayWallpaper` 容器；该路径只作为候选，权限仍由 class-7 token 验证。
3. 对解析出的 container 路径，按以下顺序申请 class-7 token（`CPKContainerCacheThroughEscape`）：
   - `container/Library/Caches/MappedImageCache/com.apple.CarPlayApp.wallpaper-images`（精确壁纸目录）
   - `container/Library/Caches`（bound container caches）
   - `container`（最后的兼容回退）
4. 每个目标先把 App Group 的 `Library/Caches` 换成指向目标的符号链接，再：
   - class-7、group identifier、part 3、flags `0x8000000000` 与 `0x8100000000`，再回退 `0x800000000`（bit 35，当前 worse_query/CarCanvas 与 App Group 代码路径使用）；
   - 追加无 group identifier 的 `set_identifiers` 回退（对应 Studio 的 `class7-symlink/group-omitted`）；
   - consume token 后必须能实际打开目标目录，否则释放 token 并继续下一个组合。
5. 只要 MCM class-2 或 LaunchServices 给出了容器路径，就优先使用它；若拿到容器但 class-7 仍拒绝，错误信息会带上诊断计数，并跳过 1105 个容器的 fsgetpath 扫描。只有两条路径解析都失败时才进行 inode 扫描。
6. 关闭时释放 token 并把 App Group 的 `Caches` 恢复为原目录。

诊断摘要新增字段：

```
lookups=<class-2查询次数> lookupHits=<得到路径次数>
```

如果新的报错中 `lookupHits=0`，说明 class-2 路径解析本身没有返回容器；如果 `lookupHits>0` 且 `tokens=0`，说明已经拿到路径但仍未拿到 class-7 token；如果 `tokens>0` 但最终仍失败，继续看目标路径与 `lastErr`。

### 3.3 坐标和写入

- `listTargets` 从目标 CPBitmap 读取实际画布宽高，返回 `canvasWidth`/`canvasHeight`、`coordinateOrigin=top-left`、`contentRect`、`scale`、`offsetX`、`offsetY`、`orientation`。
- **当前真实实现**在 `listTargets` 里把 `contentRect` 设为整个目标画布、`scale=1`、`offset=0`；`renderImageToTargetGeometry` 采用按目标宽高做 aspect-fill 居中，再应用可选 `scale`/`offsetX`/`offsetY`。它没有从 CPBitmap 元数据解析出经过真机验证的非全画布 `contentRect`。
- 这不等同于原厂壁纸的逐槽位实测坐标。需按 [CarPlay 壁纸坐标实测](carplay-wallpaper-coordinates.md) 用网格测试图和 CarPlay 真机逐槽位补测；在补测前不要把当前全画布默认值写成“已实测坐标”。

## 4. 本机配对

- 入口：插件 `startRefreshPairing` → `CarPlayRefreshBridge.startPairing()`。
- 先通过 `CPRLocalNetworkProbe` 用 `NWListener` + `NWBrowser` 触发/确认本地网络权限（`_stikpairprobe._tcp`）。
- 使用 `pairable_host_prepare` 和 `pairable_host_accept_fd`；App 自己发布 `_remotepairing-pairable-host._tcp` Bonjour 服务，TXT 数据来自 FFI。
- build 277 起 `pairable_host_prepare` 的 `allows_pinless_pairing` 固定传 `false`，强制走随机 setup PIN 流程（对齐 Studio）；传 `true` 会广告 pinless，iOS 27.3 设置可能不出现配对码输入页，但 host 仍显示码，导致“没地方输入”。
- 系统设置会要求输入 6 位配对码；这个码必须填在系统设置的配对输入框，不能在本 App 填。收到 PIN 后通知标题直接显示码，正文和 App 黄色提示框都会提醒不要点通知返回本 App；点通知返回后需从多任务切回设置输入完成。
- 同时使用静音音频保活，并发送配对 PIN 本地通知；WebView 在配对卡片中轮询 PIN。取消配对会同时 shutdown 已 accept 的配对连接（见 277 修复），避免设置配对页关闭后 worker 永久阻塞。
- 配对成功后把 record 写入 App 容器的 `Application Support/CarPlayRefresh/pairingFile.plist`；之后 `getRefreshStatus` 只按此文件存在判为 paired。
- `Info.plist` 注册的 Bonjour 服务名不带尾点：`_remotepairing-pairable-host._tcp`、`_remotepairing._tcp`、`_remotepairing-manual-pairing._tcp`、`_stikpairprobe._tcp`；代码里的 `NetService` type 仍保留尾点。
- 监听 socket 已改为非阻塞 accept 轮询，取消后不会卡住串行 `pairingQueue`；build 277 起取消还会 shutdown 已经接受的连接，即使系统配对页中途消失也能退出 worker 后重新配对。`pairingWorkerRunning` 会回传 UI，配对期间禁用写入/刷新。
- 配对成功后 UI 显示“重新配对”；配对文件仍存在时也可重新配对，新的成功配对会覆盖旧 record。

## 5. loopback 隧道

- 复用现有 `CaptureVPN.appex`；`protocolConfiguration["mode"]="loopback"` 时进入本地刷新分支。
- 接口：本机 `10.7.1.1/32`，目标路由 `10.7.0.1/32`，排除默认路由。
- WiFi IP 通过 `getifaddrs` 取 `en0`/`en*` IPv4；无 WiFi 时由 extension 返回可见错误。
- 数据包 NAT：
  - App 发出 `10.7.1.1 → 10.7.0.1`：改写成 `10.7.0.1 → WiFi IP`；
  - WiFi IP 回应 `WiFi IP → 10.7.0.1`：改写成 `10.7.0.1 → 10.7.1.1`；
  - 重新计算 IPv4/TCP/UDP 校验和。
- RemotePairing 端口在主 App 侧通过 `NWBrowser("_remotepairing._tcp")` + `NWConnection` 解析，优先 loopback interface，fallback 为 49152；不再把 49152 写死在 `tunnel_create_rppairing`。
- **未完成**：Studio 额外有蜂窝/接口门控（快捷指令暂停蜂窝）和更细的 flow/fallback 处理；当前版本只有 WiFi 必需和简单 NAT。如果报告在 `connect: Operation Timeout` 阶段失败，下一步应检查：
  - 反射目标是否确为当前 WiFi IP；
  - 端口是否解析正确；
  - WiFi+蜂窝并存是否需要暂停蜂窝；
  - extension 是否真的进入了 loopback 模式。
- build 273 起，CaptureVPN 会把状态写到 App Group UserDefaults 的 `CarPlayLoopbackStatusV1`（`state=starting/ready/error/stopped`、`wifiIP`、`error`、`timestamp`）；主 App 在 VPN 超时或 RemotePairing 连接失败时会把 `扩展=... 扩展WiFi=... 状态年龄=...s` 附在错误末尾。`扩展状态=未上报` 表示扩展没有进入 loopback，或扩展版本没有该诊断。build 275 起还带 `readBatches`、`packetsSeen`、`writtenPackets`，主 App 会显示 `扩展读包=... 扩展转发=...`；读包为 0 表示扩展没看到隧道流量，转发为 0 表示没有匹配 10.7.0.1 流向的包。

## 6. RSD / CoreDevice 刷新

1. `tunnel_create_rppairing` 使用解析出的端口和配对 record。
2. `app_service_connect_rsd` 连接 AppService。
3. `app_service_list_processes` 查找
   `/Applications/CarPlayWallpaper.app/CarPlayWallpaper`。
4. 向唯一进程发送 `SIGTERM`；等待后再次枚举；如果旧 PID 仍在则发 `SIGKILL` 并再次枚举。
5. 进程枚举失败、信号 FFI 报错都不再当作成功；只有重新枚举成功且旧 PID 消失才算刷新动作完成。之后最多等 1.5 秒看新进程是否出现。
6. App 的成功消息会区分“新进程已出现”与“旧进程已退出，系统尚未重建”。

当前没有执行 DDI 挂载或 DeveloperService 校验；Studio 参考实现带有这些逻辑。StikDebug 的 process list/send signal 本身只建 tunnel，不显式挂 DDI。真机若在 AppService 连接阶段报错，应补 DDI/DeveloperService 检查，不要用“已刷新”掩盖。

## 7. 插件 public 方法和前端行为

Capacitor 插件方法：

```text
getCapabilities
listTargets
applyWallpaper
restoreTarget
getRefreshStatus
startRefreshPairing
cancelRefreshPairing
openRefreshSettings
refreshCarPlay
```

- `getCapabilities` 当前返回 `requiresRestart: false`、`refreshPaired`。
- 插件内部把 `refreshCarPlay` 放在串行 operationQueue；桥接内 `AppService/list/signal` 都在后台队列。
- 写入/恢复成功后先刷新本地缓存，再在 `paired && connected` 时自动调用 `refreshCarPlay`；未配对时提示完成一次本机配对，未连接 CarPlay 时提示连接后手动刷新。
- KarPlay 卡片支持“本机配对/重新配对”“打开系统设置”“取消配对”“刷新 CarPlay”“重新读取缓存”。
- 写入、恢复、刷新、配对共用互斥；配对 worker 或刷新未结束时会禁用冲突按钮。
- 状态轮询有 in-flight 去重；配对 PIN 通过通知和卡片显示，通知权限被拒时需切回 App。
- `needsRestart`/`requiresRestart` 在既有 API 中保留为兼容字段，但当前刷新路径不再依赖重启。

## 8. 构建和交付

- 分支：`codex/ios-6.3.50`
- 版本：`6.4.0`；当前构建号：`277`（由 `macos-latest` runner 构建；GitHub 的 `macos-15-intel`/`macos-15` 当时排队较久，workflow 已支持 `workflow_dispatch` 选择 runner，默认 `macos-latest`）
- 触发：推送到该分支会触发 `.github/workflows/build-ios-ipa.yml`；runner 当前为 `macos-15-intel`。
- 流水线：
  1. `npm run build:ios`（把 `www` 复制到 `dist/web`，用 `www/app.bundle.js`）
  2. `npx cap sync ios`
  3. 注入地图/数字钥匙/Widget/CaptureVPN/CarPlay 插件/刷新桥
  4. `tools/prepare-ios-refresh.js`：`idevice` 模块搜索路径、`OTHER_LDFLAGS`、Info.plist 权限、AppDelegate 注入
  5. xcodebuild 构建 unsigned IPA，并给 App/扩展写 entitlements
- 本地不要运行 `npm run build:ios` 时若 `dist/web` 被锁，仍可用 `npm run build:web` 更新 `www/app.bundle.js`；CI 会重新生成 `dist/web`。
- 构建产物输出 `deliverables/BuickControl-6.4.0-unsigned.ipa` 前需要验证 `CFBundleShortVersionString=6.4.0`、`CFBundleVersion=277` 和 Info.plist 的 Bonjour 键。

## 9. 真机验收清单（尚未全部完成）

- [ ] 本机配对：系统设置里能看到 `BuickControl`，输入配对码后 `paired=true`。
- [ ] class-2 路径解析：诊断里 `lookups>0`、`lookupHits>0`。
- [ ] class-7 授权：目标缓存目录能列出 `CARWallpaper*-Dark/Light-N.cpbitmap`，不再 `tokens=0`。
- [ ] 连接 CarPlay 后目标列表显示；原厂和 DIY 写入后图像正确。
- [ ] 写入/恢复后自动刷新，不需要重启 App 或关机；手动“刷新 CarPlay”同理。
- [ ] 失败时错误能指出是 VPN/连接/进程/证书/权限中的哪一层。
- [ ] 旧系统（iOS <17）安装/启动兼容性：idevice 预编译对象的最低 SDK 标记为 iOS 17.0，而主包最低版本仍为 iOS 13；需要确认低系统设备是否还能启动，必要时重编库或提高最低版本。
- [ ] WiFi+蜂窝并存、纯蜂窝、无 WiFi、断开 CarPlay、配对记录失效等场景。
- [ ] 逐槽位坐标网格测试，并写入 [CarPlay 壁纸坐标实测](carplay-wallpaper-coordinates.md)。

## 10. 已知风险和下一步

1. **class-7 token 仍可能被 27.3 进一步限制**。若 `lookupHits>0` 但 `tokens=0`，对照 Studio 的 `class7-symlink/group-omitted`、`class7_exact_wallpaper_then_bound_caches` 以及 `own_entitled_group_cache` 证据继续分析；不要把失败当缓存路径问题。
2. **RemotePairing 隧道**。当前是自写 NAT，没有 Studio 的完整 flow/fallback/interface gate。若仍 `Operation Timeout`，先在 extension 里加可观测状态（mode、WiFi IP、port、反射计数），再决定是否重写 flow 跟踪或加入蜂窝门控。
3. **DDI/DeveloperService**。AppService 是否需要挂载 DDI 尚未真机确认；如果连接失败，补充 DDI 资源/挂载步骤后再重试，不要改回“重启生效”。
4. **旧系统兼容**。`libidevice_ffi.a` 的 Mach-O 最低系统版本为 iOS 17.0，主包仍标记 iOS 13.0；链接器会有新版本警告，低系统设备可能出现启动问题。
5. **坐标**。当前列表 geometry 为全画布默认值，真实每槽位坐标尚未完成网格验收。

## 11. 参考

- 原壁纸工坊分析：[CarPlayWallpaperStudio-1.9.84-逆向分析](../builds/ipa_analysis/CarPlayWallpaperStudio-1.9.84-逆向分析.md)
- StikDebug 参考仓：`builds/research/StikDebug`
- KAMUI 公开仓：`builds/research/murk-sus_kamui-escape`
- idevice 许可：`tools/ios-refresh/idevice/LICENSE.txt`
