import Darwin
import Foundation

/// Reads the active Wi-Fi interface (`en0`) IPv4 address via POSIX `getifaddrs`
/// to infer the local LAN subnet and default gateway candidate for zero-config CPE discovery.
enum NetworkGateway {
    static func snapshot() -> [String: String] {
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return [:] }
        defer { freeifaddrs(first) }

        var wifiIP: String?
        var fallbackIP: String?

        var cursor: UnsafeMutablePointer<ifaddrs>? = first
        while let current = cursor {
            defer { cursor = current.pointee.ifa_next }
            let flags = Int32(current.pointee.ifa_flags)
            guard (flags & IFF_UP) != 0,
                  (flags & IFF_LOOPBACK) == 0,
                  let addr = current.pointee.ifa_addr,
                  addr.pointee.sa_family == UInt8(AF_INET) else {
                continue
            }
            var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(
                addr,
                socklen_t(addr.pointee.sa_len),
                &hostBuf,
                socklen_t(hostBuf.count),
                nil,
                0,
                NI_NUMERICHOST
            ) == 0 else { continue }

            let ip = String(cString: hostBuf)
            guard isPrivateLAN(ip) else { continue }
            let name = String(cString: current.pointee.ifa_name)
            if name == "en0" {
                wifiIP = ip
                break
            } else if fallbackIP == nil && name.hasPrefix("en") {
                fallbackIP = ip
            }
        }

        guard let localIP = wifiIP ?? fallbackIP else { return [:] }
        let parts = localIP.split(separator: ".")
        guard parts.count == 4 else { return [:] }
        let subnet = "\(parts[0]).\(parts[1]).\(parts[2])"
        return [
            "localIp": localIP,
            "subnet": subnet,
            "gateway": "\(subnet).1"
        ]
    }

    private static func isPrivateLAN(_ ip: String) -> Bool {
        let parts = ip.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4 else { return false }
        if parts[0] == 10 { return true }
        if parts[0] == 172 && (16...31).contains(parts[1]) { return true }
        if parts[0] == 192 && parts[1] == 168 { return true }
        return false
    }
}
