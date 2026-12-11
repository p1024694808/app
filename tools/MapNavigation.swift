import Capacitor
import UIKit

@objc(MapNavigationPlugin)
public final class MapNavigationPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MapNavigationPlugin"
    public let jsName = "MapNavigation"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "getSafeTop", returnType: CAPPluginReturnPromise)!,
    ]

    @objc public func getSafeTop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let top = self.bridge?.viewController?.view.safeAreaInsets.top ?? 0
            call.resolve(["top": Double(top)])
        }
    }

    @objc public func open(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw) else {
            call.resolve(["opened": false])
            return
        }
        let allowed = (url.scheme == "iosamap" && url.host == "navi") || url.scheme == "maps" ||
            (url.scheme == "https" && ["uri.amap.com", "maps.apple.com"].contains(url.host ?? ""))
        guard allowed else {
            call.resolve(["opened": false])
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:]) { opened in
                call.resolve(["opened": opened])
            }
        }
    }
}

public final class MapNavigationViewController: CAPBridgeViewController {
    public override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(MapNavigationPlugin())
        bridge?.registerPluginInstance(VehicleWidgetPlugin())
    }
}
