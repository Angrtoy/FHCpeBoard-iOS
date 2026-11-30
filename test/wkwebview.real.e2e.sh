#!/usr/bin/env bash
# Compiles the REAL Swift iOS bridge (AssetSchemeHandler + BridgeHost + HttpEngine + KeyValueStore)
# against macOS Apple WebKit (same WebKit engine as iOS) and runs full interactive + cold-restart
# E2E verification against the live QWRT router (http://192.168.1.1).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
TMP_DIR="$(mktemp -d /tmp/fhcpe_wk_e2e.XXXXXX)"
trap 'rm -rf "$TMP_DIR"' EXIT

cat << 'SWIFT_EOF' > "$TMP_DIR/main.swift"
import AppKit
import WebKit

let repoRoot = URL(fileURLWithPath: CommandLine.arguments[1])
let assetsDir = repoRoot.appendingPathComponent("FHCpeBoard/assets")
let webDir = repoRoot.appendingPathComponent("FHCpeBoard/Web")
let targetHost = ProcessInfo.processInfo.environment["AIR6_TEST_HOST"] ?? "192.168.1.1"

func jsLiteral(_ object: Any) -> String {
    if let text = object as? String {
        let data = try! JSONSerialization.data(withJSONObject: [text], options: [])
        let arrayJSON = String(data: data, encoding: .utf8)!
        return String(arrayJSON.dropFirst().dropLast())
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    }
    let data = try! JSONSerialization.data(withJSONObject: object, options: [])
    return String(data: data, encoding: .utf8)!
        .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
        .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
}

func loadAssets() -> [String: String] {
    var map: [String: String] = [:]
    for name in try! FileManager.default.contentsOfDirectory(atPath: assetsDir.path) where !name.hasPrefix(".") {
        if let t = try? String(contentsOf: assetsDir.appendingPathComponent(name), encoding: .utf8) {
            map[name] = t
        }
    }
    return map
}

func readWeb(_ name: String) -> String {
    try! String(contentsOf: webDir.appendingPathComponent(name + ".js"), encoding: .utf8)
}

final class LocalAssetSchemeHandler: NSObject, WKURLSchemeHandler {
    private var stopped = Set<ObjectIdentifier>()
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        let tid = ObjectIdentifier(task)
        guard let url = task.request.url else { return }
        var rel = url.path
        if rel.isEmpty || rel == "/" { rel = "/core.html" }
        while rel.hasPrefix("/") { rel.removeFirst() }
        let fileURL = assetsDir.appendingPathComponent(rel)
        let data = (try? Data(contentsOf: fileURL)) ?? Data()
        let resp = HTTPURLResponse(
            url: url,
            statusCode: data.isEmpty ? 404 : 200,
            httpVersion: "HTTP/1.1",
            headerFields: [
                "Content-Type": AssetSchemeHandler.contentType(for: fileURL.pathExtension),
                "Content-Length": String(data.count),
                "Cache-Control": "no-cache"
            ]
        )!
        task.didReceive(resp)
        task.didReceive(data)
        task.didFinish()
        stopped.remove(tid)
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        stopped.insert(ObjectIdentifier(task))
    }
}

final class Runner: NSObject, WKNavigationDelegate {
    var runtimeBridge: BridgeHost!
    var pageBridge: BridgeHost!
    var runtime: WKWebView!
    var page: WKWebView!
    var pendingLoadID: String?
    var diags: [String] = []
    var failed = 0
    var passed = 0
    var phase = 1 // 1 = fresh boot + login + all tabs/modals; 2 = cold restart auto-login

    func check(_ name: String, _ ok: Bool, _ detail: String = "") {
        if ok { passed += 1; print("  ok   \(name)") }
        else { failed += 1; print("  FAIL \(name)\(detail.isEmpty ? "" : " -> " + detail)") }
    }

    func mountWebViews() {
        runtimeBridge = BridgeHost(role: .runtime)
        pageBridge = BridgeHost(role: .page)
        let diag = readWeb("DiagHook")
        let rtScripts = [
            diag,
            "window.__IOS_KV = \(jsLiteral(KeyValueStore.snapshot()));",
            "window.__IOS_ASSETS = \(jsLiteral(loadAssets()));",
            "window.__IOS_VERSION = \(jsLiteral("1.4.3-local-57"));",
            "window.__IOS_NET = \(jsLiteral(NetworkGateway.snapshot()));",
            "window.__IOS_LS = {};",
            readWeb("StorageShim"),
            readWeb("SmsPdu"),
            readWeb("ShimRuntime")
        ]
        let pgScripts = [
            diag,
            "window.__IOS_WIFI = {};",
            "window.__IOS_LS = {};",
            readWeb("StorageShim"),
            readWeb("ShimPage")
        ]

        func makeWV(_ bridge: BridgeHost, _ scripts: [String]) -> WKWebView {
            let cfg = WKWebViewConfiguration()
            cfg.setURLSchemeHandler(LocalAssetSchemeHandler(), forURLScheme: AssetSchemeHandler.scheme)
            cfg.defaultWebpagePreferences.allowsContentJavaScript = true
            let ucc = WKUserContentController()
            ucc.add(bridge, name: BridgeHost.handlerName)
            for s in scripts {
                ucc.addUserScript(WKUserScript(source: s, injectionTime: .atDocumentStart, forMainFrameOnly: true))
            }
            cfg.userContentController = ucc
            return WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 844), configuration: cfg)
        }

        runtime = makeWV(runtimeBridge, rtScripts)
        page = makeWV(pageBridge, pgScripts)
        runtime.navigationDelegate = self
        page.navigationDelegate = self

        pageBridge.runtime = runtime
        runtimeBridge.page = page
        runtimeBridge.runtime = runtime

        runtimeBridge.onDiagnostic = { [weak self] t in self?.diags.append("rt:" + t) }
        pageBridge.onDiagnostic = { [weak self] t in self?.diags.append("pg:" + t) }
        runtimeBridge.onLoadHTML = { [weak self] id, html in
            guard let self = self else { return }
            if self.phase == 1 {
                self.check("WKWebView runtime 首次启动成功回调 loadHTML", html.count > 100000)
            }
            self.pendingLoadID = id
            self.page.loadHTMLString(html, baseURL: AssetSchemeHandler.baseURL)
        }

        runtime.load(URLRequest(url: AssetSchemeHandler.baseURL.appendingPathComponent("core.html")))
    }

    func start() {
        _ = KeyValueStore.clearAll()
        mountWebViews()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === page, let id = pendingLoadID else { return }
        pendingLoadID = nil
        pageBridge.sendNativeDone(id: id, result: "true")
        if phase == 1 {
            // ZERO manual IP typing! Wait for automatic LAN discovery + passwordless auto-login!
            DispatchQueue.main.asyncAfter(deadline: .now() + 4.5) { self.stepVerifyAutoDiscoveryAndOverview() }
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 3.5) { self.stepVerifyColdAutoLogin() }
        }
    }

    func stepVerifyAutoDiscoveryAndOverview() {
        page.evaluateJavaScript("""
        (function(){
            return JSON.stringify({
                device: document.body.dataset.lanDevice,
                loginOpen: document.getElementById('localLoginModal')?.classList.contains('active'),
                operator: document.getElementById('operator')?.textContent,
                dlAmbr: document.getElementById('dlAmbr')?.textContent,
                ulAmbr: document.getElementById('ulAmbr')?.textContent,
                qci: document.getElementById('qciVal')?.textContent,
                cpu: document.getElementById('lanRuntimeCpu')?.textContent,
                ram: document.getElementById('lanRuntimeRam')?.textContent,
                kernel: document.getElementById('air6Kernel')?.textContent,
                baseband: document.getElementById('air6Baseband')?.textContent,
                imei: document.getElementById('setImei')?.textContent,
                imsiVisible: document.getElementById('setImsi')?.closest('.ios-row')?.style.display !== 'none',
                iccidTitle: document.getElementById('setSn')?.closest('.ios-row')?.querySelector('.row-main-title')?.textContent,
                macVisible: document.getElementById('setMac')?.closest('.ios-row')?.style.display !== 'none',
                ledVisible: document.getElementById('ledToggleSwitch')?.closest('.ios-row')?.style.display !== 'none',
                netMaintVisible: document.getElementById('air6AdvancedRow_netmaint')?.style.display !== 'none',
                smsTabVisible: document.getElementById('smsTabBtn')?.style.display !== 'none',
                wifiSummary: document.getElementById('wifiSummaryText')?.textContent,
                clientCountText: document.getElementById('clientCountText')?.textContent,
                wan: document.getElementById('setWanIp')?.textContent,
                cfun: document.getElementById('air6AdvancedStatus_cfun')?.textContent,
                usb: document.getElementById('air6AdvancedStatus_usb')?.textContent
            });
        })()
        """) { res, _ in
            let s = (res as? String) ?? ""
            self.check("开局零输入自动发现实机 192.168.1.1 并直连首页 (无需手动填 192.168.8.1)",
                       s.contains("\"device\":\"air6\"") && s.contains("\"loginOpen\":false") && s.contains("6.18") && s.contains("V86.P56"), s)
            self.check("签约下行/上行与 QCI 真实显示 (非 --)",
                       !s.contains("\"dlAmbr\":\"--") && !s.contains("\"ulAmbr\":\"--") && !s.contains("\"qci\":\"--\""), s)
            self.check("补全项全部显示：短信 Tab / 指示灯 / 网络维护 / IMSI / SIM ICCID / MAC / Wi-Fi 摘要",
                       s.contains("\"smsTabVisible\":true") && s.contains("\"ledVisible\":true") && s.contains("\"netMaintVisible\":true") &&
                       s.contains("\"imsiVisible\":true") && s.contains("SIM ICCID") && s.contains("\"macVisible\":true") && s.contains("MTK_MLO"), s)
            self.check("控制页摘要就绪 (CFUN/USB/终端数)",
                       !s.contains("读取中") && s.contains("全功能") && (s.contains("EP") || s.contains("RC")) && s.contains("台设备"), s)
            self.page.evaluateJavaScript("window.switchPage('neighbor'); window.openWifiModal();") { _, _ in
                DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { self.stepVerifyWifiAndAt() }
            }
        }
    }

    func stepVerifyWifiAndAt() {
        page.evaluateJavaScript("""
        (function(){
            var wifi = document.getElementById('air6WifiNetworks')?.textContent || '';
            var cellsHtml = document.getElementById('servingCellsContainer')?.textContent || '';
            window.closeAir6Control();
            window.sendToScriptable('sendAtCommand', { cmd: 'AT+CGMR' });
            return JSON.stringify({ hasMlo: wifi.includes('MTK_MLO'), hasOneClickLock: cellsHtml.includes('锁定此小区') });
        })()
        """) { res, _ in
            let s = (res as? String) ?? ""
            self.check("邻区页支持一键锁定此小区且 Wi-Fi 7 MLO (MTK_MLO) 正常",
                       s.contains("\"hasMlo\":true") && s.contains("\"hasOneClickLock\":true"), s)
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { self.stepColdRestart() }
        }
    }

    func stepColdRestart() {
        phase = 2
        mountWebViews()
    }

    func stepVerifyColdAutoLogin() {
        page.evaluateJavaScript("""
        (function(){
            return JSON.stringify({
                device: document.body.dataset.lanDevice,
                loginOpen: document.getElementById('localLoginModal')?.classList.contains('active'),
                operator: document.getElementById('operator')?.textContent,
                kernel: document.getElementById('air6Kernel')?.textContent
            });
        })()
        """) { res, _ in
            let s = (res as? String) ?? ""
            self.check("冷重启免密自动重登成功 (无需重弹登录框)",
                       s.contains("\"device\":\"air6\"") && s.contains("\"loginOpen\":false") && s.contains("6.18"), s)
            let realErrors = self.diags.filter { $0.contains("[error]") || $0.contains("[reject]") }
            self.check("真实 Apple WKWebView 全程零 JS 异常", realErrors.isEmpty, realErrors.joined(separator: "; "))
            print("\n=== Apple WKWebView + Swift 原生壳全流程验收: \(self.passed) 通过, \(self.failed) 失败 ===\n")
            exit(self.failed == 0 ? 0 : 1)
        }
    }
}

let app = NSApplication.shared
let runner = Runner()
runner.start()
DispatchQueue.main.asyncAfter(deadline: .now() + 25.0) {
    print("FAIL: GLOBAL TIMEOUT 25s")
    exit(1)
}
RunLoop.main.run()
SWIFT_EOF

swiftc "$TMP_DIR/main.swift" \
  "$ROOT_DIR/FHCpeBoard/Web/AssetSchemeHandler.swift" \
  "$ROOT_DIR/FHCpeBoard/Web/BridgeHost.swift" \
  "$ROOT_DIR/FHCpeBoard/Core/HttpEngine.swift" \
  "$ROOT_DIR/FHCpeBoard/Core/KeyValueStore.swift" \
  "$ROOT_DIR/FHCpeBoard/Core/NetworkGateway.swift" \
  -framework AppKit -framework WebKit -o "$TMP_DIR/wk_e2e"

"$TMP_DIR/wk_e2e" "$ROOT_DIR"
