import UIKit
import WebKit

/// 双 WebView 宿主：结构与 Android 版一一对应。
///
///   runtime（不可见）  加载 app://local/core.html —— 桥接垫片 + 协议栈 + 轮询
///        │  boot() 拼好完整 UI HTML，调用 AndroidCore.loadHTML
///        ▼
///   page（可见）       loadHTMLString(拼接后的 fhcpeweb.html)
///        │  AndroidBoard.postMessage → 回到 runtime.__onPageMessage
///        ▼
///   runtime 通过 __nevalJS 把数据推送进 page 的 UI 函数
final class WebHostViewController: UIViewController {
    private var runtime: WKWebView!
    private var page: WKWebView!
    private var runtimeBridge: BridgeHost!
    private var pageBridge: BridgeHost!
    private var pendingLoadID: String?

    // 真机诊断：启动看门狗 + 屏幕日志面板。
    private var bootTimer: Timer?
    private var didRenderPage = false
    private var diagLines: [String] = []
    private lazy var diagLabel: UILabel = {
        let label = UILabel()
        label.translatesAutoresizingMaskIntoConstraints = false
        label.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        label.textColor = .systemGreen
        label.backgroundColor = UIColor.black.withAlphaComponent(0.82)
        label.numberOfLines = 0
        label.isHidden = true
        label.textAlignment = .left
        label.lineBreakMode = .byWordWrapping
        return label
    }()

    private var versionString: String {
        (Bundle.main.object(forInfoDictionaryKey: "FHCpeBoardVersion") as? String)
            ?? (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
            ?? "1.4.3"
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        buildWebViews()
        installDiagnostics()
        installLifecycleObservers()
        HttpEngine.shared.onDiagnostic = { [weak self] text in
            DispatchQueue.main.async { self?.logDiagnostic(text) }
        }
        HttpEngine.shared.triggerLocalNetworkPermission()
        loadRuntime()
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    private func installLifecycleObservers() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleWillResignActive),
            name: UIApplication.willResignActiveNotification,
            object: nil
        )
    }

    @objc private func handleDidBecomeActive() {
        setAppActive(true)
    }

    @objc private func handleWillResignActive() {
        setAppActive(false)
    }

    func setAppActive(_ active: Bool) {
        let flag = active ? "true" : "false"
        if active {
            let netJS = "window.__IOS_NET = \(jsLiteral(NetworkGateway.snapshot()));"
            runtime?.evaluateJavaScript(netJS) { _, _ in }
        }
        runtime?.evaluateJavaScript("window.__lanActive && window.__lanActive(\(flag));") { _, _ in }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        page.frame = view.bounds
        runtime.frame = CGRect(x: 0, y: 0, width: 1, height: 1)
    }

    // MARK: - 组装

    private func buildWebViews() {
        runtimeBridge = BridgeHost(role: .runtime)
        pageBridge = BridgeHost(role: .page)

        // DiagHook 必须排在最前：其余脚本抛错时它已经就位。
        let diag = bundleScript(named: "DiagHook")
        let runtimeScripts: [String] = [
            diag,
            "window.__IOS_KV = \(jsLiteral(KeyValueStore.snapshot()));",
            "window.__IOS_ASSETS = \(jsLiteral(loadAssetTexts()));",
            "window.__IOS_VERSION = \(jsLiteral(versionString));",
            "window.__IOS_NET = \(jsLiteral(NetworkGateway.snapshot()));",
            "window.__IOS_LS = \(jsLiteral(localStorageSnapshot()));",
            bundleScript(named: "StorageShim"),
            bundleScript(named: "SmsPdu"),
            bundleScript(named: "ShimRuntime")
        ]

        let wifi = wifiCacheSnapshot()
        let pageScripts: [String] = [
            diag,
            "window.__IOS_WIFI = \(jsLiteral(wifi));",
            "window.__IOS_LS = \(jsLiteral(localStorageSnapshot()));",
            bundleScript(named: "StorageShim"),
            bundleScript(named: "ShimPage")
        ]

        runtime = makeWebView(bridge: runtimeBridge, scripts: runtimeScripts, opaque: false)
        page = makeWebView(bridge: pageBridge, scripts: pageScripts, opaque: true)
        page.navigationDelegate = self
        page.uiDelegate = self
        runtime.navigationDelegate = self
        runtime.uiDelegate = self

        pageBridge.runtime = runtime
        runtimeBridge.page = page
        runtimeBridge.runtime = runtime

        runtimeBridge.onDiagnostic = { [weak self] text in self?.logDiagnostic(text) }
        pageBridge.onDiagnostic = { [weak self] text in self?.logDiagnostic(text) }

        // loadhtml 由 runtime（core.html 的 AndroidCore.loadHTML）发出，
        // 因此必须挂在 runtimeBridge 上——挂到 pageBridge 会永远收不到。
        runtimeBridge.onLoadHTML = { [weak self] id, html in
            guard let self = self else { return }
            self.didRenderPage = true
            self.bootTimer?.invalidate()
            self.bootTimer = nil
            self.pendingLoadID = id
            self.page.loadHTMLString(html, baseURL: AssetSchemeHandler.baseURL)
        }

        // runtime 置于顶层左上角 1x1 不可交互透明像素，避免被不透明 page 100% 遮挡后被 iOS WebKit 降频节流。
        runtime.alpha = 0.01
        runtime.isUserInteractionEnabled = false
        view.addSubview(page)
        view.addSubview(runtime)
    }

    private func makeWebView(bridge: BridgeHost, scripts: [String], opaque: Bool) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        if !WKWebView.handlesURLScheme(AssetSchemeHandler.scheme) {
            configuration.setURLSchemeHandler(AssetSchemeHandler(), forURLScheme: AssetSchemeHandler.scheme)
        }
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true

        let controller = WKUserContentController()
        controller.add(bridge, name: BridgeHost.handlerName)
        for source in scripts where !source.isEmpty {
            controller.addUserScript(
                WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true)
            )
        }
        configuration.userContentController = controller

        let webView = WKWebView(frame: view.bounds, configuration: configuration)
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsLinkPreview = false
        // 页面自带 env(safe-area-inset-*) 处理（viewport-fit=cover），
        // 因此关掉 WebView 层级的自动内缩，避免出现双份留白。
        webView.isOpaque = opaque
        webView.backgroundColor = opaque ? .systemBackground : .clear

        if #available(iOS 16.4, *) {
            webView.isInspectable = true   // Safari 远程调试，真机排查用
        }
        return webView
    }

    private func loadRuntime() {
        let coreURL = AssetSchemeHandler.baseURL.appendingPathComponent("core.html")
        logDiagnostic("loading runtime: \(coreURL.absoluteString)")
        runtime.load(URLRequest(url: coreURL))

        // 8 秒内可见页没有收到任何 HTML → 判定启动失败，弹出诊断面板。
        bootTimer = Timer.scheduledTimer(withTimeInterval: 8, repeats: false) { [weak self] _ in
            guard let self = self else { return }
            if !self.didRenderPage {
                self.logDiagnostic("BOOT TIMEOUT: runtime 未在 8s 内产出页面")
                self.showDiagnostics()
            }
        }
    }

    // MARK: - 诊断面板

    private func installDiagnostics() {
        view.addSubview(diagLabel)
        let top = view.safeAreaLayoutGuide.topAnchor
        NSLayoutConstraint.activate([
            diagLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 8),
            diagLabel.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -8),
            diagLabel.topAnchor.constraint(equalTo: top, constant: 8),
            diagLabel.bottomAnchor.constraint(lessThanOrEqualTo: view.bottomAnchor, constant: -8)
        ])
        // 三指长按 2 秒手动唤出诊断面板（正常启动时隐藏）。
        let gesture = UILongPressGestureRecognizer(target: self, action: #selector(showDiagnostics))
        gesture.numberOfTouchesRequired = 3
        gesture.minimumPressDuration = 2
        view.addGestureRecognizer(gesture)
    }

    private func logDiagnostic(_ text: String) {
        NSLog("[FHCpeBoard] %@", text)
        diagLines.append(text)
        if diagLines.count > 60 { diagLines.removeFirst(diagLines.count - 60) }
        diagLabel.text = diagLines.joined(separator: "\n")
    }

    @objc private func showDiagnostics() {
        diagLabel.isHidden = false
        view.bringSubviewToFront(diagLabel)
    }

    // MARK: - 资源

    private func assetRoot() -> URL? {
        Bundle.main.resourceURL?.appendingPathComponent("assets", isDirectory: true)
    }

    /// 读出 assets 目录下所有文本资源，作为 `AndroidCore.assetRead` 的同步数据源。
    private func loadAssetTexts() -> [String: String] {
        guard let root = assetRoot(),
              let names = try? FileManager.default.contentsOfDirectory(atPath: root.path) else {
            logDiagnostic("ASSETS DIR MISSING: \(assetRoot()?.path ?? "nil")")
            return [:]
        }
        var map: [String: String] = [:]
        for name in names where !name.hasPrefix(".") {
            let url = root.appendingPathComponent(name)
            guard let text = try? String(contentsOf: url, encoding: .utf8) else { continue }
            map[name] = text
        }
        logDiagnostic("assets loaded: \(map.count) files")
        return map
    }

    private func bundleScript(named name: String) -> String {
        guard let url = Bundle.main.url(forResource: name, withExtension: "js"),
              let text = try? String(contentsOf: url, encoding: .utf8) else {
            logDiagnostic("MISSING SCRIPT: \(name).js")
            return ""
        }
        return text
    }

    /// 上次持久化的 Web 存储快照（localStorage / sessionStorage 垫片的数据源）。
    private func localStorageSnapshot() -> [String: Any] {
        guard let raw = KeyValueStore.get("LOCAL_STORAGE_V1"),
              let data = raw.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data),
              let dictionary = object as? [String: Any] else {
            return [:]
        }
        return dictionary
    }

    private func wifiCacheSnapshot() -> [String: String] {
        var result: [String: String] = [:]
        let prefix = "WIFI_CACHE_"
        for (key, value) in KeyValueStore.snapshot() where key.hasPrefix(prefix) {
            result[String(key.dropFirst(prefix.count))] = value
        }
        return result
    }

    private func jsLiteral(_ object: Any) -> String {
        if let text = object as? String {
            guard let data = try? JSONSerialization.data(withJSONObject: [text], options: []),
                  let arrayJSON = String(data: data, encoding: .utf8),
                  arrayJSON.count >= 2 else {
                return "\"\""
            }
            let inner = String(arrayJSON.dropFirst().dropLast())
            return inner
                .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
                .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        }
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: []),
              let text = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        // JSON 合法但 JS 字符串字面量非法：这两个字符会让整段注入脚本 SyntaxError。
        return text
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    }
}

// MARK: - 导航回调

extension WebHostViewController: WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if webView === runtime {
            logDiagnostic("runtime didFinish")
        } else if webView === page {
            resolvePendingLoad(result: "true")
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        logDiagnostic("\(webView === runtime ? "runtime" : "page") didFail: \(error.localizedDescription)")
        if webView === page { resolvePendingLoad(result: "null") }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        logDiagnostic("\(webView === runtime ? "runtime" : "page") provisionalFail: \(error.localizedDescription)")
        if webView === page { resolvePendingLoad(result: "null") }
    }

    private func resolvePendingLoad(result: String) {
        guard let id = pendingLoadID else { return }
        pendingLoadID = nil
        pageBridge.sendNativeDone(id: id, result: result)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        // UI 包全部本地资源；主框架只允许 app:// 导航，其余交给系统浏览器。
        let scheme = navigationAction.request.url?.scheme?.lowercased()
        if navigationAction.targetFrame?.isMainFrame == true,
           let scheme = scheme,
           scheme != AssetSchemeHandler.scheme,
           scheme != "about" {
            if let url = navigationAction.request.url, scheme == "http" || scheme == "https" {
                UIApplication.shared.open(url)
            }
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }
}

// MARK: - 原生弹窗（alert / confirm / prompt，否则 WKWebView 中 confirm 永远返回 false）

extension WebHostViewController: WKUIDelegate {
    private func topPresenter() -> UIViewController? {
        guard view.window != nil else { return nil }
        var top: UIViewController = self
        while let presented = top.presentedViewController, !presented.isBeingDismissed {
            top = presented
        }
        return top
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        guard let presenter = topPresenter() else {
            completionHandler()
            return
        }
        let alert = UIAlertController(title: "提示", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler() })
        presenter.present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        guard let presenter = topPresenter() else {
            completionHandler(false)
            return
        }
        let alert = UIAlertController(title: "确认操作", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
        presenter.present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        guard let presenter = topPresenter() else {
            completionHandler(nil)
            return
        }
        let alert = UIAlertController(title: prompt, message: nil, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in
            completionHandler(alert.textFields?.first?.text)
        })
        presenter.present(alert, animated: true)
    }
}
