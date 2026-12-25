# CarPlay 原厂壁纸 + DIY 插件 Implementation Plan / 对接文档

> **2026-12-25 build 277 状态更新：** 当前分支已经实现本机配对、内建 loopback 隧道、idevice/RSD/CoreDevice 刷新以及 KAMUI 的 MCM class-2/class-7 缓存访问修改，免重启刷新不再是“未实施的 Phase 2”；build 273 加入 loopback 扩展状态诊断，274 补上 iOS 27.3 class-7 `0x800000000` flag 回退，275 增加读包/转发计数，276 增加 LaunchServices 容器路径回退，277 修复 pinless 配对流程。下文保留的 Phase 1、`requiresRestart:true`、“重启生效”和“不申请 VPN/本地网络/通知权限”等句子属于历史计划，不再代表当前构建；最新实现、诊断字段和真机验收清单见 [CarPlay 免重启刷新对接](CarPlay免重启刷新对接.md)，逐槽位坐标记录见 [CarPlay 壁纸坐标实测](carplay-wallpaper-coordinates.md)。云端 Xcode 编译已通过，真机流程（尤其是 iOS 27.3 的 class-7 token、RemotePairing 反射和 CoreDevice AppService）仍以待用户测试结果为准。
>
> **2026-12-25 最新变更（优先于下文固定素材描述）：** 壁纸已经改为服务器目录 `/root/buick-license/wallpaper` 动态扫描，接口为 `GET /api/wallpapers/catalog` 与 `GET /api/wallpapers/<文件名>`；客户端优先读取服务端目录，服务器不可达时才回退本地 23 张预览。下文关于固定 23 张本地素材、`getFactoryLibrary`、`WallpaperCatalog.json` 打包的要求以 [服务器壁纸目录对接](CarPlay壁纸服务器目录.md) 为准。原生 KAMUI 缓存写入链路现状见该文档末尾与本次实现说明。
>
> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 若当前执行环境没有这些 sub-skill，按本文件任务顺序逐项实施并保留每项验证结果。
>
> **执行者目标：** 把本项目的 CarPlay 壁纸功能收敛成一个独立的 iOS Capacitor 原生插件，只保留“原厂壁纸库 + DIY 图片”两种素材来源，以及“读取系统壁纸缓存、替换、备份、恢复”的实际壁纸操作。授权校验、策略、语音、其它壁纸、在线目录、购买、更新、作者页面全部去掉。
>
> **项目背景：** `C:\Users\asus\Desktop\buick-3d-ios`，Capacitor 6 + Three.js + WebView；仓库当前没有 `ios/` 源码目录，iOS 工程由 GitHub Actions 在 macOS 上通过 `npx cap add ios` 临时生成。
>
> **本文件性质：** 对接计划，不是已完成实现。当前步骤没有修改业务源码，也没有创建插件代码。
>
> **当前日期：** 2026-12-25

---

## 0. 先固定范围和术语

### 0.1 “原厂壁纸”的精确定义（重要）

本文件按原 IPA 内的产品术语执行，避免和 CarPlay 系统缓存混淆：

| 术语 | 本文件定义 | 来源/位置 |
|---|---|---|
| **原厂壁纸** | 原 App“别克原厂壁纸库”中的 **12 个主题、23 张壁纸** | 原 App 的 `WallpaperCatalog.json`（以及 `WallpaperLibrary.plist` 副本） |
| **系统壁纸 / 目标** | CarPlay 当前系统壁纸缓存 `CARWallpaper*-Dark/Light-N.cpbitmap`；它们是替换槽位，不是素材库 | CarPlayApp 数据容器下的 `Library/Caches/MappedImageCache/com.apple.CarPlayApp.wallpaper-images` |
| **DIY 壁纸** | 用户从相册/文件选择的图片 | 宿主 App 通过 JS/native 传入，不上传、不进入原厂壁纸库 |
| **CarPlay 壁纸坐标（几何对齐）** | 目标壁纸在 CarPlay 画布内的像素坐标系：画布尺寸、内容矩形、原点、缩放、偏移、旋转方向等；原厂库图与 DIY 图必须共用同一套坐标映射，使写入结果与原厂壁纸对齐成一个整体 | 从目标 CPBitmap 元数据、CarPlay 会话/显示信息和原 App 对齐规则中提取；不是普通居中裁剪 |

原厂壁纸库确认结果（来自 `WallpaperCatalog.json`）：

| 主题 | 张数 | 主题 | 张数 |
|---|---:|---|---:|
| 星球 | 2 | 足球 | 2 |
| 秋天 | 2 | 鸭子 | 2 |
| 过年 | 2 | 蝴蝶 | 2 |
| 美人鱼 | 2 | 小羊 | 2 |
| 海岛 | 2 | 城堡 | 1 |
| 星际人物 | 2 | 月影霓虹 | 2 |
| **合计** | **12 个主题 / 23 张** | | |

用户可操作的核心流程必须保持完整：

1. 选择一个当前 CarPlay 系统壁纸槽位（目标）。
2. 从“原厂壁纸（12 主题 / 23 张）”或“我的图片（DIY）”选择素材。
3. 把所选素材写入选中的系统壁纸槽位；写入前备份原槽位。
4. 支持恢复该槽位的原厂系统壁纸。
5. 第一版写入后重启 iPhone 生效；免重启刷新是单独的可选 Phase 2。

### 0.2 本次必须保留

- 读取/定位 CarPlay 系统壁纸缓存。
- 列出系统壁纸槽位及其预览。
- 列出原厂壁纸库 12 主题 / 23 张及预览。
- **CarPlay 壁纸坐标/几何对齐**：读取并保留目标壁纸的画布、内容矩形、缩放、偏移、方向等坐标；原厂库图和 DIY 图都按同一套坐标写入，确保与原厂壁纸作为一个整体对齐。
- DIY 图片选择、按目标坐标缩放/裁剪、CPBitmap 转换。
- 备份原槽位、替换、回读校验、恢复。
- iOS 27 运行门槛检查、App Group 检查、错误提示。
- 本地离线运行；无运行期网络请求。
- Capacitor JS API 和宿主 Web UI 的最小集成。
- KAMUI 的 MIT 许可文件与实现来源说明。

### 0.3 本次明确排除

以下内容全部不要去原 IPA 里搬：

- 激活、试用、激活码、设备绑定、`ActivationConfig.plist`、`DeviceBindings.plist`；
- App policy、版本策略、购买页、价格目录、支付；
- 启动语音、配对自己/提示音、`StartupVoice`、F5-TTS、任何音频资源；
- 除上述 12 主题 / 23 张以外的壁纸主题、在线壁纸、推荐壁纸、壁纸搜索、下载目录；
- 作者页、抖音链接、二维码、更新检查、IPA 下载与重签提示；
- 原 App 的其它 UI 页面/功能；
- **免重启刷新链路**（NetworkExtension / LocalTunnel / Developer Mode / DDI / CoreDevice appService / App Intents / Shortcuts 自动化）。本文件默认交付 Phase 1，替换后由用户重启 iPhone 生效；需要免重启时另开 Phase 2。
- 运行期的 `/v1/app-policy`、`/v1/wallpapers/catalog`、`/v1/releases/*`、`/purchase` 等任何作者服务器请求。

### 0.4 约束和团队规则

- **不要创建 git commit 或 push**，除非用户明确要求。
- 不修改与 CarPlay 壁纸无关的现有功能，不重构现有 `CaptureVPN`、Widget、数字钥匙、3D 车模。
- 原有 Android 行为保持不变；插件在 Android/低版本 iOS 上返回 `unsupported`，不拖垮 Web 页面。
- 不整包嵌入原 IPA；原 IPA 是独立 UIKit 应用，不是可链接库。用逆向结论 + 公开组件重新实现。
- KAMUI 使用 MIT 许可；保留 `KAMUI-LICENSE.txt` 和版权说明。
- 原厂壁纸素材从原 App 参考清单复用；其素材使用权由用户确认。不要新增素材来源不明的壁纸。
- 代码注释/字符串/UI 保持中文，标识符/日志可用英文。

---

## 1. 必读资料和当前环境事实

### 1.1 必读文件

执行者开始前先读：

1. [完整逆向报告](<../builds/ipa_analysis/CarPlayWallpaperStudio-1.9.84-逆向分析.md>)
2. [ObjC 类与方法表](<../builds/ipa_analysis/objc_classes.json>)
3. [原壁纸目录 JSON](<../builds/ipa_carplay_wallpaper/Payload/CarPlayWallpaperStudio.app/WallpaperCatalog.json>)
4. [逆向提取的字符串](<../builds/ipa_analysis/main_strings.txt>)
5. 当前项目配置：`package.json`、`capacitor.config.json`、`.github/workflows/build-ios-ipa.yml`、`tools/prepare-ios-widget.js`、`tools/prepare-ios-vpn.js`
6. 本地 KAMUI 源码：`builds/research/murk-sus_kamui-escape/kamui-escape-main/`

### 1.2 当前仓库宿主事实

- `package.json` 的关键配置：
  - `@capacitor/core` 版本 6.1.2；`three` 0.170.0。
  - scripts：`build:web`、`build:ios`、`build:android`、`cap:sync`。
  - Web 源码在 `www/`，然后由 esbuild 打包到 `dist/web`。
- `capacitor.config.json`：
  - `appId: com.buick.lacrosse3d`
  - `appName: 别克Control`
  - `webDir: dist/web`
  - iOS `iosScheme: capacitor`。
- **顶层没有 `ios/` 目录**。现有 iOS 工程由 `.github/workflows/build-ios-ipa.yml` 生成：
  - `npm ci`
  - `npm run build:ios`
  - `npx cap add ios`
  - `npx cap sync ios`
  - 注入 `tools/prepare-ios-map.js`、`tools/prepare-ios-capture.js`
  - CocoaPods install（存在 Podfile 时）
  - 修改 Info.plist
  - 注入 Widget、CaptureVPN 扩展
  - xcodebuild 构建 unsigned Release IPA
- 生成工程的主 App 使用 `ios/App/App/BuickWidget.entitlements` 对应的 entitlements，已包含：
  - App Group `group.com.buick.lacrosse3d.widget`
  - `com.apple.developer.networking.networkextension`（packet-tunnel-provider，来自 CaptureVPN 注入流程）
- `prepare-ios-widget.js` 会为主 App 写入 App Group entitlement；App Group 也可由 CI 环境变量 `BUICK_WIDGET_APP_GROUP` 指定。插件必须运行时读取实际的 App Group，不要硬编码原 IPA 的 `group.99af8ef77ba707e2.1` 或 `group.fd6a7f2d959b5bf6.1`。
- 现有分发链路是 unsigned IPA，随后由用户用 WanNengQian / ESign / TrollStore 等重签；CI 会 ad-hoc 注入 entitlements。**App Group 是 Phase 1 的必要条件，重签时必须保留。**
- 现有 CI 运行环境为 `macos-15-intel`。iOS 27 需要的 Xcode/SDK 版本须在执行前确认；原 IPA 使用 Xcode 工具构建版本 `27B52`。如果 runner 的 Xcode 不支持 iOS 27，更新 runner/Xcode 选择后再构建。
- 当前仓库没有现成的插件目录；本次建议新建本地 Capacitor 插件包，不要直接在 `www/` 里伪装原生功能。

### 1.3 iOS 设备与构建前置

- 目标测试设备：iOS 27 真机、已连接 CarPlay 或可生成系统壁纸缓存的车机。
- 构建机器：macOS + Xcode（建议 27B52 或与目标 iOS 27 兼容的 Xcode）+ CocoaPods。
- 当前工作区为 Windows，设备编译/运行测试须在 macOS CI 或个人 Mac 上完成。
- 需要一个能保留 App Group 的签名。用户当前流程是 unsigned IPA + 重签；执行者至少需要产出 unsigned IPA 并说明签名验证方式。
- 如果主机环境没有真实 iPhone/CarPlay，完成编译和静态/单元测试后，必须将真机测试项列为未验证，不要虚报通过。

---

## 2. 逆向结论：实现时必须依赖的事实

### 2.1 目标缓存路径和命名

```text
CarPlayApp 数据容器内：
Library/Caches/MappedImageCache/com.apple.CarPlayApp.wallpaper-images

目标文件正则：
^CARWallpaper[A-Za-z0-9]+-(Dark|Light)-[0-9]+\.cpbitmap$
```

- 文件名中的 `Dark` / `Light` 对应当前外观；末尾是索引。
- 原 App 使用 `MappedImageCache` 子目录；不要只按早期社区路径 `Library/Caches/com.apple.CarPlayApp/wallpaper-images` 写死。
- 原 App 备份/临时名称可见：`baseline.cpbitmap`、`before.cpbitmap`、`target.cpbitmap`、`wallpaper.cpbitmap`。插件可以沿用类似命名，也可使用自己的备份目录；必须保证失败可回滚。
- 原 App 使用私有 CPBitmap 接口：
  - `CPBitmapCreateImagesFromData`
  - `writeToCPBitmapFile:flags:`
  - 这些接口可从 UIKit/私有 CoreGraphics 相关符号获取；实际调用方式在 iOS 27 上先做最小验证。不要假设旧 iOS 16 的 CPBitmap 布局可直接套用 iOS 27。
- 原 App 把 `CPBitmap` 写回该目录，用来替换 CarPlayApp 读取的缓存。社区研究指出存在经典 CPBitmap（BGRA 像素 + bplist 元数据尾部）和 iOS 26+ 的 AAPL/ASTC 容器两种形态；实现应以目标文件为模板并做真机回读验证。

### 2.2 KAMUI 容器访问

- 原 App 内置 KAMUI / BQTool 逃逸逻辑。关键证据：
  - `SecTaskCopyValueForEntitlement`
  - `container_query_*` / `container_copy_sandbox_token`
  - `sandbox_extension_consume` / `sandbox_extension_release`
  - `bqtool.log`、`Caches.bqtool`
  - 诊断键 `class7_exact_wallpaper_then_bound_caches`、`group_restoration_verified`
- 机制：App Group 的 `Library/Caches` 符号链接替换，触发 `containermanagerd` 的 class-7 容器查询，取得 CarPlayApp 容器沙盒令牌；获得读取/写入权限后恢复 App Group 结构。
- 注意：
  - 它不是 root/内核 exploit；本机 App 需要真实的 App Group entitlement。
  - 需要恢复被改动的 App Group；原 KAMUI 有 `Caches.bqtool` 崩溃恢复机制，插件集成后必须在正常退出、异常、写入失败时都尝试恢复。
  - 不要把插件的备份文件放在**这个被替换/占用的 App Group `Library/Caches`** 中；备份应放在宿主 App 自己的 Application Support 或 App Group 的 Application Support 等不受 symlink 交换影响的位置。
  - 只查询和访问 `com.apple.CarPlayApp` 的目标目录，不要扩展成原 KAMUI 的文件浏览器。
- KAMUI 公开仓库的 BQCore/BQEscape 是参考实现；其 MIT 许可必须保留。原 App 里仅提取需要的逃逸/容器查询部分，不搬它的完整 UI、MobileGestalt、PosterBoard 工具。

### 2.3 系统版本、签名与权限

- 原 App 运行期有“需要 iOS 27 或更高版本”的提示。插件能力检查以 iOS 27 为准；低版本返回 `unsupported_ios`。
- 现有主 App 已有 App Group，Phase 1 不需要新增 Network Extension、VPN、本地网络、通知权限。
- 进行中或已有扩展（CaptureVPN、Widget）不要被插件修改；插件是主 App 内代码，不需要新 .appex。
- KAMUI 适用版本受 Apple 更新影响；原项目公开说明覆盖 iOS 26.x / 27.0.1–27.2。真机失败时返回明确错误和诊断信息。
- 原 App 的签名/描述文件检查、授权检查、激活码、策略检查全部不要实现。唯一需要保留的“权限检查”是运行能力检查：iOS 版本、App Group、KAMUI 成功、目标缓存存在。

### 2.4 原厂壁纸库和素材来源

- 目录：`WallpaperCatalog.json`，12 主题 / 23 张。
- 这些原厂壁纸的**预览图**在 IPA 内的 `WallpaperPreviews/`；**完整图不在 IPA 内**，原 App 运行时从媒体服务器下载。
- 完整图 URL 模式（`full.path`）：

```text
http://192.144.174.20/v1/wallpapers/files/<sha256>.<ext>
```

- 23 张完整图合计 **63,146,688 字节**（约 60.2 MiB）；大小、SHA-256 都在 catalog 的 `full` 字段中。
- 这些完整图只在**开发准备阶段**获取一次，最终插件应本地打包，运行期不访问作者服务器。若原媒体服务器抓取失败或缺少文件，需用户提供完整素材包；不要用预览图冒充完整图，也不要拿其它来源的壁纸替代。
- 原厂壁纸素材使用权由用户确认；插件只复用用户要求保留的 23 张。
- 不加入目录中不存在的主题；不加入在线目录、推荐、搜索、作者打包的其它壁纸。

### 2.5 原 App 中没有、也不应引入的能力

- 激活/试用/策略/购买/更新/作者；
- 启动语音与音频；
- 开发者模式刷新链路（Phase 2 可选）；
- 在线壁纸目录；
- 原 App 的其它 UI、全容器文件浏览器、MobileGestalt/PosterBoard 工具。

### 2.6 CarPlay 壁纸坐标与整体对齐（本次新增范围）

这一节把“CarPlay 壁纸应用的坐标”列为强制范围。目的是：原厂壁纸库和 DIY 图片写入后，在 CarPlay 画布中保持同一套位置、比例、裁剪和方向，视觉上跟原厂壁纸是一个整体，而不是每次由插件重新猜一个居中裁剪切进去。

#### 2.6.0 原软件里的实际实现（重要）

原 IPA 没有独立保存一张“CarPlay 壁纸坐标表”，也没有供外部调用的坐标/图层 API。它的实际做法是**整张缓存替换**：

- 通过 KAMUI 找到 CarPlayApp 容器下的 `Library/Caches/MappedImageCache/com.apple.CarPlayApp.wallpaper-images`；
- 读取/处理目标 `CARWallpaper...-Dark/Light-N.cpbitmap`，使用 CPBitmap 私有接口读取图片、生成新的 CPBitmap；
- 把原厂壁纸库或 DIY 图处理后的结果写回同一个目标文件，刷新或重启后由 CarPlay 自己读取并渲染；
- CarPlay 的图标、状态栏、小组件等系统 UI 由系统画在壁纸上方，原软件不负责绘制这些 UI 元素。

因此，“跟原厂壁纸相当于一个整体”在原 IPA 里主要来自**继承目标 CPBitmap 的输出画布/元数据、写回原有槽位**，而不是软件保存了应用图标、组件或叠加层的坐标。软件里可见的 `previewRatio`、`previewMinimum`、`StudioArtworkImageView.artworkRect` 属于界面预览/裁切，不要直接当作 CarPlay 目标画布坐标。

由此得到两条实现约束：

- 普通“原厂图/DIY 替换”可以沿用目标文件自身的几何信息；不需要从 IPA 里找不存在的“坐标常量”。
- 如果产品要的是“保留原厂底图，再把 DIY 元素按坐标叠上去”或“按 CarPlay 主屏应用图标/组件坐标做整体设计”，原 IPA 没有现成实现；必须按 2.6.1/2.6.2 在插件里新增坐标采集和可选的图层合成，IPA 里也没有可直接复制的坐标常量。

#### 2.6.1 坐标的定义

本计划里的“CarPlay 壁纸坐标”指**目标壁纸在 CarPlay 输出画布内的几何坐标**，至少包括：

| 坐标项 | 含义 | 示例/说明 |
|---|---|---|
| `canvasWidth` / `canvasHeight` | 目标 CPBitmap 的输出画布尺寸（像素） | 以目标文件解码结果为准，不用素材自身尺寸代替 |
| `coordinateOrigin` | 坐标系原点 | 统一采用左上角原点；像素单位 |
| `contentRect` | 素材内容在输出画布中的矩形区域（x/y/width/height） | 裁剪、留边、居中/偏移都在这里体现 |
| `scaleX` / `scaleY` | 素材到输出画布的缩放 | 如果两者不同，必须保留真实值，不要强行改成等比 |
| `offsetX` / `offsetY` | 相对原点的平移 | 与内容矩形一致；用于对齐原厂构图 |
| `rotationDegrees` | 方向/旋转 | 通常为 0；如果目标元数据有方向，按元数据保留 |
| `sourceAspectRatio` | 源素材宽高比 | UI 预览和裁切计算使用 |
| `appearance` / `fileName` | 所属外观与缓存槽位 | 与 `CARWallpaperBlue-Dark-14.cpbitmap` 等缓存槽位对应 |
| `layerOrder` / `alpha`（需要时） | 若产品要求“原厂底图 + DIY 叠加层” | 当前默认是单张成品图；出现叠加层需求时必须记录层级与透明度，不要只保留最终合成图而丢失坐标 |
| `safeArea` / `overlayRects`（可选） | CarPlay 主屏状态栏、Dock、应用图标/小组件等 UI 安全区或覆盖层矩形 | 如果产品要求壁纸与 CarPlay 主屏 UI 共同设计，作为设计/预览坐标记录；CarPlay 自身的 UI 布局保持系统行为 |

**坐标来源优先级：**

1. 目标 CPBitmap 中已保存的尺寸/方向/元数据（以及可读出的几何字段）；
2. 原 App 在写入时实际使用的目标对齐规则或坐标表（若能在代码/资源中确认）；
3. CarPlay 会话/显示信息中的画布与显示几何；
4. 真机 CarPlay 截图/显示实测结果。

> 静态逆向时尚未发现原 App 公开的“坐标表”常量；原 App UI 里的 `artworkRect`、`previewRatio`、`artworkRatio` 不要直接当作 CarPlay 目标画布坐标。执行者必须在真机读取真实目标并经用户确认后，把每个目标的坐标记录到 `docs/carplay-wallpaper-coordinates.md`（新文件）。不要把估出来的中心裁剪写死成“坐标”。

#### 2.6.2 实现规则

- **同一坐标，两类素材**：原厂壁纸库与 DIY 图片必须共用目标目标的同一套 `WallpaperGeometry`；不要给 DIY 单独换一个“居中裁剪”算法，也不要给原厂图换一个不同的缩放规则。
- **原始画布保留**：输出 CPBitmap 的宽高必须与目标一致；不要把源图尺寸直接写回去，也不要用 23 张原厂图各自不同的分辨率作为目标画布。
- **坐标优先于裁剪**：先计算目标坐标映射，再进行裁剪/缩放；默认的居中裁剪只适用于确实没有坐标信息的占位逻辑，真机验收前必须替换为实测坐标。
- **元数据保留**：替换文件时保留目标 CPBitmap 的元数据尾/几何字段；如果这些字段与坐标有关，按字节兼容方式保留，不要只保留像素。
- **变化即失效**：CarPlay 更新、外观切换或系统重新生成缓存后，目标文件名、画布或坐标可能变化；每次操作重新读取目标几何，缓存的坐标不要一直沿用。
- **备份带坐标**：备份时同时保存目标几何快照；恢复时校验当前目标是否仍是同一坐标/槽位，避免把旧图恢复到已改变的槽位。
- **坐标对外可见**：`listSystemTargets` 返回目标的 `geometry`，UI 预览必须按同一 `geometry` 绘制，避免预览看起来正常、实际 CarPlay 上错位。
- **叠加层规则**：如果需求实际是“保留原厂壁纸底图，再把 DIY 元素按指定坐标叠上去”，按 `layerOrder` / `alpha` / `overlayRects` 记录并合成；直接把 DIY 图整张覆盖并不等于实现叠加融合。没有这项明确需求时，按单张成品图处理，不要擅自增加编辑器。

#### 2.6.3 坐标验收（必须真机）

1. 用一张带明显网格、四角标记、中心十字和坐标文字的测试图。
2. 对每个目标槽位执行一次替换；重启 iPhone 后拍摄 CarPlay 画面。
3. 四角、中心、边缘与目标画布坐标逐一比对；任何偏移、拉伸、方向错误都算验收失败。
4. 用同一张 DIY 图和一张原厂库图分别替换同一目标，确认二者都使用同一坐标映射；切换来源后构图位置保持一致。
5. 如果涉及 CarPlay 主屏 UI 安全区/图标坐标，把对应 `overlayRects` 叠加到预览上复核；实际 CarPlay 的 UI 仍由系统绘制，插件不修改它。
6. 将实测坐标、目标文件名、iOS 版本、车机型号/分辨率写入 `docs/carplay-wallpaper-coordinates.md`。

---

## 3. 目标架构

### 3.1 总体数据流

```text
宿主 Web UI
  ├─ 选择“原厂壁纸”或“DIY 图片”
  ├─ 显示系统壁纸槽位（Dark/Light + 文件名/预览）
  └─ 点击替换/恢复
        ↓ Capacitor JS bridge
CarPlayWallpaperPlugin (Swift, CAPPlugin)
        ↓
CarPlayWallpaperService (Swift)
  ├─ Capabilities gate（iOS 27 / App Group / KAMUI / 目标目录）
  ├─ FactoryLibrary（本地 12 主题 / 23 张完整图与预览）
  ├─ KamuiContainerAccess（MIT KAMUI 逃逸 → CarPlayApp 容器）
  ├─ CarPlayCacheStore（目标文件枚举、坐标/预览读取、备份、原子替换、恢复）
  └─ CPBitmapCodec（按目标坐标几何缩放/裁剪素材，编码回目标格式）
        ↓
CarPlay 系统壁纸缓存（只改选定槽位）
```

### 3.2 建议的插件包结构

在仓库新建本地插件包：

```text
plugins/carplay-wallpaper/
  package.json
  README.md
  LICENSE-KAMUI.txt                  # 或沿用 KAMUI-LICENSE.txt，保留 MIT 文本
  src/
    index.js                         # registerPlugin('CarPlayWallpaper')；ESM/普通 JS 均可
    definitions.d.ts                 # 对外类型（给 UI/执行者参考）
  ios/
    CarPlayWallpaper.podspec
    Plugin/
      CarPlayWallpaperPlugin.swift    # Capacitor 桥接层
      CarPlayWallpaperPlugin.m       # 如 Capacitor 6 需要 ObjC 注册宏
      CarPlayWallpaperService.swift   # 业务编排
      CarPlayCapabilities.swift      # 能力检查/错误
      FactoryLibrary.swift           # 元数据、资源定位
      CarPlayCacheStore.swift        # 目标列表、备份、替换、恢复
      CPBitmapCodec.swift            # 图片编解码/缩放裁剪
      Kamui/
        KamuiBridge.h                # 需要时使用 ObjC 暴露
        KamuiBridge.m
        BQCore.h / BQCore.m          # 只放需要的 KAMUI 逃逸源码；其它文件按依赖最小化引入
      Resources/
        FactoryLibrary/
          WallpaperCatalog.json      # 仅 12 主题/23 张，改写为本地资源路径
          full/<23 张原图>
          preview/<23 张预览>
        KAMUI-LICENSE.txt
```

> 说明：包名、个别文件名可合理调整，但第 4 节的 API 和范围必须保持稳定。不要把插件实现塞进现有 `www/app.js` 里。

### 3.3 宿主集成方式

- 推荐把插件作为本地 npm 依赖接入：

```json
{
  "dependencies": {
    "@capacitor/core": "^6.1.2",
    "@buick/carplay-wallpaper": "file:plugins/carplay-wallpaper"
  }
}
```

- 更新 `package-lock.json`（用 `npm install --package-lock-only` 或正常 `npm install`；是否提交由用户决定）。
- 运行 `npm run build:ios`，执行 `npx cap add ios`、`npx cap sync ios`，确认 Capacitor 把插件 iOS 源码/资源加入生成工程。
- 如果 CI 生成工程的 Capacitor 自动插件发现不稳定，增加一个类似 `tools/prepare-ios-carplay.js` 的确定性注入脚本：
  - 参考现有 `tools/prepare-ios-capture.js`、`tools/prepare-ios-vpn.js` 和 `tools/ios-pbxproj.js` 的 PBX 操作方式；
  - 将 Swift/ObjC 源文件和资源加入主 App target；
  - 只加主 App 源文件，不创建新的 App Extension。
- 这一步不要修改 `ios/App/App/BuickWidget.entitlements` 的 App Group（已经满足 Phase 1 需求）；如果使用 CI 环境变量改 App Group，插件运行时读取它。
- Xcode 构建脚本继续使用现有 workflow 的 unsigned 构建逻辑。完成后检查生成的 IPA 中：
  - 有插件资源和 23 张原厂壁纸；
  - 有 KAMUI 许可文件；
  - 无 `ActivationConfig.plist`、无启动语音、无额外壁纸目录；
  - 主 App entitlement 仍含 App Group。

---

## 4. 插件 API 契约

### 4.1 JS 导入

```js
import { registerPlugin } from '@capacitor/core';

export const CarPlayWallpaper = registerPlugin('CarPlayWallpaper');
```

原有 Web 应用用 esbuild 打包；插件 JS 入口可被 `www/app.js` 引入。TypeScript 类型可放在 `definitions.d.ts` 或 JSDoc 中，不要求引入新的构建工具。

### 4.2 方法定义

```ts
interface Capabilities {
  supported: boolean;
  iosVersion: string;
  reason: string | null;             // unsupported_ios / app_group_missing / kamui_unavailable / target_missing
  appGroup: string | null;
  kamuiAvailable: boolean;
  targetDirectoryAvailable: boolean;
  carPlayConnected: boolean | null;
  carPlayAppearance: 'dark' | 'light' | null;
  requiresRestart: boolean;          // Phase 1 固定 true
}

interface FactoryWallpaper {
  id: string;                        // 唯一 ID，建议用原 catalog 的 resource_id/file
  themeId: string;
  themeTitle: string;
  title: string;
  mode: 'day' | 'night';
  width: number;
  height: number;
  previewDataUrl: string;            // 本地预览图 data URL
}

interface FactoryTheme {
  id: string;
  title: string;
  items: FactoryWallpaper[];
}

interface WallpaperGeometry {
  coordinateOrigin: 'top-left';      // 像素坐标，左上角原点
  canvasWidth: number;               // 目标 CPBitmap 输出画布宽
  canvasHeight: number;              // 目标 CPBitmap 输出画布高
  contentRect: { x: number; y: number; width: number; height: number };
  scale: { x: number; y: number };   // 素材到画布的缩放；保留真实值
  offset: { x: number; y: number };  // 相对原点的平移
  rotationDegrees: number;           // 按目标元数据保留
  sourceAspectRatio: number | null;  // 用于 UI 预览和裁切
  safeArea?: { x: number; y: number; width: number; height: number };
  overlayRects?: Array<{ id: string; x: number; y: number; width: number; height: number }>;
}

interface SystemTarget {
  id: string;                        // 就是缓存文件名；校验后才可使用
  fileName: string;
  appearance: 'dark' | 'light';
  index: number;
  width: number | null;
  height: number | null;
  geometry: WallpaperGeometry;       // 目标画布坐标/对齐关系；缺失时返回 geometry_unavailable
  previewDataUrl: string;            // 由当前缓存按同一几何解码生成，列表用缩略图
  backupAvailable: boolean;
}

interface ApplyResult {
  ok: boolean;
  targetId: string;
  targetFileName: string;
  backupId: string;
  usedGeometry: WallpaperGeometry;   // 本次实际使用的坐标快照
  needsRestart: boolean;             // Phase 1: true
}

interface RestoreResult {
  ok: boolean;
  targetId: string;
  targetFileName: string;
  restoredFromBackupId: string;
}

interface ApiError {
  code:
    | 'unsupported_ios'
    | 'app_group_missing'
    | 'kamui_unavailable'
    | 'target_missing'
    | 'invalid_target'
    | 'target_changed'
    | 'invalid_image'
    | 'asset_missing'
    | 'encode_failed'
    | 'geometry_unavailable'
    | 'coordinate_changed'
    | 'write_failed'
    | 'backup_missing'
    | 'verify_failed'
    | 'cleanup_failed';
  message: string;
}

interface CarPlayWallpaperPlugin {
  getCapabilities(): Promise<Capabilities>;
  getFactoryLibrary(): Promise<{ themes: FactoryTheme[]; totalItems: number }>;
  listSystemTargets(): Promise<{ targets: SystemTarget[] }>;
  replaceWithFactory(options: { targetId: string; factoryId: string }): Promise<ApplyResult>;
  replaceWithDiy(options: { targetId: string; dataUrl: string; fileName?: string }): Promise<ApplyResult>;
  restoreTarget(options: { targetId: string }): Promise<RestoreResult>;
}
```

### 4.3 方法语义

- `getCapabilities`
  - 做运行时系统版本检查、App Group 检查、KAMUI 可用性检查、目标目录检查；
  - 可以只做只读探测，不产生写操作。
- `getFactoryLibrary`
  - 只读本地资源，返回 12 主题 / 23 张，顺序与 `WallpaperCatalog.json` 一致；
  - 预览必须来自本地资源，不请求网络；
  - 不返回任何额外壁纸。
- `listSystemTargets`
  - 仅列出目标目录中符合 `^CARWallpaper[A-Za-z0-9]+-(Dark|Light)-[0-9]+\.cpbitmap$` 正则的 CPBitmap 文件；
  - 为每个目标读取/解析 `WallpaperGeometry`；坐标缺失时该目标返回 `geometry_unavailable` 或由 UI 明确标记，不把默认居中裁剪当成实测坐标；
  - 预览按同一坐标几何生成，供 UI 与真实 CarPlay 位置对照；
  - 读取失败单个文件时不要让整个列表失败（跳过并记录/标记）；
  - 如果目标目录不存在，返回空列表，并在 capabilities 中给出 `target_missing` 或由 UI 提示“请先在 CarPlay 系统壁纸中确认已生成缓存”。
  - `carPlayConnected` / `carPlayAppearance` 可以为 null；它们不是写入的必要条件。
- `replaceWithFactory`
  - 只接受已列举的 `targetId` 和本地原厂库中的 `factoryId`；
  - 使用目标的 `WallpaperGeometry`；对目标做备份、生成 CPBitmap、原子替换、回读校验；
  - 返回 `usedGeometry` 与 `needsRestart: true`。
- `replaceWithDiy`
  - 只接受已列举的 `targetId`；`dataUrl` 需通过图片格式/大小校验；
  - 使用与 factory **完全相同**的 `WallpaperGeometry` 和编码流程；
  - 不把图片写入原厂壁纸库、不持久化上传。
- `restoreTarget`
  - 使用该目标最近一次备份恢复；备份缺失返回 `backup_missing`；
  - 恢复后回读验证；是否要求目标文件仍存在由实现决定，但必须避免误写其它文件。
- **Phase 1 的 API 不含 `refresh()`**。不要把“需要重启”包装成自动刷新；Phase 2 单独定义。

### 4.4 错误/安全要求

- 所有接收的 `targetId` 必须再次用文件名正则和目标目录枚举校验，不接受路径分隔符、`..`、任意绝对路径、跨目录访问。
- `dataUrl` 必须限制大小（例如 25 MB 以内）并验证 MIME/解码结果；不要直接信任 JS 传入的任意路径。
- 任何失败都不得留下半写目标文件；保留备份并恢复 App Group 状态。
- 不要记录完整图片内容、base64、原图路径到公共日志；日志只记目标名、状态码、耗时。
- 无网络代码：插件中不要出现 `URLSession`、作者域名、媒体地址、policy、purchase、release 请求。

---

## 5. 分任务实施计划

> 以下任务按顺序执行。每项都要有验证结果；不要只写代码不验证。**不要自动 commit/push**。建议把本文件复制到执行会话的任务列表，逐项勾选。

### Task 1：原厂壁纸素材包与一致性校验

**Files:**
- Create: `plugins/carplay-wallpaper/ios/Plugin/Resources/FactoryLibrary/WallpaperCatalog.json`
- Create: `plugins/carplay-wallpaper/ios/Plugin/Resources/FactoryLibrary/full/<23 张原图>`
- Create: `plugins/carplay-wallpaper/ios/Plugin/Resources/FactoryLibrary/preview/<23 张预览>`
- Create: `tools/prepare-carplay-factory-assets.mjs`（开发期下载/校验/复制脚本；可选，但建议保留）
- Test: `plugins/carplay-wallpaper/ios/Tests/FactoryLibraryTests.swift`（或等价测试脚本）

**Steps:**
- [ ] 从参考目录复制 `WallpaperCatalog.json`，以其为唯一清单；保持 12 主题 / 23 张的标题、theme、mode、resource_id、宽度、高度、完整图 SHA-256。
- [ ] 复制原 IPA 的 23 张预览到 `preview/`；预览无需再下载。
- [ ] 按 catalog 的 `full.path` 构造下载地址（base 为原 `media_url`：`http://192.144.174.20`），把 23 张完整图放入 `full/`；每张校验 `size_bytes` 与 SHA-256。
- [ ] 将 catalog 中的远程路径改为相对本地资源文件名/资源 ID；运行期不再保留远程 URL。
- [ ] 校验：主题数 = 12；条目数 = 23；完整图大小总和 = 63,146,688 字节；所有完整图/预览存在；所有 SHA-256 一致；主题张数表与 0.1 节一致。
- [ ] 如果抓取失败，列出失败条目和原因，等待用户提供完整素材包；不要用其它图片替代。

**Verify:**
```bash
node tools/prepare-carplay-factory-assets.mjs --verify
# 期望输出包含：
# FactoryLibrary: 12 themes, 23 items, 23 full assets, 23 previews, hashes ok
```

**Completion evidence:** 校验命令输出；失败条目列表（如有）。

---

### Task 2：插件骨架和 JS API

**Files:**
- Create: `plugins/carplay-wallpaper/package.json`
- Create: `plugins/carplay-wallpaper/src/index.js`
- Create: `plugins/carplay-wallpaper/src/definitions.d.ts`
- Create: `plugins/carplay-wallpaper/ios/CarPlayWallpaper.podspec`
- Create: `plugins/carplay-wallpaper/ios/Plugin/CarPlayWallpaperPlugin.{swift,m}`
- Modify: `package.json`（加本地依赖）
- Modify: `package-lock.json`（npm 更新生成）

**Steps:**
- [ ] 建插件包名 `@buick/carplay-wallpaper`，`peerDependencies` 包含 `@capacitor/core`，版本范围覆盖 6.x；JS 入口导出 `CarPlayWallpaper`。
- [ ] 先按第 4 节写 API 方法签名，暂时让未实现方法返回结构化错误；不要写授权/网络逻辑。
- [ ] 用 Swift 写 Capacitor 6 插件壳；实现 `getCapabilities` 的基本检查（宿主版本、App Group 检测；KAMUI 等后续任务补充）。
- [ ] 配置 iOS podspec source 文件/资源；确保插件可加入主 App target。
- [ ] 根目录 `package.json` 加入 `"@buick/carplay-wallpaper": "file:plugins/carplay-wallpaper"`；更新 lock。
- [ ] 在 macOS/CI 上运行生成工程和构建，验证插件被加入（检查 Pods/PBX 或生成的 App 中的插件资源）。

**Verify:**
```bash
npm install
npm run build:ios
npx cap add ios
npx cap sync ios
# 检查插件是否被 Capacitor 注入；在 Mac 上：
# npx cap open ios  # 可选，确认插件源码和资源在 App target
```

**Completion evidence:** `npx cap sync ios` 日志；生成的 Podfile.lock 中插件引用；Xcode 构建通过或明确的环境阻塞。

---

### Task 3：纯逻辑模型与校验（先测试，后实现）

**Files:**
- Create: `plugins/carplay-wallpaper/ios/Plugin/TargetModel.swift`（或同等职责）
- Create: `plugins/carplay-wallpaper/ios/Tests/TargetModelTests.swift`

**Test cases（先写测试，运行确认失败，再实现）：**
- 合法文件名通过：`CARWallpaperA1B2C3-Dark-0.cpbitmap`、`CARWallpaperXYZ-Light-12.cpbitmap`。
- 非法文件名应校验失败：`../CARWallpaperA1B2-Dark-0.cpbitmap`、`CARWallpaperX-Dark.cpbitmap`、`wallpaper.cpbitmap`、`CARWallpaperX-Dark-1.png`。
- appearance 解析正确：`Dark` → `.dark`；`Light` → `.light`。
- index 解析正确：末尾数字；不合法数字应校验失败。
- 路径逃逸/空 ID/绝对路径应校验失败。
- catalog 校验：12 themes、23 items；显示顺序稳定。

**Steps:**
- [ ] 先写测试并运行，确认失败（函数尚未实现）。
- [ ] 实现最小模型和校验函数，使测试通过。
- [ ] 不引入网络/UI/授权逻辑。

**Verify:** 测试目标运行通过（`swift test` 或宿主 Xcode 的 test target）；测试输出需记录。

---

### Task 4：KAMUI 桥接与 App Group 探测

**Files:**
- Create: `plugins/carplay-wallpaper/ios/Plugin/Kamui/KamuiBridge.h`、`plugins/carplay-wallpaper/ios/Plugin/Kamui/KamuiBridge.m` 或等价 Swift 包装
- Create: `plugins/carplay-wallpaper/ios/Plugin/KamuiContainerAccess.swift`
- Create: `plugins/carplay-wallpaper/ios/Plugin/Resources/KAMUI-LICENSE.txt`
- Modify: `CarPlayWallpaperService.swift`（接入能力检查）
- Test: 真机 App Group/容器访问测试；必要时 XCTest 仅测纯解析部分

**Steps:**
- [ ] 从 `builds/research/murk-sus_kamui-escape/kamui-escape-main/src` 阅读 BQCore/BQEscape 及 README，提取只读/写入 CarPlayApp 容器所需的逃逸和沙盒令牌逻辑；不要引入完整 KAMUI UI、MobileGestalt、PosterBoard。
- [ ] 实现 `withCarPlayContainer(body:)`：通过运行时 App Group 选择可用 group；建立 class-7 访问；调用 body；无论成功失败都执行清理/恢复；保留崩溃恢复线索（可参考 KAMUI 的 `Caches.bqtool` 机制）。
- [ ] 明确只解析 `com.apple.CarPlayApp`，将目标目录限定为第 2.1 节路径；不要提供全容器浏览 API。
- [ ] 能力检查返回实际 group、KAMUI 是否可用；如果 App Group 不存在，返回 `app_group_missing`，不要静默继续。
- [ ] 真机验证（在 macOS + iPhone 上进行）：
  - `getCapabilities` 返回 App Group 和 iOS 版本；
  - 可读取目标目录（若已有系统壁纸缓存）；
  - 操作前后 App Group 原有结构完整；
  - 失败/中断路径执行后仍可恢复（在测试用环境验证）。

**Verify:** 真机日志/截图；必要时导出 App Group 结构与目标目录列表。没有真机时明确标记为 `device-test-pending`。

**Note:** 现有 App 已具 App Group；不要为了此任务新增 group 或绕过签名检查。若 CI 生成的主 App 未包含 App Group，先修 CI/entitlements，再继续。

---

### Task 4B：CarPlay 壁纸坐标采集与几何模型（新增范围）

**Files:**
- Create: `plugins/carplay-wallpaper/ios/Plugin/WallpaperGeometry.swift`
- Create: `plugins/carplay-wallpaper/ios/Tests/WallpaperGeometryTests.swift`
- Create: `docs/carplay-wallpaper-coordinates.md`（记录实测坐标/目标文件名/系统版本/车机分辨率）
- Modify: `CarPlayCacheStore.swift`、`CarPlayWallpaperService.swift`（目标列表带 `geometry`）

**Steps:**
- [ ] 在真机 iOS 27 + CarPlay 环境解码一个目标 CPBitmap，记录画布尺寸、方向/旋转、元数据尾部字段；检查元数据中是否带内容矩形/偏移/缩放等坐标信息。
- [ ] 对照原 App 的目标写入/预览逻辑，确认原厂图与 DIY 图实际使用的对齐规则；原 App 的 UI 字段（`artworkRect`、`previewRatio`、`artworkRatio`）只作线索，不当成 CarPlay 画布坐标。
- [ ] 如果目标元数据缺少明确的坐标字段：以目标画布全幅/实际显示为基线，分别记录每个目标槽位的画布、内容矩形、缩放、偏移、方向，并用真机网格测试图验证后再写入 `docs/carplay-wallpaper-coordinates.md`，不要直接假定为居中裁剪。
- [ ] 为所有可写目标提供 `WallpaperGeometry`；缺失坐标的目标返回 `geometry_unavailable`，并在 UI 标记；不要用未经验证的默认值偷偷写入。
- [ ] 把 `geometry` 接入 `listSystemTargets` 和 `ApplyResult.usedGeometry`；保存目标几何快照，写入/恢复前校验 `coordinate_changed`。
- [ ] 纯逻辑测试：坐标原点、contentRect、缩放/偏移计算，横竖方向、不同源宽高比、极端宽画布，成功/失败分支。
- [ ] 真机验证：用第 2.6.3 节的网格测试图对每个槽位完成对齐验收；记录截图/坐标数据。

**Verify:** `docs/carplay-wallpaper-coordinates.md` 含实测数据；grid 测试截图与任务 11 的验收记录。没有真机时标注 `device-test-pending`，不要把猜测值当作完成。

---

### Task 5：CPBitmap 编解码

**Files:**
- Create: `plugins/carplay-wallpaper/ios/Plugin/CPBitmapCodec.swift`
- Create: `plugins/carplay-wallpaper/ios/Tests/CPBitmapCodecTests.swift`（纯缩放/裁剪测试）
- 可能需要：`plugins/carplay-wallpaper/ios/Plugin/PrivateCPBitmap.h`（dlsym 声明/桥接，不暴露给宿主）

**Steps:**
- [ ] 先在真机上确认目标缓存文件与 CPBitmap 可用接口；记录读取一张原厂缓存的：
  - 文件名、字节数、宽度、高度；
  - 私有函数/方法调用方式；
  - 解码后 `CGImage` 的可用性。
- [ ] 实现 `decode(data:) -> (image: CGImage, metadata: CPBitmapMetadata)`；对经典 CPBitmap 与 iOS 26+ 变体都按目标文件实际情况处理。
- [ ] 实现 `encode(image:targetTemplate:geometry:)`：
  - 保留目标文件的元数据/格式特征（含坐标相关字段）；
  - 输入图片按传入的 `WallpaperGeometry` 做裁剪/缩放；目标画布宽高与目标文件一致；
  - 输入图片没有坐标数据时不要直接改成通用居中裁剪；无有效几何时返回 `geometry_unavailable`；
  - 原厂库图与 DIY 图传同一份目标几何，输出 buffer 可被同一解码器读回。
- [ ] 保留目标元数据（外观/版本等）用于回读兼容；不要用旧版格式硬覆盖 iOS 27 目标。
- [ ] 纯逻辑测试：空图/非法图应返回错误；尺寸计算正确；EXIF 方向；大图内存保护。
- [ ] 真机回读测试：解码→重新编码→解码，尺寸/像素/元数据符合预期。

**Verify:** 测试 + 真机缓存读回结果。若直接私有 API 调用方式需要进一步确认，先做一个最小单文件/单图片验证，再将 confirmed 方案写入代码注释。

---

### Task 6：系统壁纸槽位枚举与预览

**Files:**
- Create/Modify: `CarPlayWallpaperService.swift`、`CarPlayCacheStore.swift`
- Create: Swift 模型 `SystemTarget`（与 API 一致）
- Test: 真机读取目标目录；纯函数测文件名过滤

**Steps:**
- [ ] 读取目标目录，用 Task 3 的校验函数过滤；只处理匹配的 CPBitmap 文件。
- [ ] 为每个目标解码缩略图（限制最大边长，例如 960px）并转成 data URL；缩略图需按 Task 4B 的坐标几何生成；单个文件解码失败时跳过该文件并保留其它结果。
- [ ] 读取目标宽高/外观/index、`WallpaperGeometry`；`backupAvailable` 从本地备份目录判断。
- [ ] 如果 CarPlay 连接状态可用，填 `carPlayConnected`/`carPlayAppearance`；不可用则返回 `null`，不阻塞列举/替换。
- [ ] 真机验证目标列表与 CarPlay 设置中的系统壁纸对应；确认 UI 不混淆“原厂壁纸库”和“目标系统壁纸”。

**Verify:** `getCapabilities`、`listSystemTargets` 返回内容；一组实际缓存条目的截图/日志。

---

### Task 7：原厂壁纸库 API

**Files:**
- Create: `FactoryLibrary.swift`
- Create/Modify: `CarPlayWallpaperPlugin.swift` 的 `getFactoryLibrary`
- Test: `FactoryLibraryTests.swift`

**Steps:**
- [ ] 加载 Task 1 的本地 catalog 与资源；返回 12 themes / 23 items；排序稳定。
- [ ] 返回每项的本地预览 data URL；完整图路径只在 native 内部使用，不返回远程 URL。
- [ ] 不支持的平台/缺失资源返回 `asset_missing` 或 `unsupported`；不要回退到网络。
- [ ] 测试：主题/条目数量、标题、预览存在；不含 12 主题/23 张以外的任何 item。

**Verify:** `getFactoryLibrary` 输出 JSON 摘要（id/title/总数）及测试结果。

---

### Task 8：替换、备份、回读和恢复

**Files:**
- Modify: `CarPlayWallpaperService.swift`、`CarPlayCacheStore.swift`
- Create: `BackupStore.swift`
- Tests: 纯文件系统替换/备份单元测试 + 真机测试
- Maybe: `CarPlayWallpaperService+Replace.swift`（如文件过长可拆分）

**Steps:**
- [ ] 设计备份目录：宿主 App 的 Application Support（建议 `<AppSupport>/CarPlayWallpaper/Backups/<target-id>/<timestamp>.cpbitmap`），并写一个索引 JSON；不要放进 App Group 的 `Library/Caches`。
- [ ] 实现目标读取 → 备份 → 生成新 CPBitmap → 临时文件（同目录）→ 原子替换 → 回读校验 → 返回 `needsRestart: true`。
- [ ] 替换前检查目标仍存在且内容/大小/修改时间与开始读取时一致，否则返回 `target_changed`；不要覆盖已被 CarPlay 重新生成的文件。
- [ ] 替换失败时清理临时文件、保留目标原貌；App Group 清理/恢复在 finally/defer 路径执行。
- [ ] `restoreTarget` 从最近备份恢复，回读验证；无备份返回 `backup_missing`；恢复写入也要原子/可回滚。
- [ ] 实现 `replaceWithFactory`（按 factoryId 取本地完整图）和 `replaceWithDiy`（解码 dataUrl）；两条路径必须使用同一个 `WallpaperGeometry`，写入前/后校验坐标没有变化。
- [ ] 测试：
  - 正常替换 → 文件内容/回读一致；备份可恢复；
  - 非法 targetId / 大图 / 非法 dataUrl 应返回错误；
  - 模拟写入失败 → 目标保持原样；
  - 模拟 App Group 异常 → 状态恢复；
  - 连续替换同一目标时备份索引行为明确。

**Verify:** 单元测试；真机替换前后 SHA/尺寸/预览；重启 iPhone 后 CarPlay 显示结果；恢复后重启 CarPlay 显示原系统壁纸。

---

### Task 9：宿主 Web UI（只保留两种素材来源）

**Files:**
- Modify: `www/app.js`（或现有模块化位置）和必要的 `www/index.html`/样式文件
- New: `www/carplay-wallpaper/`（仅当项目已有模块化目录约定时）
- Perhaps: update helper build if needed; no extra third-party deps unless required.

**Steps:**
- [ ] 在宿主 App 中加入“CarPlay 壁纸”入口；具体页面位置按现有导航/设置结构决定，不修改其它页面。
- [ ] 插件可用性检查：
  - 非 iOS/Android：隐藏入口或显示“仅支持 iPhone”；
  - iOS <27、App Group 缺失、目标缓存不存在：显示对应提示；
  - 不要把错误静默吞掉。
- [ ] 界面结构最小化：
  - 目标选择区：当前系统壁纸槽位（Dark/Light、文件名、按坐标几何的预览）；如果没有则提示先生成系统壁纸缓存。
  - 素材来源 tabs：“原厂壁纸” + “我的图片”。原厂壁纸仅展示 12 主题 / 23 张；DIY 用 web `<input type="file" accept="image/*">`（或等价选择器）。
  - 动作按钮：“替换为所选壁纸”“恢复原厂系统壁纸”。
  - 结果提示：成功后明确提示“重启 iPhone 后生效”；给恢复入口。
  - 无授权、试用、购买、语音、作者、在线壁纸、更多主题、更新入口。
- [ ] 图片裁切/预览按插件返回的 `WallpaperGeometry` 统一处理；UI 不需要额外编辑器，但预览必须与 CarPlay 实际坐标一致。
- [ ] 在 UI 层也做基本输入校验（必须选择 target、选择/上传一张图片、大小限制）。

**Verify:** 在 WebView/真机中走通完整流程；同时截图检查没有范围外入口；控制台无网络请求。

---

### Task 10：CI、Capacitor 注入与构建验证

**Files:**
- Modify: `package.json`、`package-lock.json`（如果未在 Task 2 完成）
- Maybe Modify: `.github/workflows/build-ios-ipa.yml`
- Maybe Create: `tools/prepare-ios-carplay.js`（仅当 Capacitor 插件自动注入不可用）
- No changes: `ios/` 不在仓库中；不要强行提交 `ios/` 生成物。

**Steps:**
- [ ] 确认构建环境 Xcode 版本支持 iOS 27；原 App 使用 `27B52` 工具版本。若 runner 不满足，先升级 runner/Xcode 选择，不要假设可用。
- [ ] 在 CI 的 `npx cap sync ios` 后确认插件已加入：
  - 检查 Podfile/Pods 或生成工程的 source/resources；
  - 检查插件资源被复制到生成 App；
  - 确认主 App 的 App Group entitlement 没有回归。
- [ ] 构建 unsigned Release IPA，保留现有 ad-hoc entitlements 注入方式与 WanNengQian 重签兼容性。
- [ ] 产物检查：
  - `PlugIns/` 不新增与本插件相关的 appex（Phase 1）；
  - App 中无授权/语音/额外壁纸资源；
  - 23 张原厂完整图和 KAMUI license 存在；
  - 插件 Swift/ObjC 代码编译进主 App。
- [ ] 更新 CI（仅当需要自动化资产准备时）；不要在 workflow 中访问作者激活/策略/媒体服务器，除 Task 1 的一次性资产准备脚本外。

**Verify:**
```bash
npm run build:ios
npx cap add ios
npx cap sync ios
# 按现有 workflow 注入其它扩展并执行 xcodebuild
# 构建成功；产物检查通过
```

**Completion evidence:** 构建日志、产物文件清单、entitlements 检查结果。

---

### Task 11：验收、清理和交付报告

**验收步骤：**
- [ ] 使用带 App Group 的主 App 签名，在 iOS 27 + CarPlay 真机安装。
- [ ] `getCapabilities` 返回 `supported: true`，App Group 正确。
- [ ] 先在 CarPlay 系统中确认已生成系统壁纸缓存；`listSystemTargets` 返回目标（Dark/Light）且每个目标带 `geometry`。
- [ ] `getFactoryLibrary` 返回 12 主题 / 23 张，UI 没有其它壁纸。
- [ ] 坐标验收：按 2.6.3 对至少 Dark/Light 各一个目标完成网格测试图对齐验证；`docs/carplay-wallpaper-coordinates.md` 含实测记录；原厂库图与 DIY 图使用同一坐标验证通过。
- [ ] 选择一个原厂壁纸，替换到一个目标槽位；读取回读成功；备份存在。
- [ ] 重启 iPhone 后 CarPlay 显示新壁纸（这是 Phase 1 的生效验收）。
- [ ] 恢复原厂系统壁纸；重启后显示恢复成功。
- [ ] 用一张清晰 DIY 测试图重复替换/恢复；确认同一流程。
- [ ] 失败路径：非法 targetId、缺失备份、非图片文件、目标被修改、App Group 缺失；错误码正确，目标未破坏。
- [ ] 代码审计：插件无 `URLSession`/网络请求/激活/策略/购买/更新/语音；无额外壁纸；无额外 entitlement；无自动写入其它容器；目标几何缺失时返回 `geometry_unavailable`，不静默用默认居中裁剪。
- [ ] 坐标/对齐截图、`usedGeometry`、坐标文件与测试记录已归档；原厂底图与 DIY 结果按同一坐标映射，CarPlay 画面四角/中心不偏移。
- [ ] 检查 App Group 在操作前后可用，KAMUI 崩溃恢复机制/清理逻辑存在。

**Deliverable report from executor（放在最终回复中）：**
- 修改/新增的文件清单；
- 构建命令、Xcode/runner 版本、构建结果；
- 单元测试命令与结果；
- 坐标文件 `docs/carplay-wallpaper-coordinates.md` 与网格对齐测试结果；
- 真机测试步骤、结果（截图/日志摘要）；无设备时明确标注未执行项；
- 已知问题与后续项；
- 未提交 commit/push 的说明。

**Definition of Done（Phase 1）：**
- 插件可在宿主 App 中编译并调用；
- 核心功能只覆盖“原厂壁纸 + DIY → 系统壁纸槽位”、备份/恢复；
- CarPlay 壁纸坐标已实测、已写入文档，原厂库图与 DIY 图共用同一坐标几何并通过网格截图验收；
- 无授权/语音/额外壁纸/在线功能；
- 现有 App 其它功能无回归；
- 真实设备生效验收完成或有明确可复现的剩余项。

---

## 6. 重要实现细节和注意事项

### 6.1 App Group 与备份位置

- KAMUI 的 class-7 逃逸使用 App Group 的 `Library/Caches` 符号链接；**不要**把插件自己的备份、配置或图片放在这个目录。
- 推荐备份位置：宿主 App 的 Application Support 下的 `CarPlayWallpaper/Backups/<targetId>/<timestamp>.cpbitmap`。它随 App 沙盒保存，与 CarPlay 缓存分离。
- 备份索引要记录：target 文件名、appearance、创建时间、源文件 SHA/尺寸、备份相对路径。不要只按临时文件名做恢复。
- 成功替换后返回 `needsRestart: true`；UI 必须清楚显示，不要写“立即生效”。

### 6.2 图片处理统一规则

- 解码源图时处理 EXIF orientation；支持 PNG/JPG/HEIC/WebP 等宿主支持格式。
- 使用目标 CPBitmap 的像素尺寸和目标几何；素材按 `WallpaperGeometry` 的 `contentRect` / `scale` / `offset` 裁剪缩放，原厂库图与 DIY 图保持一致。`aspect fill` 居中裁剪仅作为没有坐标数据时的待验证基线，第 2.6 节要求的实测坐标优先。
- 特别宽的目标（例如 7879×2160）要限制中间内存占用，避免一次性产生过大中间位图。
- 不修改原厂壁纸库文件；它们是只读资源。
- DIY 的原始文件不持久化到原厂库；图像数据只用于本次替换。

### 6.3 目标身份与并发

- 目标 ID 只能是 `CARWallpaper[A-Za-z0-9]+-(Dark|Light)-[0-9]+\.cpbitmap` 文件名；每次写入前重新枚举目标目录，确认文件存在且状态未变。
- 替换前保留 `before` 状态（或哈希/大小/mtime）；如果 CarPlay 重新生成了文件，返回 `target_changed`，不要覆盖新内容。
- 原子替换后的回读必须至少检查：文件存在、尺寸/解码成功、元数据有效、与刚写入的像素/字节结果一致；能检查哈希更好。
- 目标目录可能因为 CarPlay 未生成缓存而缺失。UI 应提示先在 CarPlay 设置中选用系统壁纸生成缓存，不要伪造目标文件。

### 6.4 KAMUI 集成边界

- 先完成只读容器访问测试，再做写入。
- 先完成 Task 4B 的坐标采集和网格验收，再做写入；不要用未验证的居中裁剪/推测坐标作为最终写入几何。
- 只访问 `com.apple.CarPlayApp` 的目标目录；不要暴露“任意容器/任意文件”的通用 API 给 JS。
- 清理顺序要保证 App Group 原状态恢复；每次操作异常退出也要尽量恢复。
- 公开 KAMUI README 说明其支持范围及更新风险；测试失败时返回真实错误码，不静默重试写其它路径。
- KAMUI 的许可证文本随插件分发；不要修改其版权声明。

### 6.5 与现有功能隔离

- 不修改 `CaptureVPN`、`VehicleWidget`、`BuickWidget`、`DigitalKeyBridge`、地图/车模功能。
- 不新增 NetworkExtension 目标、不申请 VPN/本地网络/通知/相册权限（Phase 1）。
- 当前 App 已有 `NSAllowsArbitraryLoads` 等旧配置；插件不要新增任何服务器地址。
- Android 侧不启用插件；Web 页面根据平台/可用性隐藏。

---

## 7. 可选 Phase 2：免重启刷新（本次不实施）

用户当前要的是插件核心壁纸操作；Phase 1 接受替换后重启生效。若后续明确要求“替换后不重启立即显示”，另立任务，不要混入 Phase 1。Phase 2 需要：

- 独立的宿主级 NetworkExtension / PacketTunnel 扩展或改造现有 CaptureVPN（后者仅现有扩展，用途不同，先单独评估）。
- Developer Mode、本机配对（RemotePairing/Bonjour/PIN）、personalized DDI（原 IPA 的 DDI BuildManifest 版本 `27B52`）、CoreDevice AppService。
- 原 IPA 中的 `/Applications/CarPlayWallpaper.app/CarPlayWallpaper` 系统辅助进程是否存在及可调用性（IPA 未附带该 App，需真机确认）。
- App Intents + 快捷指令自动化，必要时切换蜂窝数据；这些需要用户级自动化和 Shortcut 重建。
- StikDebug / idevice 代码涉及 AGPL v3；若采用，需要处理源码提供/许可义务。相关组件和授权问题需和用户确认后再实现。
- 对应的验收是：写入后无需重启，CarPlay 实际画面更新；这属于新的、更高风险的系统集成。

Phase 2 不属于本次交付验收。不要为了让 Phase 1 “看起来能立即生效”而偷偷加入新的 App Extension、VPN 权限、DDI 资源或快捷指令。

---

## 8. 风险与许可清单

- **KAMUI**：MIT；必须保留版权与许可；漏洞利用依赖 iOS 版本与 App Group，Apple 更新后可能失效。
- **原 App 激活/策略代码**：不复制，不接入，不调用作者服务器。
- **启动语音/F5-TTS**：不复制；没有音频资源。
- **原厂壁纸素材**：只使用用户要求的 12 主题 / 23 张；素材授权由用户确认；完整图共 63,146,688 字节。
- **其它开源参考**：公共 CarPaper/CarCanvas 项目可作格式研究参考，但其许可（GPL 等）与当前插件许可需单独核对；不要直接拷贝不兼容许可的代码。
- **分发**：当前工程本来就走 unsigned IPA + WanNengQian/ESign/TrollStore 自签，不是 App Store 流程。插件依赖自定义 App Group/容器访问，继续沿用该分发路径；App Store 分发路径与本方案不匹配。
- **真机依赖**：iOS 27、CarPlay、真实 CarPlay 缓存、带 App Group 的签名缺一不可；CI 无设备的测试仅作辅助，真机验收仍是必需条件。
- **数据**：只读原厂素材，写目标槽位；不联网、不影响其它 App 数据（KAMUI 能力虽大，插件只打开指定目标目录）。

---

## 9. 参考链接

- [KAMUI（MIT）](https://github.com/murk-sus/kamui-escape)
- [StikDebug（Phase 2 可选，AGPL v3）](https://github.com/StikDebug/StikDebug)
- [idevice（Phase 2 可选，Rust）](https://github.com/jkcoxson/idevice)
- [DeveloperDiskImage](https://github.com/doronz88/DeveloperDiskImage)
- [CarPaper：公开 CPBitmap/CarPlay 壁纸缓存参考](https://github.com/Jzsonit/CarPaper)
- [CarCanvas：公开 CarPlay 壁纸项目（含 respring 方向）](https://github.com/LinkPass888/CarCanvas)
- 本地逆向报告：`builds/ipa_analysis/CarPlayWallpaperStudio-1.9.84-逆向分析.md`
- 本地 KAMUI 源码：`builds/research/murk-sus_kamui-escape/kamui-escape-main/`

---

## 10. 执行者第一轮检查清单

- [ ] 已读第 1 节所有必读材料；
- [ ] 已确认“原厂壁纸 = 原 App 的 12 主题/23 张库”，并区分系统壁纸目标；
- [ ] 已阅读第 2.6 节坐标范围，确认坐标实测方案与 `WallpaperGeometry` 数据契约；
- [ ] 已确认 23 张完整图的获取状态与总字节数；
- [ ] 已确认 iOS 27/Xcode 27 构建环境；
- [ ] 已确认主 App 生成工程包含 App Group；
- [ ] 已确认插件包接入方式（Capacitor 自动发现或 PBX 注入）；
- [ ] 未修改或引入授权、语音、额外壁纸、在线目录、作者/更新功能；
- [ ] 未创建 commit/push。
