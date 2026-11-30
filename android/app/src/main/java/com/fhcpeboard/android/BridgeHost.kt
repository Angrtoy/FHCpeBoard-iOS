package com.fhcpeboard.android

import android.content.Context
import android.net.ConnectivityManager
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.Inet4Address

/**
 * Dual-WebView JS bridge implementing the exact `AndroidCore` (runtime WebView) and
 * `AndroidBoard` (page WebView) interfaces shared with iOS.
 */
class BridgeHost(
    private val context: Context,
    private val store: KeyValueStore,
    private val http: HttpEngine,
    private val onLoadHtml: (id: String, html: String) -> Unit
) {
    private val mainHandler = Handler(Looper.getMainLooper())
    var runtimeWebView: WebView? = null
    var pageWebView: WebView? = null

    val runtimeBridge = AndroidCoreBridge()
    val pageBridge = AndroidBoardBridge()

    fun sendNativeDone(id: String, result: String) {
        val payload = JSONObject().put("id", id).put("result", result).toString()
        callRuntime("window.__nativeDone", payload)
    }

    fun sendFetchText(id: String, status: Int, text: String) {
        val args = JSONArray().put(id).put(status).put(text).toString()
        mainHandler.post {
            runtimeWebView?.evaluateJavascript(
                "if (typeof window.__fetchText === 'function') { window.__fetchText.apply(null, $args); }",
                null
            )
        }
    }

    fun setActive(active: Boolean) {
        mainHandler.post {
            runtimeWebView?.evaluateJavascript(
                "window.__lanActive && window.__lanActive(${if (active) "true" else "false"});",
                null
            )
        }
    }

    private fun callRuntime(fnName: String, arg: String) {
        val args = JSONArray().put(arg).toString()
        mainHandler.post {
            runtimeWebView?.evaluateJavascript(
                "if (typeof $fnName === 'function') { $fnName.apply(null, $args); }",
                null
            )
        }
    }

    inner class AndroidCoreBridge {
        @JavascriptInterface
        fun fetch(id: String, url: String, optionsJson: String?) {
            http.fetch(url, optionsJson) { res ->
                sendFetchText(id, res.status, res.text)
            }
        }

        @JavascriptInterface
        fun evalJS(id: String, code: String) {
            mainHandler.post {
                val page = pageWebView
                if (page == null) {
                    sendNativeDone(id, "null")
                    return@post
                }
                val wrapped = "JSON.stringify((function(){$code})())"
                page.evaluateJavascript(wrapped) { raw ->
                    // WebView.evaluateJavascript returns a JSON-encoded string literal for JS strings.
                    val unwrapped = if (raw == null || raw == "null") {
                        "null"
                    } else {
                        try {
                            JSONArray("[$raw]").optString(0, "null")
                        } catch (_: Exception) {
                            raw
                        }
                    }
                    sendNativeDone(id, unwrapped)
                }
            }
        }

        @JavascriptInterface
        fun loadHTML(id: String, html: String) {
            mainHandler.post {
                onLoadHtml(id, html)
            }
        }

        @JavascriptInterface
        fun assetRead(name: String?): String {
            val clean = name?.trim()?.removePrefix("/") ?: return ""
            if (clean.isEmpty() || clean.contains("..") || clean.startsWith(".")) return ""
            return try {
                context.assets.open(clean).bufferedReader(Charsets.UTF_8).use { it.readText() }
            } catch (_: Exception) {
                ""
            }
        }

        @JavascriptInterface
        fun kcGet(key: String?): String = if (key.isNullOrEmpty()) "" else store.get(key)

        @JavascriptInterface
        fun kcSet(key: String?, value: String?) {
            if (!key.isNullOrEmpty()) store.set(key, value ?: "")
        }

        @JavascriptInterface
        fun kcRemove(key: String?) {
            if (!key.isNullOrEmpty()) store.remove(key)
        }

        @JavascriptInterface
        fun fileRead(path: String?): String {
            if (path.isNullOrBlank()) return ""
            return try {
                val file = File(path)
                val cacheRoot = context.cacheDir.canonicalPath
                if (!file.canonicalPath.startsWith(cacheRoot)) "" else file.readText(Charsets.UTF_8)
            } catch (_: Exception) {
                ""
            }
        }

        @JavascriptInterface
        fun fileRemove(path: String?) {
            if (path.isNullOrBlank()) return
            try {
                val file = File(path)
                val cacheRoot = context.cacheDir.canonicalPath
                if (file.canonicalPath.startsWith(cacheRoot)) file.delete()
            } catch (_: Exception) {
            }
        }

        @JavascriptInterface
        fun clearCaches(): Int {
            http.clearSession("")
            mainHandler.post {
                pageWebView?.clearCache(true)
                runtimeWebView?.clearCache(true)
            }
            return store.clearCaches()
        }

        @JavascriptInterface
        fun clearHttpSession(host: String?) {
            http.clearSession(host ?: "")
        }

        @JavascriptInterface
        fun nativePing(): String {
            var gateway = ""
            var subnet = ""
            try {
                val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                val lp = cm?.getLinkProperties(cm.activeNetwork)
                if (lp != null) {
                    val gw = lp.routes.firstOrNull { it.isDefaultRoute && it.gateway is Inet4Address }
                        ?.gateway?.hostAddress
                    if (!gw.isNullOrBlank()) {
                        gateway = gw
                        val parts = gw.split('.')
                        if (parts.size == 4) subnet = "${parts[0]}.${parts[1]}.${parts[2]}"
                    }
                    if (subnet.isEmpty()) {
                        val local = lp.linkAddresses.mapNotNull { it.address as? Inet4Address }
                            .firstOrNull { !it.isLoopbackAddress && it.isSiteLocalAddress }?.hostAddress
                        val parts = local?.split('.')
                        if (parts != null && parts.size == 4) {
                            subnet = "${parts[0]}.${parts[1]}.${parts[2]}"
                            if (gateway.isEmpty()) gateway = "$subnet.1"
                        }
                    }
                }
            } catch (_: Exception) {
            }
            return JSONObject()
                .put("ver", BuildConfig.BOARD_VERSION)
                .put("nativeCore", true)
                .put("platform", "android")
                .put("gateway", gateway)
                .put("subnet", subnet)
                .toString()
        }

        @JavascriptInterface
        fun log(text: String?) {
            Log.d(TAG, text ?: "")
        }

        @JavascriptInterface
        fun decodeSmsPdu(pdu: String?): String = SmsPduDecoder.decodeToJson(pdu)
    }

    inner class AndroidBoardBridge {
        @JavascriptInterface
        fun uiFlavor(): String = "coui"

        @JavascriptInterface
        fun postMessage(json: String?) {
            callRuntime("window.__onPageMessage", json ?: "{}")
        }

        @JavascriptInterface
        fun wifiCacheGet(scope: String?): String = store.wifiCacheGet(scope ?: "default")

        @JavascriptInterface
        fun wifiCacheSet(scope: String?, json: String?) {
            store.wifiCacheSet(scope ?: "default", json ?: "null")
        }
    }

    companion object {
        private const val TAG = "FHCpeBoard"
    }
}
