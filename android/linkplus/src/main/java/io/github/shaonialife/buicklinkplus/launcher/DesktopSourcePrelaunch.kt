package io.github.shaonialife.buicklinkplus.launcher

import android.content.ComponentName
import android.content.Context
import android.graphics.SurfaceTexture
import android.os.Handler
import android.os.HandlerThread
import android.view.Surface
import io.github.shaonialife.buicklinkplus.shizuku.CarInputClient
import io.github.shaonialife.buicklinkplus.shizuku.Shell
import io.github.shaonialife.buicklinkplus.util.Bg
import java.util.concurrent.atomic.AtomicLong

/**
 * 发起连接时把真实车联桌面先拉到一块隐藏虚拟屏启动。
 *
 * 这样 CarLife+ 的启动时间发生在车机推流之前，用户看不到手机主屏被切走；
 * 真正出画面时 [VirtualLauncher] 再把任务搬到应用屏，启动失败则照常进入自绘桌面。
 */
object DesktopSourcePrelaunch {
    private const val PRELOAD_WIDTH = 1920
    private const val PRELOAD_HEIGHT = 1080
    private const val PRELOAD_DPI = 320

    private class Preload(
        val displayId: Int,
        val component: ComponentName,
        val source: DesktopSource,
        val surface: Surface,
        val texture: SurfaceTexture,
        val thread: HandlerThread,
        val generation: Long,
    ) {
        fun release() {
            runCatching { surface.release() }
            runCatching { texture.release() }
            runCatching { thread.quitSafely() }
        }
    }

    private val lock = Any()
    private val generation = AtomicLong(0)
    private var preload: Preload? = null

    /** 发起连接时后台启动；同一时刻只有一块预热屏。 */
    fun prepareAsync(context: Context) {
        val app = context.applicationContext
        val source = DesktopSourcePrefs.get(app)
        val component =
            if (source.usesExternalApp) {
                DesktopSourceLauncher.resolve(app, source)
            } else {
                null
            }
        release()
        if (component == null) return
        val token = generation.incrementAndGet()
        Bg.run("desktop-source-prelaunch") {
            val service =
                CarInputClient.service ?: run {
                    if (CarInputClient.awaitReady(app, retry = false)) CarInputClient.service else null
                } ?: return@run
            val thread = HandlerThread("car-desktop-preload").apply { start() }
            val handler = Handler(thread.looper)
            val texture = SurfaceTexture(1)
            texture.setDefaultBufferSize(PRELOAD_WIDTH, PRELOAD_HEIGHT)
            texture.setOnFrameAvailableListener({ texture.updateTexImage() }, handler)
            val surface = Surface(texture)
            val displayId =
                service.createDisplay(
                    "CarPlaySourcePreload",
                    PRELOAD_WIDTH,
                    PRELOAD_HEIGHT,
                    PRELOAD_DPI,
                    surface,
                    true,
                )
            if (displayId < 0) {
                surface.release()
                texture.release()
                thread.quitSafely()
                return@run
            }
            // 隐藏屏上启动真实车联应用；命令失败也保留任务检查，搬屏时会再回读。
            Shell.exec(
                "am start -n ${component.flattenToShortString()} --display $displayId --windowingMode 1",
                timeoutMs = 8_000,
            )
            val created = Preload(displayId, component, source, surface, texture, thread, token)
            synchronized(lock) {
                if (generation.get() != token) {
                    runCatching { service.releaseDisplay(displayId) }
                    created.release()
                    return@run
                }
                preload = created
            }
            // 连接没走到推流就失败时，兜底释放隐藏屏。
            Thread {
                try {
                    Thread.sleep(60_000)
                } catch (_: InterruptedException) {
                    return@Thread
                }
                val stale =
                    synchronized(lock) {
                        if (preload === created) {
                            preload = null
                            created
                        } else {
                            null
                        }
                    }
                stale?.let {
                    CarInputClient.service?.let { svc -> runCatching { svc.releaseDisplay(it.displayId) } }
                    it.release()
                }
            }.apply {
                isDaemon = true
                start()
            }
        }
    }

    /**
     * 应用屏创建后把预热任务搬过去。返回 false 时调用方走正常启动/回退逻辑。
     */
    fun transferToDisplay(
        context: Context,
        targetDisplayId: Int,
    ): Boolean {
        val current = synchronized(lock) { preload } ?: return false
        val sourceNow = DesktopSourcePrefs.get(context.applicationContext)
        if (!sourceNow.usesExternalApp || sourceNow != current.source) {
            release()
            return false
        }
        var moved = false
        val service = CarInputClient.service
        if (service != null) {
            for (attempt in 0 until 8) {
                val dump = Shell.exec("dumpsys activity activities", timeoutMs = 2_500)
                val task =
                    MapLaunchResolver
                        .taskStates(dump.output, "", current.displayId, current.component.packageName)
                        .firstOrNull { it.taskId > 0 }
                if (task != null) {
                    moved =
                        runCatching {
                            service.moveTaskToDisplay(task.taskId, current.displayId, targetDisplayId)
                        }.getOrDefault(false)
                }
                if (moved) break
                if (attempt < 7) runCatching { Thread.sleep(120) }
            }
        }
        synchronized(lock) {
            if (preload === current) preload = null
        }
        service?.let { svc -> runCatching { svc.releaseDisplay(current.displayId) } }
        current.release()
        return moved
    }

    /** 用户取消/连接结束/改来源时释放。 */
    fun release() {
        val current =
            synchronized(lock) {
                generation.incrementAndGet()
                val old = preload
                preload = null
                old
            } ?: return
        CarInputClient.service?.let { svc -> runCatching { svc.releaseDisplay(current.displayId) } }
        current.release()
    }
}
