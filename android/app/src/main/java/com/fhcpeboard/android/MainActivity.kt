package com.fhcpeboard.android

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray

/**
 * Dual-WebView Android host matching iOS WebHostViewController:
 *   - hidden `runtimeView`: loads `https://appassets.androidplatform.net/assets/core.html`
 *   - visible `pageView`: renders the assembled UI HTML pushed via `AndroidCore.loadHTML`
 */
class MainActivity : AppCompatActivity() {
    private lateinit var runtimeView: WebView
    private lateinit var pageView: WebView
    private lateinit var bridge: BridgeHost
    private lateinit var assetLoader: WebViewAssetLoader

    private var pendingLoadId: String? = null
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null

    private val filePickerLauncher = registerForActivityResult(
        ActivityResultContracts.GetContent()
    ) { uri ->
        val cb = fileChooserCallback
        fileChooserCallback = null
        cb?.onReceiveValue(if (uri != null) arrayOf(uri) else null)
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        val store = KeyValueStore(this)
        val http = HttpEngine()

        bridge = BridgeHost(this, store, http) { id, html ->
            pendingLoadId = id
            pageView.loadDataWithBaseURL(
                ASSET_BASE_URL,
                html,
                "text/html",
                "UTF-8",
                null
            )
        }

        val root = FrameLayout(this)
        runtimeView = createWebView(isRuntime = true).apply {
            alpha = 0.01f
            isClickable = false
            isFocusable = false
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        }
        pageView = createWebView(isRuntime = false)

        bridge.runtimeWebView = runtimeView
        bridge.pageWebView = pageView

        root.addView(
            runtimeView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        )
        root.addView(
            pageView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        )
        setContentView(root)

        installBackHandler()
        runtimeView.loadUrl("${ASSET_BASE_URL}core.html")
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView(isRuntime: Boolean): WebView {
        return WebView(this).apply {
            overScrollMode = View.OVER_SCROLL_NEVER
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                cacheMode = WebSettings.LOAD_DEFAULT
                allowFileAccess = false
                allowContentAccess = true
                mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                mediaPlaybackRequiresUserGesture = false
            }

            if (isRuntime) {
                addJavascriptInterface(bridge.runtimeBridge, "AndroidCore")
                addJavascriptInterface(bridge.pageBridge, "AndroidBoard")
            } else {
                addJavascriptInterface(bridge.pageBridge, "AndroidBoard")
            }

            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest
                ): WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)

                override fun shouldOverrideUrlLoading(
                    view: WebView,
                    request: WebResourceRequest
                ): Boolean {
                    val uri = request.url ?: return false
                    if (uri.host == ASSET_HOST) return false
                    if (uri.scheme == "http" || uri.scheme == "https") {
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, uri))
                        } catch (_: Exception) {
                        }
                        return true
                    }
                    return false
                }

                override fun onPageFinished(view: WebView, url: String?) {
                    super.onPageFinished(view, url)
                    if (!isRuntime) {
                        val id = pendingLoadId ?: return
                        pendingLoadId = null
                        bridge.sendNativeDone(id, "true")
                    }
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onJsAlert(
                    view: WebView,
                    url: String?,
                    message: String?,
                    result: JsResult
                ): Boolean {
                    AlertDialog.Builder(this@MainActivity)
                        .setTitle("提示")
                        .setMessage(message ?: "")
                        .setPositiveButton("确定") { _, _ -> result.confirm() }
                        .setOnCancelListener { result.cancel() }
                        .show()
                    return true
                }

                override fun onJsConfirm(
                    view: WebView,
                    url: String?,
                    message: String?,
                    result: JsResult
                ): Boolean {
                    AlertDialog.Builder(this@MainActivity)
                        .setTitle("确认操作")
                        .setMessage(message ?: "")
                        .setNegativeButton("取消") { _, _ -> result.cancel() }
                        .setPositiveButton("确定") { _, _ -> result.confirm() }
                        .setOnCancelListener { result.cancel() }
                        .show()
                    return true
                }

                override fun onJsPrompt(
                    view: WebView,
                    url: String?,
                    message: String?,
                    defaultValue: String?,
                    result: JsPromptResult
                ): Boolean {
                    val input = EditText(this@MainActivity).apply {
                        setText(defaultValue ?: "")
                    }
                    AlertDialog.Builder(this@MainActivity)
                        .setTitle(message ?: "")
                        .setView(input)
                        .setNegativeButton("取消") { _, _ -> result.cancel() }
                        .setPositiveButton("确定") { _, _ -> result.confirm(input.text.toString()) }
                        .setOnCancelListener { result.cancel() }
                        .show()
                    return true
                }

                override fun onShowFileChooser(
                    webView: WebView,
                    filePathCallback: ValueCallback<Array<Uri>>,
                    fileChooserParams: FileChooserParams
                ): Boolean {
                    fileChooserCallback?.onReceiveValue(null)
                    fileChooserCallback = filePathCallback
                    val mime = fileChooserParams.acceptTypes.firstOrNull { it.isNotBlank() } ?: "image/*"
                    filePickerLauncher.launch(mime)
                    return true
                }
            }
        }
    }

    private fun installBackHandler() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                pageView.evaluateJavascript("window.lanHandleBack ? window.lanHandleBack() : 'none'") { raw ->
                    val handled = try {
                        JSONArray("[$raw]").optString(0, "none")
                    } catch (_: Exception) {
                        "none"
                    }
                    if (handled == "none" || handled == "null" || handled.isEmpty()) {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        })
    }

    override fun onResume() {
        super.onResume()
        runtimeView.onResume()
        pageView.onResume()
        bridge.setActive(true)
    }

    override fun onPause() {
        bridge.setActive(false)
        pageView.onPause()
        runtimeView.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        fileChooserCallback?.onReceiveValue(null)
        fileChooserCallback = null
        pageView.destroy()
        runtimeView.destroy()
        super.onDestroy()
    }

    companion object {
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val ASSET_BASE_URL = "https://$ASSET_HOST/assets/"
    }
}
