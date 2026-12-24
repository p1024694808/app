package io.github.shaonialife.buicklinkplus.launcher

import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager

/**
 * 车机桌面来源：LinkPlus 自绘，或手机上的真实 CarLife+ 应用。
 *
 * 目前只开放这两项；手机未安装 CarLife+ 时自动回到 LinkPlus 自绘。
 */
enum class DesktopSource(
    val key: String,
    val title: String,
    val subtitle: String,
) {
    LINKPLUS("linkplus", "LinkPlus 自绘", "使用当前 LinkPlus 桌面"),
    CARLIFE("carlife", "百度 CarLife+", "真实 CarLife+ 应用桌面"),
    ;

    val usesExternalApp: Boolean get() = this != LINKPLUS
}

object DesktopSourcePrefs {
    private const val PREFS_NAME = "settings"
    private const val KEY = "desktop_source"

    fun get(context: Context): DesktopSource {
        val key = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString(KEY, null)
        return DesktopSource.entries.firstOrNull { it.key == key } ?: DesktopSource.LINKPLUS
    }

    fun set(
        context: Context,
        source: DesktopSource,
    ) {
        context
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY, source.key)
            .apply()
    }
}

object DesktopSourceLauncher {
    private const val CARLIFE_PACKAGE = "com.baidu.carlife"

    /** 解析 CarLife+ 的真实入口；找不到时调用方回退 LinkPlus 自绘。 */
    fun resolve(
        context: Context,
        source: DesktopSource,
    ): ComponentName? {
        if (source != DesktopSource.CARLIFE) return null
        val launcher =
            runCatching {
                context.packageManager.getLaunchIntentForPackage(CARLIFE_PACKAGE)?.component
            }.getOrNull()
        if (launcher != null) return launcher
        val pm = context.packageManager
        val info =
            runCatching {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(CARLIFE_PACKAGE, PackageManager.GET_ACTIVITIES)
            }.getOrNull() ?: return null
        val activity =
            info.activities
                ?.mapNotNull { it.name }
                .orEmpty()
                .firstOrNull { name ->
                    val lower = name.lowercase()
                    lower.contains("carlife") &&
                        listOf("settings", "permission", "privacy", "map", "tips", "debug").none { lower.contains(it) }
                }
        return activity?.let { ComponentName(CARLIFE_PACKAGE, it) }
    }
}
