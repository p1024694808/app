import Foundation
import NetworkExtension
import os.log

// 本地抓包 VPN 扩展：只创建一个虚拟网卡，并通过系统代理配置把日志上传域名指到本机代理，
// 其他流量直连；后续再把 MITM 代理服务放进扩展里。
final class PacketTunnelProvider: NEPacketTunnelProvider {
    private let logger = Logger(subsystem: "com.buick.lacrosse3d.capturevpn", category: "PacketTunnel")

    override func startTunnel(options: [String: NSObject]?, completionHandler: @escaping (Error?) -> Void) {
        logger.info("startTunnel called")
        let settings = NEPacketTunnelNetworkSettings(tunnelRemoteAddress: "127.0.0.1")

        let ipv4 = NEIPv4Settings(addresses: ["10.66.66.1"], subnetMasks: ["255.255.255.252"])
        ipv4.includedRoutes = [NEIPv4Route(destinationAddress: "10.66.66.0", subnetMask: "255.255.255.252")]
        ipv4.excludedRoutes = [NEIPv4Route.default()]
        settings.ipv4Settings = ipv4
        settings.dnsSettings = NEDNSSettings(servers: ["223.5.5.5"])

        let proxy = NEProxySettings()
        proxy.autoProxyConfigurationEnabled = true
        proxy.proxyAutoConfigurationJavaScript = """
        function FindProxyForURL(url, host) {
            if (host === "fileservice.apps.sgmlink.com") return "PROXY 127.0.0.1:8899";
            return "DIRECT";
        }
        """
        settings.proxySettings = proxy

        setTunnelNetworkSettings(settings) { error in
            if let error = error {
                self.logger.error("setTunnelNetworkSettings failed: \(error.localizedDescription)")
            }
            completionHandler(error)
        }
    }

    override func stopTunnel(with reason: NEProviderStopReason, completionHandler: @escaping () -> Void) {
        logger.info("stopTunnel reason=\(reason.rawValue)")
        completionHandler()
    }
}