# CarPlay 壁纸目录

服务器扫描这个目录并把图片直接列到 App 的 CarPlay 壁纸页。把文件放进来就会在下一次打开页面或刷新目录时出现，不需要改 JSON，也不需要重启 Node 服务。

- 生产目录：`/root/buick-license/wallpaper`
- 本地目录：`license-server/wallpaper`
- 支持扩展名：`.jpg`、`.jpeg`、`.png`、`.webp`
- 文件名（去掉扩展名）会作为显示标题；`_` 和 `-` 会转成空格
- 文件名包含 `dark` / `night` / `深色` / `夜间` / `夜晚` → 标记为深色
- 文件名包含 `light` / `day` / `浅色` / `白天` → 标记为浅色
- 其余文件标记为通用
- 可选预览图：同一目录放置 `<文件名>.preview.jpg`、`.preview.jpeg`、`.preview.png` 或 `.preview.webp`。没有预览图时用完整图作为网格缩略图
- 目录只扫描第一层；子目录和符号链接不会作为壁纸列出
- `.preview.*` 文件只作为对应壁纸的缩略图，不会单独出现在列表里
- 图片由服务端公开提供：`GET /api/wallpapers/catalog` 和 `GET /api/wallpapers/<文件名>`
- 文件名中的中文、空格和常见符号会由客户端自动 URL 编码；文件名中不要放路径分隔符或 `..`

示例：

```text
/root/buick-license/wallpaper/
  紫色星球.png
  紫色星球.preview.jpg
  紫色星球_dark.png
  紫色星球_dark.preview.jpg
```

对应接口：

```text
GET https://buick-api.sunywonders.com/api/wallpapers/catalog
GET https://buick-api.sunywonders.com/api/wallpapers/%E7%B4%AB%E8%89%B2%E6%98%9F%E7%90%83.png
```

部署脚本 `license-server/deploy-centos.sh` 会创建 `/root/buick-license/wallpaper` 并为服务写入 `WALLPAPER_DATA_DIR`。
