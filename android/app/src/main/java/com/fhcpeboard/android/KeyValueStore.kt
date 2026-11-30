package com.fhcpeboard.android

import android.content.Context
import android.content.SharedPreferences

/**
 * SharedPreferences-backed key-value store with the same prefix contract as
 * iOS KeyValueStore.swift (`fhcpeboard.` for AndroidCore.kc*, `WIFI_CACHE_` for AndroidBoard.wifiCache*).
 */
class KeyValueStore(context: Context) {
    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun get(key: String): String = prefs.getString(KEY_PREFIX + key, "") ?: ""

    fun set(key: String, value: String) {
        prefs.edit().putString(KEY_PREFIX + key, value).apply()
    }

    fun remove(key: String) {
        prefs.edit().remove(KEY_PREFIX + key).apply()
    }

    fun wifiCacheGet(scope: String): String =
        prefs.getString(WIFI_PREFIX + scope, null) ?: "null"

    fun wifiCacheSet(scope: String, json: String) {
        prefs.edit().putString(WIFI_PREFIX + scope, json).apply()
    }

    /** Clears transient Wi-Fi / SMS cache entries while keeping saved account profiles. */
    fun clearCaches(): Int {
        val editor = prefs.edit()
        var removed = 0
        for (k in prefs.all.keys) {
            val isWifiCache = k.startsWith(WIFI_PREFIX)
            val isSmsCache = k.startsWith(KEY_PREFIX) && k.endsWith("_SMS_CACHE_V1")
            if (isWifiCache || isSmsCache) {
                editor.remove(k)
                removed++
            }
        }
        editor.apply()
        return removed
    }

    companion object {
        private const val PREFS_NAME = "fhcpeboard_store"
        private const val KEY_PREFIX = "fhcpeboard."
        private const val WIFI_PREFIX = "fhcpeboard.WIFI_CACHE_"
    }
}
