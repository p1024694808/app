# CarPlay 壁纸坐标实测记录

> 本文件按 [CarPlay 壁纸插件对接](CarPlay壁纸插件对接.md) 第 2.6 节建立。它的作用是记录**真机实测**的目标画布与坐标；没有实测就留空，不要把估算值或 UI 预览参数写进“实测坐标”。

当前日期：2026-12-25  
当前版本：`6.4.0` build `274`  
状态：**未完成逐槽位实测**。现有 `listTargets` 返回全画布默认 geometry，只保证输出尺寸与目标 CPBitmap 尺寸一致；尚未验证每个 `CARWallpaper*-Dark/Light-N.cpbitmap` 的内容矩形、偏移和方向。

## 1. 当前实现的真实行为

- 目标文件：CarPlay 缓存目录中的 `CARWallpaper*-Dark/Light-N.cpbitmap`。
- 缓存目录：`Library/Caches/MappedImageCache/com.apple.CarPlayApp.wallpaper-images`，通过 MCM class-2 解析 `com.apple.CarPlayWallpaper` 容器后访问。
- `listTargets` 的 geometry：
  - `canvasWidth` / `canvasHeight`：从目标 CPBitmap 实际尺寸读取；
  - `coordinateOrigin: "top-left"`；
  - `contentRect = { x: 0, y: 0, width: canvasWidth, height: canvasHeight }`；
  - `scale = 1.0`、`offsetX = 0`、`offsetY = 0`；
  - `orientation` 根据画布宽高推断。
- 写入渲染：以目标宽高创建画布，对源图做 aspect-fill 居中再应用 `geometry.scale` / `offsetX` / `offsetY`。当前没有从 CPBitmap 元数据里解析非全画布的 `contentRect`，也没有逐槽位坐标表。
- 因此原厂图和 DIY 图目前共用的是“目标画布 + 居中填充”规则；是否符合原厂壁纸的逐槽位坐标，需要下列实测确认。

## 2. 验收步骤

使用一张带以下元素的网格图：

- 四角标记；
- 中心十字；
- 横竖像素网格；
- 标有目标文件名和槽位号的文字；
- 分辨率至少覆盖目标画布。

对每个目标槽位执行：

1. 连接 CarPlay，打开壁纸页面，读取目标列表。
2. 记录目标文件名、深/浅色、index、`canvasWidth` / `canvasHeight`、CarPlay 车机型号/屏幕分辨率、iOS build。
3. 用网格图替换该槽位，回到 CarPlay 实际画面拍照或截屏。
4. 对照网格的四角、中心、边缘，记录实际内容矩形、原点、缩放、偏移和方向；不要在模拟器或 UI 预览上测量。
5. 用原厂库图替换同一槽位，对照同一组标记，确认原厂图与 DIY 图使用同一几何。
6. 恢复原系统壁纸，确认恢复后画布和方向正确。

## 3. 待填记录表

| 目标文件名 | 外观/index | 画布宽×高 | CarPlay 屏幕/车机 | iOS | 实测 contentRect（x,y,w,h） | scale | offsetX/Y | 方向 | 结论/备注 |
|---|---|---|---|---:|---|---|---|---|---|
| `CARWallpaper...` | Dark/0 | | | 27.3 (24C69) | | | | | 未测 |
| `CARWallpaper...` | Light/0 | | | 27.3 (24C69) | | | | | 未测 |
| | | | | | | | | | |
| | | | | | | | | | |

## 4. 约束

- 不要用素材原始宽高代替目标画布宽高。
- 不要把 Studio 的 `artworkRect`、`previewRatio`、`artworkRatio` 直接当作 CarPlay 目标坐标；它们属于壁纸工坊的 UI 预览。
- 如果只做单张成品替换，就保留目标文件模板与元数据；如果以后要做“原厂底图 + DIY 叠加”，再补 `layerOrder`、`alpha`、`overlayRects`。
- CarPlay 更新、深色/浅色切换或缓存重建后，重新读取并复核；旧坐标不能永久缓存。
- 本文件尚未有实测数据时，不要把 build 274 视为坐标验收完成。
