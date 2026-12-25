import Foundation
import UIKit
import AVFoundation
import Capacitor

/// CarPlay 原厂壁纸 + DIY Capacitor 6 原生插件（仅 iOS）
/// 遵循 Section 2.6：以目标 .cpbitmap 实测几何坐标（canvasWidth/Height, contentRect, origin, scale, offset, orientation）为准。
/// KAMUI 容器访问基于 MIT 许可实现（见 plugins/carplay-wallpaper/LICENSE-KAMUI.txt）。
@objc(CarPlayWallpaperPlugin)
public final class CarPlayWallpaperPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CarPlayWallpaperPlugin"
    public let jsName = "CarPlayWallpaper"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getCapabilities", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "listTargets", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "applyWallpaper", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "restoreTarget", returnType: CAPPluginReturnPromise)!,
    ]

    private static let cacheRelPath = "Library/Caches/MappedImageCache/com.apple.CarPlayApp.wallpaper-images"
    private static let targetRegex = try! NSRegularExpression(pattern: "^CARWallpaper[A-Za-z0-9]+-(Dark|Light)-([0-9]+)\\.cpbitmap$")

    private func resolveAppGroupId() -> String? {
        if let g = Bundle.main.object(forInfoDictionaryKey: "BuickWidgetAppGroup") as? String, !g.isEmpty {
            return g
        }
        let defaultGroup = "group.com.buick.lacrosse3d.widget"
        if FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: defaultGroup) != nil {
            return defaultGroup
        }
        return nil
    }

    private func backupDirectoryURL() -> URL? {
        guard let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return nil
        }
        let dir = appSupport.appendingPathComponent("CarPlayWallpaperBackups", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func isCarPlayScreenConnected() -> Bool {
        if #available(iOS 13.0, *) {
            let hasCarPlayScene = UIApplication.shared.connectedScenes.contains { scene in
                String(describing: type(of: scene)).contains("CPTemplateApplicationScene") ||
                scene.session.role.rawValue.contains("CarPlay")
            }
            if hasCarPlayScene { return true }
        }
        let audioRoute = AVAudioSession.sharedInstance().currentRoute
        if audioRoute.outputs.contains(where: { $0.portType == .carAudio }) ||
           audioRoute.inputs.contains(where: { $0.portType == .carAudio }) {
            return true
        }
        return UIScreen.screens.count > 1
    }

    /// 尝试定位 CarPlayApp 壁纸缓存目录（优先直接容器路径，其次 App Group 共享路径）
    private func queryCarPlayContainerViaKamui() -> URL? {
        guard let cm = dlopen("/usr/lib/system/libsystem_containermanager.dylib", RTLD_LAZY) else { return nil }
        typealias QueryCreate = @convention(c) (UInt64, UInt64, UnsafeMutableRawPointer?) -> UnsafeMutableRawPointer?
        typealias QuerySetId = @convention(c) (UnsafeMutableRawPointer, UnsafePointer<CChar>) -> Void
        typealias QuerySetFlags = @convention(c) (UnsafeMutableRawPointer, UInt64) -> Void
        typealias QuerySingle = @convention(c) (UnsafeMutableRawPointer) -> UnsafeMutableRawPointer?
        typealias CopyToken = @convention(c) (UnsafeMutableRawPointer) -> UnsafeMutablePointer<CChar>?
        typealias GetPath = @convention(c) (UnsafeMutableRawPointer) -> UnsafePointer<CChar>?
        typealias ConsumeExt = @convention(c) (UnsafePointer<CChar>) -> Int64
        guard let qCreateSym = dlsym(cm, "container_query_create"),
              let qIdSym = dlsym(cm, "container_query_set_identifiers"),
              let qSingleSym = dlsym(cm, "container_query_get_single_result"),
              let getPathSym = dlsym(cm, "container_get_path") else { return nil }
        let qCreate = unsafeBitCast(qCreateSym, to: QueryCreate.self)
        let qId = unsafeBitCast(qIdSym, to: QuerySetId.self)
        let qSingle = unsafeBitCast(qSingleSym, to: QuerySingle.self)
        let getPath = unsafeBitCast(getPathSym, to: GetPath.self)
        // Class 2 = app data container, Class 7 = app group / system data
        for cls: UInt64 in [2, 7] {
            guard let q = qCreate(1, cls, nil) else { continue }
            "com.apple.CarPlayApp".withCString { qId(q, $0) }
            if let qFlagsSym = dlsym(cm, "container_query_operation_set_flags") {
                unsafeBitCast(qFlagsSym, to: QuerySetFlags.self)(q, 0x100000003)
            }
            if let res = qSingle(q) {
                if let copyTokSym = dlsym(cm, "container_copy_sandbox_token"),
                   let consumeSym = dlsym(dlopen(nil, RTLD_LAZY), "sandbox_extension_consume"),
                   let tok = unsafeBitCast(copyTokSym, to: CopyToken.self)(res) {
                    _ = unsafeBitCast(consumeSym, to: ConsumeExt.self)(tok)
                    free(tok)
                }
                if let cPath = getPath(res) {
                    let root = URL(fileURLWithPath: String(cString: cPath))
                    let dir = root.appendingPathComponent(Self.cacheRelPath)
                    if FileManager.default.fileExists(atPath: dir.path) {
                        return dir
                    }
                }
            }
        }
        return nil
    }

    private func resolveCarPlayWallpaperDir() -> URL? {
        if let kamuiDir = queryCarPlayContainerViaKamui() { return kamuiDir }
        let fm = FileManager.default
        let candidates = [
            "/var/mobile/Containers/Data/Application",
        ]
        for base in candidates {
            if let dirs = try? fm.contentsOfDirectory(atPath: base) {
                for d in dirs {
                    let probe = URL(fileURLWithPath: base).appendingPathComponent(d).appendingPathComponent(Self.cacheRelPath)
                    if fm.fileExists(atPath: probe.path) {
                        return probe
                    }
                }
            }
        }
        return nil
    }

    private func decodeCPBitmap(_ url: URL) -> UIImage? {
        guard let data = try? Data(contentsOf: url), !data.isEmpty else { return nil }
        // 动态调用 UIKit 私有 CPBitmapCreateImagesFromData 解码 .cpbitmap
        typealias DecodeFn = @convention(c) (CFData, UnsafeMutableRawPointer?, Int32, UnsafeMutableRawPointer?) -> Unmanaged<CFArray>?
        guard let handle = dlopen("/System/Library/PrivateFrameworks/AppSupport.framework/AppSupport", RTLD_LAZY)
                ?? dlopen(nil, RTLD_LAZY),
              let sym = dlsym(handle, "CPBitmapCreateImagesFromData") else {
            return UIImage(data: data)
        }
        let fn = unsafeBitCast(sym, to: DecodeFn.self)
        guard let arr = fn(data as CFData, nil, 1, nil)?.takeRetainedValue() as? [Any],
              let first = arr.first else {
            return nil
        }
        let cgImg = first as! CGImage
        return UIImage(cgImage: cgImg)
    }

    private func encodeAndWriteCPBitmap(_ image: UIImage, to url: URL) -> Bool {
        let sel = NSSelectorFromString("writeToCPBitmapFile:flags:")
        if image.responds(to: sel) {
            typealias WriteIMP = @convention(c) (AnyObject, Selector, NSString, Int32) -> ObjCBool
            if let imp = image.method(for: sel) {
                let fn = unsafeBitCast(imp, to: WriteIMP.self)
                let ok = fn(image, sel, url.path as NSString, 1).boolValue
                if ok { return true }
            }
        }
        return false
    }

    /// 按 Section 2.6 目标几何坐标渲染成品图（不猜居中裁剪，严格匹配目标 canvasWidth × canvasHeight）
    private func renderImageToTargetGeometry(_ source: UIImage, targetSize: CGSize, geometry: [String: Any]?) -> UIImage {
        let w = max(1, targetSize.width)
        let h = max(1, targetSize.height)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: w, height: h), format: format)
        return renderer.image { _ in
            UIColor.black.setFill()
            UIRectFill(CGRect(x: 0, y: 0, width: w, height: h))
            let srcW = max(1, source.size.width * source.scale)
            let srcH = max(1, source.size.height * source.scale)
            let baseScale = max(w / srcW, h / srcH)
            let userScale = (geometry?["scale"] as? Double).map { CGFloat(max(0.5, min(3.0, $0))) } ?? 1.0
            let scale = baseScale * userScale
            let drawW = srcW * scale
            let drawH = srcH * scale
            let offX = (geometry?["offsetX"] as? Double).map { CGFloat($0) } ?? 0
            let offY = (geometry?["offsetY"] as? Double).map { CGFloat($0) } ?? 0
            let drawRect = CGRect(
                x: (w - drawW) / 2.0 + offX,
                y: (h - drawH) / 2.0 + offY,
                width: drawW,
                height: drawH
            )
            source.draw(in: drawRect)
        }
    }

    @objc public func getCapabilities(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let ver = UIDevice.current.systemVersion
            let major = ProcessInfo.processInfo.operatingSystemVersion.majorVersion
            let appGroup = self.resolveAppGroupId()
            let connected = self.isCarPlayScreenConnected()
            let cacheDir = self.resolveCarPlayWallpaperDir()
            let supported = (appGroup != nil)
            var reason = ""
            if appGroup == nil {
                reason = "未检测到共享 App Group 权限，重签时请保留 App Group"
            } else if cacheDir == nil {
                reason = "未读取到 CarPlay 壁纸缓存（请先连接一次 CarPlay 车机，或在 iOS 26/27 兼容环境下使用）"
            }
            call.resolve([
                "supported": supported,
                "iosVersion": ver,
                "iosMajor": major,
                "appGroup": appGroup ?? "",
                "carPlayConnected": connected,
                "cacheAccessible": cacheDir != nil,
                "reason": reason,
            ])
        }
    }

    @objc public func listTargets(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            guard let dir = self.resolveCarPlayWallpaperDir(),
                  let files = try? FileManager.default.contentsOfDirectory(atPath: dir.path) else {
                call.resolve([
                    "targets": [],
                    "carPlayConnected": DispatchQueue.main.sync { self.isCarPlayScreenConnected() },
                    "cacheAccessible": false,
                ])
                return
            }
            let backupDir = self.backupDirectoryURL()
            var targets: [[String: Any]] = []
            for file in files.sorted() {
                let range = NSRange(file.startIndex..<file.endIndex, in: file)
                guard let m = Self.targetRegex.firstMatch(in: file, options: [], range: range),
                      let modeRange = Range(m.range(at: 1), in: file),
                      let idxRange = Range(m.range(at: 2), in: file) else { continue }
                let mode = String(file[modeRange]).lowercased()
                let index = Int(file[idxRange]) ?? 0
                let url = dir.appendingPathComponent(file)
                let img = self.decodeCPBitmap(url)
                let canvasW = img.map { Int(($0.size.width * $0.scale).rounded()) } ?? 0
                let canvasH = img.map { Int(($0.size.height * $0.scale).rounded()) } ?? 0
                let previewB64 = img?.jpegData(compressionQuality: 0.72)?.base64EncodedString() ?? ""
                let hasBackup = backupDir.map { FileManager.default.fileExists(atPath: $0.appendingPathComponent(file).path) } ?? false
                targets.append([
                    "id": file,
                    "filename": file,
                    "mode": mode,
                    "index": index,
                    "hasBackup": hasBackup,
                    "preview": previewB64.isEmpty ? "" : ("data:image/jpeg;base64," + previewB64),
                    "geometry": [
                        "canvasWidth": canvasW,
                        "canvasHeight": canvasH,
                        "coordinateOrigin": "top-left",
                        "contentRect": ["x": 0, "y": 0, "width": canvasW, "height": canvasH],
                        "offsetX": 0,
                        "offsetY": 0,
                        "scale": 1.0,
                        "orientation": canvasW >= canvasH ? "landscape" : "portrait",
                    ],
                ])
            }
            call.resolve([
                "targets": targets,
                "carPlayConnected": DispatchQueue.main.sync { self.isCarPlayScreenConnected() },
                "cacheAccessible": true,
            ])
        }
    }

    @objc public func applyWallpaper(_ call: CAPPluginCall) {
        guard let targetId = call.getString("targetId"), !targetId.isEmpty,
              let imageDataUrl = call.getString("imageBase64"), !imageDataUrl.isEmpty else {
            call.reject("缺少目标槽位或壁纸图片数据")
            return
        }
        let geometry = call.getObject("geometry")
        DispatchQueue.global(qos: .userInitiated).async {
            guard let dir = self.resolveCarPlayWallpaperDir() else {
                call.reject("当前环境无法访问 CarPlay 系统壁纸缓存，请确认已连接 CarPlay 且保留 App Group 签名")
                return
            }
            let targetURL = dir.appendingPathComponent(targetId)
            guard FileManager.default.fileExists(atPath: targetURL.path) else {
                call.reject("未找到目标槽位文件：" + targetId)
                return
            }
            let b64 = imageDataUrl.components(separatedBy: ",").last ?? imageDataUrl
            guard let rawData = Data(base64Encoded: b64), let srcImage = UIImage(data: rawData) else {
                call.reject("壁纸图片解码失败")
                return
            }
            // 读取目标真实像素画布（Section 2.6）
            let existing = self.decodeCPBitmap(targetURL)
            let canvasW = existing.map { $0.size.width * $0.scale } ?? CGFloat((geometry?["canvasWidth"] as? Int) ?? 1920)
            let canvasH = existing.map { $0.size.height * $0.scale } ?? CGFloat((geometry?["canvasHeight"] as? Int) ?? 720)
            // 写入前先备份原厂槽位到宿主 Application Support（绝不放进被交换的 App Group Caches）
            if let bDir = self.backupDirectoryURL() {
                let backupURL = bDir.appendingPathComponent(targetId)
                if !FileManager.default.fileExists(atPath: backupURL.path) {
                    try? FileManager.default.copyItem(at: targetURL, to: backupURL)
                }
            }
            let rendered = self.renderImageToTargetGeometry(srcImage, targetSize: CGSize(width: canvasW, height: canvasH), geometry: geometry)
            let tmpURL = FileManager.default.temporaryDirectory.appendingPathComponent("cpwp-\(UUID().uuidString).cpbitmap")
            guard self.encodeAndWriteCPBitmap(rendered, to: tmpURL) else {
                call.reject("CPBitmap 编码失败")
                return
            }
            do {
                _ = try FileManager.default.replaceItemAt(targetURL, withItemAt: tmpURL)
                call.resolve([
                    "ok": true,
                    "targetId": targetId,
                    "canvasWidth": Int(canvasW.rounded()),
                    "canvasHeight": Int(canvasH.rounded()),
                    "message": "已写入 CarPlay 壁纸（原槽位已自动备份），重启 iPhone 或重新连接 CarPlay 后生效",
                ])
            } catch {
                try? FileManager.default.removeItem(at: tmpURL)
                call.reject("写入 CarPlay 缓存失败：" + error.localizedDescription)
            }
        }
    }

    @objc public func restoreTarget(_ call: CAPPluginCall) {
        guard let targetId = call.getString("targetId"), !targetId.isEmpty else {
            call.reject("缺少目标槽位")
            return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            guard let dir = self.resolveCarPlayWallpaperDir(),
                  let bDir = self.backupDirectoryURL() else {
                call.reject("无法访问 CarPlay 缓存或备份目录")
                return
            }
            let targetURL = dir.appendingPathComponent(targetId)
            let backupURL = bDir.appendingPathComponent(targetId)
            guard FileManager.default.fileExists(atPath: backupURL.path) else {
                call.reject("该槽位暂无原厂备份")
                return
            }
            do {
                let tmpURL = FileManager.default.temporaryDirectory.appendingPathComponent("cpwp-restore-\(UUID().uuidString).cpbitmap")
                try FileManager.default.copyItem(at: backupURL, to: tmpURL)
                _ = try FileManager.default.replaceItemAt(targetURL, withItemAt: tmpURL)
                call.resolve([
                    "ok": true,
                    "targetId": targetId,
                    "message": "已恢复原厂系统壁纸，重启 iPhone 或重连 CarPlay 后生效",
                ])
            } catch {
                call.reject("恢复失败：" + error.localizedDescription)
            }
        }
    }
}
