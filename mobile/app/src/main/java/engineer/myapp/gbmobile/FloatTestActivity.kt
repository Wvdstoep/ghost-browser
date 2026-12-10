package engineer.myapp.gbmobile

import android.app.Activity
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.TextView

/**
 * The Setup tab's "Test it" (owner 2026-12-02): Ghost Browser's own small, harmless window, opened as a floating
 * window next to whatever is on the screen. The test passes when it really floats. It closes itself after a few seconds.
 */
class FloatTestActivity : Activity() {
    private val main = Handler(Looper.getMainLooper())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.setBackgroundDrawable(ColorDrawable(Color.parseColor("#0D1117")))
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER
            setPadding(48, 48, 48, 48)
        }
        col.addView(TextView(this).apply { text = "Ghost Browser test window"; setTextColor(Color.parseColor("#3FB950")); textSize = 18f; gravity = Gravity.CENTER })
        col.addView(TextView(this).apply {
            text = "If you see this as a small window over your app, floating windows work. It closes by itself."
            setTextColor(Color.WHITE); textSize = 14f; gravity = Gravity.CENTER; setPadding(0, 24, 0, 0)
        })
        setContentView(col, ViewGroup.LayoutParams(-1, -1))
        main.postDelayed({ finishAndRemoveTask() }, 6000)
    }

    override fun onDestroy() { main.removeCallbacksAndMessages(null); super.onDestroy() }
}
