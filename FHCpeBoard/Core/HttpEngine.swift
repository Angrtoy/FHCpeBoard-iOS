import CoreFoundation
import Foundation
#if canImport(Network)
import Network
#endif

struct HttpResult {
    let status: Int
    let text: String
}

/// 替代 Android 侧的 OkHttp `HttpEngine`。
///
/// 契约来自 `assets/core.html` 的 `__nfetch`：
///   - 成功时返回真实 HTTP 状态码 + 响应正文
///   - 传输层失败返回 `status = 0`，正文是 `transportFailures` 里的键名（可附带 `|详情`）
///     （`DNS_FAILED` / `CONNECT_FAILED` / `TIMEOUT` / `LOCAL_NETWORK_PERMISSION_DENIED` /
///      `TLS_CERT_FAILED` / `TLS_FAILED` / `DEVICE_ADDRESS_REJECTED`）。
final class HttpEngine {
    static let shared = HttpEngine()

    /// 同网段 Wi-Fi 局域网直连 Session：禁用蜂窝兜底（防止 iOS「无线局域网助理」把 192.168.1.1 路由到 5G 蜂窝）
    /// 且绕过系统 HTTP/SOCKS 代理（防止 Shadowrocket / Clash / Surge 劫持同网段局域网）。
    /// 注意：严格遵守 Apple URLSession 规范，绝不在 httpAdditionalHeaders 中设置保留头 `Connection`。
    private let wifiDirectSession: URLSession
    /// 跨网段私有局域网 Session（如 WireGuard/Tailscale 远程访问家里的 192.168.x.x）：允许蜂窝但绕过 HTTP 代理。
    private let lanSession: URLSession
    /// 默认 Session：用于公网域名、HTTPS 以及作为直连失败时的兜底通道。
    private let defaultSession: URLSession
    private let maxBodyBytes = 16 * 1024 * 1024
    private let taskLock = NSLock()
    private var activeTasks: [String: (host: String, task: URLSessionDataTask, timer: DispatchWorkItem)] = [:]
    #if canImport(Network)
    private let probeQueue = DispatchQueue(label: "com.fhcpeboard.netprobe", qos: .userInitiated)
    private var localNetBrowser: NWBrowser?
    private var localNetDenied = false
    private var localNetTriggered = false
    #endif

    var onDiagnostic: ((String) -> Void)?

    private init() {
        let wifiConfig = URLSessionConfiguration.default
        wifiConfig.httpCookieStorage = HTTPCookieStorage.shared
        wifiConfig.httpShouldSetCookies = true
        wifiConfig.httpCookieAcceptPolicy = .always
        wifiConfig.requestCachePolicy = .reloadIgnoringLocalCacheData
        wifiConfig.urlCache = nil
        wifiConfig.connectionProxyDictionary = [:]
        wifiConfig.allowsCellularAccess = false
        wifiConfig.timeoutIntervalForRequest = 15
        wifiConfig.timeoutIntervalForResource = 60
        wifiConfig.httpMaximumConnectionsPerHost = 12
        wifiConfig.waitsForConnectivity = false
        wifiDirectSession = URLSession(configuration: wifiConfig, delegate: nil, delegateQueue: nil)

        let lanConfig = URLSessionConfiguration.default
        lanConfig.httpCookieStorage = HTTPCookieStorage.shared
        lanConfig.httpShouldSetCookies = true
        lanConfig.httpCookieAcceptPolicy = .always
        lanConfig.requestCachePolicy = .reloadIgnoringLocalCacheData
        lanConfig.urlCache = nil
        lanConfig.connectionProxyDictionary = [:]
        lanConfig.timeoutIntervalForRequest = 15
        lanConfig.timeoutIntervalForResource = 60
        lanConfig.httpMaximumConnectionsPerHost = 12
        lanConfig.waitsForConnectivity = false
        lanSession = URLSession(configuration: lanConfig, delegate: nil, delegateQueue: nil)

        let defConfig = URLSessionConfiguration.default
        defConfig.httpCookieStorage = HTTPCookieStorage.shared
        defConfig.httpShouldSetCookies = true
        defConfig.httpCookieAcceptPolicy = .always
        defConfig.requestCachePolicy = .reloadIgnoringLocalCacheData
        defConfig.urlCache = nil
        defConfig.timeoutIntervalForRequest = 20
        defConfig.timeoutIntervalForResource = 60
        defConfig.httpMaximumConnectionsPerHost = 12
        defConfig.waitsForConnectivity = false
        defaultSession = URLSession(configuration: defConfig, delegate: nil, delegateQueue: nil)
    }

    /// 主动触发 iOS「本地网络」权限弹窗并侦测系统是否拒绝局域网权限（Apple TN3179 推荐做法）。
    /// 仅靠 URLSession 访问 192.168.1.1 在部分 iOS 版本/侧载签名下不会弹窗且会静默丢包至超时。
    func triggerLocalNetworkPermission() {
        #if canImport(Network)
        taskLock.lock()
        if localNetTriggered {
            taskLock.unlock()
            return
        }
        localNetTriggered = true
        taskLock.unlock()

        let params = NWParameters()
        params.includePeerToPeer = true
        let browser = NWBrowser(for: .bonjour(type: "_http._tcp", domain: nil), using: params)
        browser.stateUpdateHandler = { [weak self] state in
            guard let self = self else { return }
            switch state {
            case .waiting(let err):
                let desc = String(describing: err)
                self.onDiagnostic?("localNet browser waiting: \(desc)")
                if case .posix(let code) = err, code == .EPERM || code == .EACCES {
                    self.setLocalNetDenied(true)
                } else if desc.lowercased().contains("policy") || desc.lowercased().contains("denied") {
                    self.setLocalNetDenied(true)
                }
            case .failed(let err):
                let desc = String(describing: err)
                self.onDiagnostic?("localNet browser failed: \(desc)")
                if case .posix(let code) = err, code == .EPERM || code == .EACCES {
                    self.setLocalNetDenied(true)
                }
            case .ready:
                self.setLocalNetDenied(false)
            default:
                break
            }
        }
        browser.browseResultsChangedHandler = { [weak self] _, _ in
            self?.setLocalNetDenied(false)
        }
        taskLock.lock()
        localNetBrowser = browser
        taskLock.unlock()
        browser.start(queue: probeQueue)
        probeQueue.asyncAfter(deadline: .now() + 3.0) { [weak self] in
            self?.taskLock.lock()
            let b = self?.localNetBrowser
            self?.localNetBrowser = nil
            self?.taskLock.unlock()
            b?.cancel()
        }
        #endif
    }

    private func setLocalNetDenied(_ denied: Bool) {
        #if canImport(Network)
        taskLock.lock()
        localNetDenied = denied
        taskLock.unlock()
        #endif
    }

    private func isLocalNetDenied() -> Bool {
        #if canImport(Network)
        taskLock.lock()
        let v = localNetDenied
        taskLock.unlock()
        return v
        #else
        return false
        #endif
    }

    #if canImport(Network)
    private static func describePath(_ path: NWPath) -> String {
        var ifaces: [String] = []
        if path.usesInterfaceType(.wifi) { ifaces.append("wifi") }
        if path.usesInterfaceType(.wiredEthernet) { ifaces.append("eth") }
        if path.usesInterfaceType(.cellular) { ifaces.append("cellular") }
        if path.usesInterfaceType(.other) { ifaces.append("vpn/other") }
        let ifStr = ifaces.isEmpty ? "none" : ifaces.joined(separator: "+")
        switch path.status {
        case .satisfied:
            return "path=ok(\(ifStr))"
        case .requiresConnection:
            return "path=req(\(ifStr))"
        case .unsatisfied:
            if #available(iOS 14.2, macOS 11.0, *) {
                return "path=unsatisfied(\(path.unsatisfiedReason),\(ifStr))"
            }
            return "path=unsatisfied(\(ifStr))"
        @unknown default:
            return "path=unknown(\(ifStr))"
        }
    }
    #endif

    /// 用 Network.framework 快速检测对私有局域网 IP:port 是否被 iOS 本地网络策略拒绝或被 VPN 接管（<0.9s），
    /// 返回 `(hardError, pathDiag)`：若被本地网络拒绝则立即回报 LOCAL_NETWORK_PERMISSION_DENIED。
    private func probeLanConnectivity(host: String, port: Int, completion: @escaping (String?, String) -> Void) {
        #if canImport(Network)
        if isLocalNetDenied() {
            completion("LOCAL_NETWORK_PERMISSION_DENIED|系统已禁止本地网络访问", "localNetDenied")
            return
        }
        guard let nwPort = NWEndpoint.Port(rawValue: UInt16(max(1, min(65535, port)))) else {
            completion(nil, "")
            return
        }
        let conn = NWConnection(host: NWEndpoint.Host(host), port: nwPort, using: .tcp)
        let lock = NSLock()
        var done = false
        var lastPathDiag = ""
        let finish: (String?) -> Void = { msg in
            lock.lock()
            if done { lock.unlock(); return }
            done = true
            let diag = lastPathDiag
            lock.unlock()
            conn.cancel()
            completion(msg, diag)
        }
        conn.pathUpdateHandler = { [weak self] path in
            let pDiag = HttpEngine.describePath(path)
            lock.lock()
            lastPathDiag = pDiag
            lock.unlock()
            if path.status == .unsatisfied {
                if #available(iOS 14.2, macOS 11.0, *), path.unsatisfiedReason == .localNetworkDenied {
                    self?.setLocalNetDenied(true)
                    finish("LOCAL_NETWORK_PERMISSION_DENIED|NWPath.localNetworkDenied")
                }
            }
        }
        conn.stateUpdateHandler = { [weak self] state in
            switch state {
            case .ready:
                self?.setLocalNetDenied(false)
                if let path = conn.currentPath {
                    lock.lock(); lastPathDiag = HttpEngine.describePath(path); lock.unlock()
                }
                finish(nil)
            case .waiting(let err):
                if let path = conn.currentPath {
                    let pDiag = HttpEngine.describePath(path)
                    lock.lock(); lastPathDiag = "\(pDiag)/\(err)"; lock.unlock()
                    if path.status == .unsatisfied {
                        if #available(iOS 14.2, macOS 11.0, *), path.unsatisfiedReason == .localNetworkDenied {
                            self?.setLocalNetDenied(true)
                            finish("LOCAL_NETWORK_PERMISSION_DENIED|NWPath.localNetworkDenied")
                            return
                        }
                    }
                }
                if case .posix(let code) = err, code == .EPERM || code == .EACCES {
                    self?.setLocalNetDenied(true)
                    finish("LOCAL_NETWORK_PERMISSION_DENIED|POSIX \(code.rawValue)")
                }
            case .failed(let err):
                lock.lock()
                if lastPathDiag.isEmpty { lastPathDiag = "nwErr=\(err)" }
                lock.unlock()
                if case .posix(let code) = err {
                    if code == .EPERM || code == .EACCES {
                        self?.setLocalNetDenied(true)
                        finish("LOCAL_NETWORK_PERMISSION_DENIED|POSIX \(code.rawValue)")
                    } else if code == .ECONNREFUSED {
                        finish("CONNECT_FAILED|端口 \(port) 拒绝连接 (ECONNREFUSED)")
                    } else {
                        finish(nil)
                    }
                } else {
                    finish(nil)
                }
            default:
                break
            }
        }
        conn.start(queue: probeQueue)
        probeQueue.asyncAfter(deadline: .now() + 0.9) {
            finish(nil)
        }
        #else
        completion(nil, "")
        #endif
    }

    func fetch(urlString: String, optionsJSON: String?, completion: @escaping (HttpResult) -> Void) {
        guard let url = URL(string: urlString),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host,
              !host.isEmpty,
              url.user == nil,
              url.password == nil else {
            DispatchQueue.main.async { completion(HttpResult(status: 0, text: "DEVICE_ADDRESS_REJECTED")) }
            return
        }

        let options = HttpEngine.parseOptions(optionsJSON)
        let timeoutMs = max(1500, min(120000, (options["timeoutMs"] as? NSNumber)?.doubleValue ?? 20000))
        let isPrivateLan = HttpEngine.isPrivateIPv4(host)
        let snap = isPrivateLan ? NetworkGateway.snapshot() : [:]
        let wifiIp = snap["localIp"] ?? ""
        let wifiSubnet = snap["subnet"] ?? ""
        let sameWifiSubnet = isPrivateLan && !wifiSubnet.isEmpty && host.hasPrefix("\(wifiSubnet).")
        let port = url.port ?? (scheme == "https" ? 443 : 80)

        if isPrivateLan {
            triggerLocalNetworkPermission()
        }

        let startAt = Date()
        let primarySession: URLSession
        if sameWifiSubnet {
            primarySession = wifiDirectSession
        } else if isPrivateLan {
            primarySession = lanSession
        } else {
            primarySession = defaultSession
        }

        executeRequest(
            url: url,
            host: host.lowercased(),
            options: options,
            timeoutMs: timeoutMs,
            session: primarySession
        ) { [weak self] primaryResult, primaryDiag in
            guard let self = self else {
                DispatchQueue.main.async { completion(primaryResult) }
                return
            }
            let elapsedMs = Int(Date().timeIntervalSince(startAt) * 1000)
            if primaryResult.status > 0 {
                self.onDiagnostic?("http \(host)\(url.path) -> \(primaryResult.status) (\(elapsedMs)ms)")
                DispatchQueue.main.async { completion(primaryResult) }
                return
            }
            self.onDiagnostic?("http-err \(host)\(url.path) [sameSub=\(sameWifiSubnet) en0=\(wifiIp.isEmpty ? "none" : wifiIp)] -> \(primaryResult.text) (\(primaryDiag)) \(elapsedMs)ms")

            guard isPrivateLan else {
                DispatchQueue.main.async { completion(primaryResult) }
                return
            }

            // 若局域网直连失败或超时：快速用 NWConnection 检查本地网络权限与路由接口，并在直连受阻时用 defaultSession 兜底一次！
            self.probeLanConnectivity(host: host, port: port) { probeErr, pathDiag in
                if !pathDiag.isEmpty {
                    self.onDiagnostic?("lan-probe \(host):\(port) -> \(probeErr ?? "ok") [\(pathDiag)]")
                }
                if let probeErr = probeErr {
                    DispatchQueue.main.async { completion(HttpResult(status: 0, text: probeErr)) }
                    return
                }
                if primaryResult.text == "CONNECT_FAILED" || primaryResult.text == "NETWORK_ERROR" {
                    let fallbackTimeout = min(timeoutMs, 2500)
                    self.executeRequest(
                        url: url,
                        host: host.lowercased(),
                        options: options,
                        timeoutMs: fallbackTimeout,
                        session: self.defaultSession
                    ) { fallbackResult, fallbackDiag in
                        if fallbackResult.status > 0 {
                            self.onDiagnostic?("http-fallback \(host)\(url.path) -> \(fallbackResult.status)")
                            DispatchQueue.main.async { completion(fallbackResult) }
                        } else {
                            let mergedDiag = [pathDiag, fallbackDiag].filter { !$0.isEmpty }.joined(separator: ", ")
                            let info = HttpEngine.formatFailure(code: fallbackResult.text, host: host, wifiIp: wifiIp, diag: mergedDiag)
                            DispatchQueue.main.async { completion(HttpResult(status: 0, text: info)) }
                        }
                    }
                    return
                }
                let mergedDiag = [pathDiag, primaryDiag].filter { !$0.isEmpty }.joined(separator: ", ")
                let info = HttpEngine.formatFailure(code: primaryResult.text, host: host, wifiIp: wifiIp, diag: mergedDiag)
                DispatchQueue.main.async { completion(HttpResult(status: 0, text: info)) }
            }
        }
    }

    private static func formatFailure(code: String, host: String, wifiIp: String, diag: String) -> String {
        var detail: [String] = ["目标 \(host)"]
        if !wifiIp.isEmpty {
            detail.append("手机Wi-Fi \(wifiIp)")
        } else {
            detail.append("未检测到局域网Wi-Fi")
        }
        if !diag.isEmpty { detail.append(diag) }
        return "\(code)|\(detail.joined(separator: "，"))"
    }

    private func executeRequest(
        url: URL,
        host: String,
        options: [String: Any],
        timeoutMs: Double,
        session: URLSession,
        completion: @escaping (HttpResult, String) -> Void
    ) {
        var request = URLRequest(url: url)
        request.httpMethod = (options["method"] as? String)?.uppercased() ?? "GET"
        request.timeoutInterval = max(1.5, timeoutMs / 1000.0)

        if let headers = options["headers"] as? [String: Any] {
            var hasExplicitCookie = false
            for (name, value) in headers {
                let text = String(describing: value)
                if name.lowercased() == "cookie" {
                    hasExplicitCookie = true
                    if text.isEmpty { continue }
                }
                request.setValue(text, forHTTPHeaderField: name)
            }
            if hasExplicitCookie {
                request.httpShouldHandleCookies = false
            }
        }
        if let body = options["body"] as? String {
            request.httpBody = body.data(using: .utf8)
        }

        let taskKey = UUID().uuidString
        let doneLock = NSLock()
        var finished = false
        let finishOnce: (HttpResult, String) -> Void = { [weak self] res, diag in
            doneLock.lock()
            if finished {
                doneLock.unlock()
                return
            }
            finished = true
            doneLock.unlock()

            if let self = self {
                self.taskLock.lock()
                let entry = self.activeTasks.removeValue(forKey: taskKey)
                self.taskLock.unlock()
                entry?.timer.cancel()
            }
            completion(res, diag)
        }

        let task = session.dataTask(with: request) { data, response, error in
            if let error = error {
                let ns = error as NSError
                let underlying = ns.userInfo[NSUnderlyingErrorKey] as? NSError
                let uStr = underlying.map { "\($0.domain):\($0.code)" } ?? ""
                let diag = "\(ns.domain):\(ns.code)\(uStr.isEmpty ? "" : "/\(uStr)")"
                finishOnce(HttpResult(status: 0, text: HttpEngine.failureCode(for: error)), diag)
            } else if let http = response as? HTTPURLResponse {
                finishOnce(HttpResult(status: http.statusCode, text: HttpEngine.decode(data)), "")
            } else {
                finishOnce(HttpResult(status: 0, text: "TLS_FAILED"), "no-http-response")
            }
        }

        let timer = DispatchWorkItem { [weak task] in
            task?.cancel()
            finishOnce(HttpResult(status: 0, text: "TIMEOUT"), "timeout \(Int(timeoutMs))ms")
        }

        taskLock.lock()
        activeTasks[taskKey] = (host: host, task: task, timer: timer)
        taskLock.unlock()

        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + timeoutMs / 1000.0, execute: timer)
        task.resume()
    }

    /// 丢弃某个设备的会话缓存，并立即取消该主机遗留的在途请求（防止旧探测/重连阻塞新登录）。
    func clearSession(host: String) {
        let cleanHost: String
        if let parsedHost = URL(string: host)?.host, !parsedHost.isEmpty {
            cleanHost = parsedHost.lowercased()
        } else {
            let noHttp = host.replacingOccurrences(of: "http://", with: "", options: .caseInsensitive)
            let noHttps = noHttp.replacingOccurrences(of: "https://", with: "", options: .caseInsensitive)
            let hostPort = noHttps.split(separator: "/").first.map(String.init) ?? ""
            cleanHost = (hostPort.split(separator: ":").first.map(String.init) ?? "").lowercased()
        }

        taskLock.lock()
        var toCancel: [(task: URLSessionDataTask, timer: DispatchWorkItem)] = []
        for (key, entry) in activeTasks {
            if cleanHost.isEmpty || entry.host == cleanHost {
                toCancel.append((entry.task, entry.timer))
                activeTasks.removeValue(forKey: key)
            }
        }
        taskLock.unlock()
        for item in toCancel {
            item.timer.cancel()
            item.task.cancel()
        }

        let cookies = HTTPCookieStorage.shared.cookies ?? []
        for cookie in cookies where cleanHost.isEmpty || cookie.domain.lowercased().contains(cleanHost) || cleanHost.contains(cookie.domain.lowercased()) {
            HTTPCookieStorage.shared.deleteCookie(cookie)
        }
        URLCache.shared.removeAllCachedResponses()
        if cleanHost.isEmpty {
            wifiDirectSession.configuration.httpCookieStorage?.removeCookies(since: .distantPast)
            lanSession.configuration.httpCookieStorage?.removeCookies(since: .distantPast)
            defaultSession.configuration.httpCookieStorage?.removeCookies(since: .distantPast)
        }
    }

    private static func isPrivateIPv4(_ host: String) -> Bool {
        let parts = host.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4, parts.allSatisfy({ (0...255).contains($0) }) else { return false }
        if parts[0] == 10 { return true }
        if parts[0] == 172 && (16...31).contains(parts[1]) { return true }
        if parts[0] == 192 && parts[1] == 168 { return true }
        return false
    }

    private static func parseOptions(_ json: String?) -> [String: Any] {
        guard let json = json, !json.isEmpty,
              let data = json.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data),
              let dictionary = object as? [String: Any] else {
            return [:]
        }
        return dictionary
    }

    private static func decode(_ data: Data?) -> String {
        guard let data = data, !data.isEmpty else { return "" }
        if let text = String(data: data, encoding: .utf8) { return text }
        // 部分 LuCI 页面仍是 GBK 系编码。
        let gb18030 = CFStringConvertEncodingToNSStringEncoding(
            CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue)
        )
        if let text = String(data: data, encoding: String.Encoding(rawValue: gb18030)) { return text }
        return String(data: data, encoding: .isoLatin1) ?? ""
    }

    private static func failureCode(for error: Error) -> String {
        let nsError = error as NSError
        let code = nsError.code
        if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? NSError,
           underlying.domain == NSPOSIXErrorDomain {
            if underlying.code == Int(EPERM) || underlying.code == Int(EACCES) {
                return "LOCAL_NETWORK_PERMISSION_DENIED"
            }
            if underlying.code == Int(EHOSTUNREACH) || underlying.code == Int(ENETUNREACH) {
                return "CONNECT_FAILED"
            }
        }
        switch code {
        case NSURLErrorTimedOut:
            return "TIMEOUT"
        case NSURLErrorCannotFindHost, -1006:
            return "DNS_FAILED"
        case NSURLErrorCannotConnectToHost, NSURLErrorNetworkConnectionLost, NSURLErrorNotConnectedToInternet:
            return "CONNECT_FAILED"
        case -1200, -1201, -1202, -1203, -1204, -1205, -1206:
            return "TLS_CERT_FAILED"
        case NSURLErrorCancelled:
            return "NETWORK_ERROR"
        default:
            return "NETWORK_ERROR"
        }
    }
}
