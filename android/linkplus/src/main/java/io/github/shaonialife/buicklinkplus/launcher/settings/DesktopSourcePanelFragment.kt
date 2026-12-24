package io.github.shaonialife.buicklinkplus.launcher.settings

import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import io.github.shaonialife.buicklinkplus.R
import io.github.shaonialife.buicklinkplus.launcher.DesktopSource
import io.github.shaonialife.buicklinkplus.launcher.DesktopSourceLauncher
import io.github.shaonialife.buicklinkplus.launcher.DesktopSourcePrefs
import io.github.shaonialife.buicklinkplus.ui.setAppearanceTextColor

/**
 * 真实车机桌面来源。只保留 LinkPlus 自绘和 CarLife+ 两个选项；CarLife+ 是手机上的
 * 真实应用，LinkPlus 只负责拉起并采集，不使用仿制皮肤。
 */
class DesktopSourcePanelFragment : SettingsPanelFragment() {
    private var body: LinearLayout? = null

    override fun onCreateView(
        inflater: LayoutInflater,
        container: ViewGroup?,
        savedInstanceState: Bundle?,
    ): View =
        ScrollView(requireContext()).apply {
            body =
                LinearLayout(context).apply {
                    orientation = LinearLayout.VERTICAL
                    val padding = (16 * resources.displayMetrics.density).toInt()
                    setPadding(padding, padding, padding, padding)
                }
            addView(body)
        }

    override fun onViewCreated(view: View) {
        render()
    }

    private fun render() {
        val root = body ?: return
        val context = requireContext()
        root.removeAllViews()
        note(root, "真实对接：选择后由 LinkPlus 拉起手机里的对应车联应用，并显示它的真实桌面；手机未安装该应用时自动回到 LinkPlus 自绘桌面。")
        val current = DesktopSourcePrefs.get(context)
        val group =
            RadioGroup(context).apply {
                orientation = RadioGroup.VERTICAL
            }
        DesktopSource.entries.forEach { source ->
            val component = if (source.usesExternalApp) DesktopSourceLauncher.resolve(context, source) else null
            val state =
                when {
                    source == DesktopSource.LINKPLUS -> "LinkPlus 自己绘制，当前可用"
                    component != null -> "已找到真实入口：${component.flattenToShortString()}"
                    else -> "未找到入口；连接时回退 LinkPlus 自绘"
                }
            val option =
                RadioButton(context).apply {
                    id = View.generateViewId()
                    tag = source
                    text = "${source.title}\n${source.subtitle}\n$state"
                    textSize = 14f
                    isAllCaps = false
                    setLineSpacing(0f, 1.1f)
                    val padding = (10 * resources.displayMetrics.density).toInt()
                    setPadding(padding, padding, padding, padding)
                    minimumHeight = (76 * resources.displayMetrics.density).toInt()
                    setAppearanceTextColor(R.color.m3_on_surface)
                }
            group.addView(
                option,
                RadioGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ),
            )
            if (source == current) group.check(option.id)
        }
        group.setOnCheckedChangeListener { _, checked ->
            val source = group.findViewById<RadioButton>(checked)?.tag as? DesktopSource ?: return@setOnCheckedChangeListener
            if (source == DesktopSourcePrefs.get(context)) return@setOnCheckedChangeListener
            DesktopSourcePrefs.set(context, source)
            hostToast("已选择${source.title}，下次连接生效")
        }
        root.addView(
            group,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ),
        )
    }

    private fun note(
        parent: LinearLayout,
        text: String,
    ) {
        parent.addView(
            TextView(requireContext()).apply {
                this.text = text
                textSize = 13f
                setAppearanceTextColor(R.color.m3_on_var)
                val padding = (8 * resources.displayMetrics.density).toInt()
                setPadding(padding, padding, padding, padding)
            },
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ),
        )
    }
}
