package com.fhcpeboard.android

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.ConnectException
import java.net.CookieManager
import java.net.CookiePolicy
import java.net.HttpCookie
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.SocketTimeoutException
import java.net.URI
import java.net.URL
import java.net.UnknownHostException
import java.nio.charset.Charset
import java.util.concurrent.Executors
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException

data class HttpResult(val status: Int, val text: String)

/**
 * Native HTTP transport backing `AndroidCore.fetch(id, url, optionsJson)` for
 * FiberHome, Air6 cmodem, Air6 EG (/cgi-bin/air6-api), and Air6 QWRT (/cgi-bin/air6-modem-api + /ubus).
 */
class HttpEngine {
    private val executor = Executors.newCachedThreadPool()
    private val cookieManager = CookieManager(null, CookiePolicy.ACCEPT_ALL)
    private val cookieLock = Any()

    fun fetch(urlString: String, optionsJson: String?, callback: (HttpResult) -> Unit) {
        executor.execute {
            val result = executeSync(urlString, optionsJson)
            callback(result)
        }
    }

    fun clearSession(host: String) {
        synchronized(cookieLock) {
            val store = cookieManager.cookieStore
            if (host.isBlank()) {
                store.removeAll()
                return
            }
            val cleanHost = host
                .removePrefix("http://")
                .removePrefix("https://")
                .substringBefore('/')
                .substringBefore(':')
                .lowercase()
            val toRemove = mutableListOf<Pair<URI?, HttpCookie>>()
            for (uri in store.urIs) {
                for (cookie in store.get(uri)) {
                    val domain = (cookie.domain ?: uri.host ?: "").lowercase()
                    if (domain.contains(cleanHost) || cleanHost.contains(domain)) {
                        toRemove.add(uri to cookie)
                    }
                }
            }
            for ((uri, cookie) in toRemove) {
                store.remove(uri, cookie)
            }
        }
    }

    private fun executeSync(urlString: String, optionsJson: String?): HttpResult {
        val parsedUrl: URL
        val parsedUri: URI
        try {
            parsedUrl = URL(urlString)
            parsedUri = parsedUrl.toURI()
        } catch (_: Exception) {
            return HttpResult(0, "DEVICE_ADDRESS_REJECTED")
        }

        val scheme = parsedUrl.protocol.lowercase()
        val host = parsedUrl.host
        if ((scheme != "http" && scheme != "https") || host.isNullOrBlank() || !parsedUrl.userInfo.isNullOrEmpty()) {
            return HttpResult(0, "DEVICE_ADDRESS_REJECTED")
        }

        val opts = try {
            if (optionsJson.isNullOrBlank()) JSONObject() else JSONObject(optionsJson)
        } catch (_: Exception) {
            JSONObject()
        }

        val method = opts.optString("method", "GET").uppercase().ifBlank { "GET" }
        val timeoutMs = opts.optInt("timeoutMs", 60000).coerceIn(1500, 300000)
        val headersObj = opts.optJSONObject("headers")
        val hasBody = opts.has("body") && !opts.isNull("body")
        val bodyStr = if (hasBody) opts.optString("body", "") else null

        var conn: HttpURLConnection? = null
        try {
            val isPrivateLan = isPrivateIPv4(host)
            val opened = if (isPrivateLan) parsedUrl.openConnection(Proxy.NO_PROXY) else parsedUrl.openConnection()
            conn = (opened as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = minOf(timeoutMs, 10000)
                readTimeout = timeoutMs
                useCaches = false
                instanceFollowRedirects = true
                doInput = true
                if (isPrivateLan) setRequestProperty("Connection", "close")
            }

            var hasExplicitCookie = false
            if (headersObj != null) {
                val keys = headersObj.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    val v = headersObj.optString(k, "")
                    if (k.equals("cookie", ignoreCase = true)) {
                        hasExplicitCookie = true
                        if (v.isEmpty()) continue
                    }
                    conn.setRequestProperty(k, v)
                }
            }

            if (!hasExplicitCookie) {
                val cookieHeader = synchronized(cookieLock) {
                    val cookies = cookieManager.cookieStore.get(parsedUri)
                    if (cookies.isNotEmpty()) cookies.joinToString("; ") { "${it.name}=${it.value}" } else null
                }
                if (!cookieHeader.isNullOrEmpty()) {
                    conn.setRequestProperty("Cookie", cookieHeader)
                }
            }

            if (bodyStr != null) {
                val payload = bodyStr.toByteArray(Charsets.UTF_8)
                conn.doOutput = true
                conn.setFixedLengthStreamingMode(payload.size)
                conn.outputStream.use { it.write(payload) }
            }

            val status = conn.responseCode

            // Persist Set-Cookie headers when using jar mode.
            val headerFields = conn.headerFields
            if (!headerFields.isNullOrEmpty()) {
                synchronized(cookieLock) {
                    try {
                        cookieManager.put(parsedUri, headerFields)
                    } catch (_: Exception) {
                    }
                }
            }

            val stream = if (status in 200..399) conn.inputStream else conn.errorStream
            val bytes = if (stream != null) {
                stream.use { input ->
                    val out = ByteArrayOutputStream()
                    val buf = ByteArray(8192)
                    var total = 0
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        total += n
                        if (total > MAX_BODY_BYTES) break
                        out.write(buf, 0, n)
                    }
                    out.toByteArray()
                }
            } else {
                ByteArray(0)
            }
            return HttpResult(status, decodeBody(bytes))
        } catch (e: UnknownHostException) {
            return HttpResult(0, "DNS_FAILED")
        } catch (e: ConnectException) {
            return HttpResult(0, "CONNECT_FAILED")
        } catch (e: SocketTimeoutException) {
            return HttpResult(0, "TIMEOUT")
        } catch (e: SSLHandshakeException) {
            return HttpResult(0, "TLS_CERT_FAILED")
        } catch (e: SSLException) {
            return HttpResult(0, "TLS_FAILED")
        } catch (e: IOException) {
            return HttpResult(0, "CONNECT_FAILED")
        } catch (_: Exception) {
            return HttpResult(0, "NETWORK_ERROR")
        } finally {
            conn?.disconnect()
        }
    }

    private fun decodeBody(bytes: ByteArray): String {
        if (bytes.isEmpty()) return ""
        val utf8 = bytes.toString(Charsets.UTF_8)
        if (!utf8.contains('\uFFFD')) return utf8
        return try {
            String(bytes, Charset.forName("GB18030"))
        } catch (_: Exception) {
            utf8
        }
    }

    private fun isPrivateIPv4(host: String): Boolean {
        val parts = host.split('.')
        if (parts.size != 4) return false
        val nums = parts.map { it.toIntOrNull() ?: return false }
        if (nums.any { it < 0 || it > 255 }) return false
        return nums[0] == 10 || (nums[0] == 172 && nums[1] in 16..31) || (nums[0] == 192 && nums[1] == 168)
    }

    companion object {
        private const val MAX_BODY_BYTES = 16 * 1024 * 1024
    }
}
