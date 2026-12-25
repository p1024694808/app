# CarPlay 壁纸服务器目录（动态扫描）

> 更新时间：2026-12-25
>
> 目标：CarPlay 壁纸不再固定打包在 App 中，而是像 3D 车型一样托管在 license-server 目录里；往目录里放图片后，客户端重新打开壁纸页即可看到。

## 1. 目录

- 生产目录：`/root/buick-license/wallpaper`
- 仓库目录：`license-server/wallpaper`
- 服务端配置：`WALLPAPER_DATA_DIR`，默认取 `DATA_DIR` 同级的 `wallpaper` 目录
- 当前生产环境的 `LICENSE_DATA_DIR=/root/buick-license/序列号`，因此默认推导结果就是 `/root/buick-license/wallpaper`
- 当前生产目录已预置 23 张原厂壁纸；这些文件来自 `www/carplay-previews` 的原厂预览图（960px），后续可以直接用更高分辨率的同名文件覆盖

服务启动时也会自动执行 `mkdir -p`，目录不存在不会阻断服务启动。

## 2. 添加壁纸

把图片直接复制到 `/root/buick-license/wallpaper/`：

```bash
scp wallpaper.png root@服务器:/root/buick-license/wallpaper/
```

- 支持：`.jpg`、`.jpeg`、`.png`、`.webp`
- 不需要修改 JSON，也不需要重启 Node 服务
- 目录每次请求都会重新扫描；客户端每次打开“CarPlay 壁纸”页面都会重新拉取目录
- 文件名（去掉扩展名）作为标题，`_` 和 `-` 会显示成空格
- 文件名包含 `dark` / `night` / `深色` / `夜间` / `夜晚` 时标记为深色
- 文件名包含 `light` / `day` / `浅色` / `白天` 时标记为浅色
- 其余标记为通用
- 只扫描目录第一层；子目录和符号链接不作为壁纸列出
- 可选缩略图：同一目录放置 `<文件名>.preview.jpg`、`.preview.jpeg`、`.preview.png` 或 `.preview.webp`
- 没有缩略图时，网格直接使用完整图
- `.preview.*` 文件不会单独出现在壁纸列表
- 文件名里不要放路径分隔符、`..` 或控制字符；中文、空格和常见符号会自动 URL 编码

## 3. 服务端接口

### 3.1 目录

```http
GET /api/wallpapers/catalog
```

返回：

```json
{
  "ok": true,
  "wallpapers": [
    {
      "id": "紫色星球_dark.png",
      "file": "紫色星球_dark.png",
      "title": "紫色星球 dark",
      "mode": "dark",
      "size": 7948788,
      "updatedAt": 1798174000000,
      "ext": "png",
      "url": "/api/wallpapers/%E7%B4%AB%E8%89%B2%E6%98%9F%E7%90%83_dark.png",
      "previewUrl": "/api/wallpapers/%E7%B4%AB%E8%89%B2%E6%98%9F%E7%90%83_dark.preview.jpg"
    }
  ],
  "updatedAt": 1798174000000
}
```

- 无授权校验，客户端直接请求
- 首次目录请求每次重新扫描目录
- 目录不存在时返回空数组
- 与公网服务组合后的完整地址示例：

```text
https://buick-api.sunywonders.com/api/wallpapers/catalog
```

### 3.2 图片文件

```http
GET /api/wallpapers/<URL 编码后的文件名>
```

- 支持 GET/HEAD
- 只允许目录里的 `.jpg` / `.jpeg` / `.png` / `.webp`
- 拦截路径分隔符、`..`、隐藏文件、符号链接和非图片文件
- 内容类型按扩展名返回 `image/jpeg`、`image/png`、`image/webp`
- CORS 允许 `*`
- 返回 `Cache-Control: public, max-age=60`

## 4. 客户端行为

文件：`www/carplay-wallpaper.mjs`

1. 打开 CarPlay 壁纸页面时，请求 `${appLicense.serverUrl}/api/wallpapers/catalog?ts=...`
2. 显示服务端返回的所有壁纸缩略图
3. 点击某张壁纸时加载它的完整图；写入原生插件时发送完整图，而不是只有缩略图
4. 选中某个壁纸后，应用按钮会等待完整图加载完成
5. 服务端返回空数组时显示“服务器 wallpaper 目录暂时没有图片”
6. 服务端请求失败时回退到本地 `./carplay-wallpaper-catalog.json` 和本地 23 张预览，避免 CarPlay 页面空白
7. 原生目标列表（`getCapabilities`、`listTargets`、`applyWallpaper`、`restoreTarget`）仍由现有 CarPlay 插件负责

> 本地 23 张预览仍留在 App 里作为断网回退。仓库没有把这 23 张图自动复制到 `/root/buick-license/wallpaper`；要让新链路显示它们，把所需图片放入服务器目录即可（可按上面的文件名规则给出标题和深浅色标记）。

## 5. 部署

当前生产服务实际运行的是：

```text
/root/buick-license/app/server.js
/root/buick-license/app/.env
systemd 服务名：buick-license
```

更新运行中的服务端文件：

```bash
scp license-server/server.js root@服务器:/root/buick-license/app/server.js
ssh root@服务器 "systemctl restart buick-license"
```

重启后验证：

```bash
curl -sS https://buick-api.sunywonders.com/api/wallpapers/catalog
```

仓库里的 `license-server/deploy-centos.sh` 仍使用旧的 `/opt/buick-license-server` 目录布局；它与当前生产机器的服务路径不一致。在使用该脚本前，需要先按实际服务器布局核对，避免把服务装到错误目录。

## 6. 已完成的本地验证

- Node 语法检查：`license-server/server.js` 通过
- 本地启动测试服务并请求 `/api/wallpapers/catalog`：成功列出目录图片
- 往目录新增文件后再次请求目录：新文件立即出现，不需要重启服务
- 带 `.preview.jpg` 的文件：目录使用预览图，预览文件不作为独立壁纸出现
- 中文文件名经 URL 编码后 GET/HEAD 成功，返回正确 MIME 和长度
- 路径穿越请求（`..%2Fserver.js`）返回 400
- 前端 `www/carplay-wallpaper.mjs` 与 `www/app.js` 打包通过

## 7. 仍需真机确认

- iOS 27 真机上 KAMUI 容器逃逸与 `CARWallpaper*.cpbitmap` 写入需要真机编译和验证；详见 [CarPlay壁纸插件对接](CarPlay壁纸插件对接.md)
- 远端 `https://buick-api.sunywonders.com` 需要先部署本次服务端修改，客户端动态目录接口才会生效
- 服务器目录若为空，客户端会显示空目录提示；请先把壁纸图片放进服务器目录

## 8. 原生 CarPlay 插件当前接线状态

本次已经写入仓库的原生实现：

- `plugins/carplay-wallpaper/ios/CarPlayKamuiCore.m`
  - 改编自 KAMUI（MIT）的容器逃逸核心
  - 在 App Group 可用时定位 CarPlayApp 数据容器
  - 只暴露 `CarPlayKamuiOpenWallpaperDirectory`、`CarPlayKamuiClose`、`CarPlayKamuiFree`、`CarPlayKamuiCopyGroupID` 四个 C 接口
  - 打开目标缓存目录后返回 App Group 的 `Library/Caches` 链接路径；Swift 在此窗口内读写目标文件，关闭时恢复 App Group
  - 先尝试直接突破应用根目录以减少扫描，失败后逐个 MCM 容器查找
  - 缓存已找到的 CarPlayApp 容器路径，下次快速命中
- `plugins/carplay-wallpaper/ios/CarPlayWallpaperPlugin.swift`
  - 方法仍为 `getCapabilities`、`listTargets`、`applyWallpaper`、`restoreTarget`
  - 所有 KAMUI 操作在串行队列执行
  - 打开/关闭由 `defer` 保证执行
  - 读取目标后用 CPBitmap 私有接口解码；经典 CPBitmap 另有本地像素+trailer 解析回退
  - 写入前备份到宿主 App 的 Application Support；原子写入后读回尺寸校验，失败回滚
  - 原厂库来自服务器目录，前端会先下载完整图，再把 data URL 传给 `applyWallpaper`
- `tools/prepare-ios-carplay-wallpaper.js`
  - 继续把插件 Swift 注入临时生成的 AppDelegate
  - 增加把 `CarPlayKamuiCore.m` 复制到生成工程并用 PBX 方式加入 App target 的步骤
  - `@_silgen_name` 调用 C 接口，无需额外 bridging header
- `.gitignore`
  - 对 `plugins/carplay-wallpaper/ios/` 做例外，避免新 C 源文件被通用 `ios/` 规则忽略

本机当前环境为 Windows，未安装 Xcode/iOS 真机环境；上述原生改动还没有在 iOS 27 真机上编译和运行。需要在 macOS/Xcode 环境下执行 CI 构建或真机签名后验证。主要剩余项：

1. 运行 `.github/workflows/build-ios-ipa.yml` 生成新 IPA，确认 `CarPlayKamuiCore.m` 被编译进 App target；
2. 安装到 iOS 27 + CarPlay 真机，验证 App Group 权限被保留；
3. 触发一次 `getCapabilities`、`listTargets`，确认 KAMUI 能定位 `com.apple.CarPlayApp` 容器并读取目标；
4. 用一张服务器壁纸和一张 DIY 图片走完替换、重启、恢复流程；
5. 如果 `writeToCPBitmapFile:flags:` 在当前系统不可用，根据真机日志定位实际 CPBitmap 写入接口；
6. 若当前 iOS 版本已修复 KAMUI 的 class-7 路径，需要升级 KAMUI 逃逸实现或确认可用策略。
