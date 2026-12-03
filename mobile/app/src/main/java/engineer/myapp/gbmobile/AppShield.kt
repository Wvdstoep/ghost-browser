package engineer.myapp.gbmobile

import android.accessibilityservice.AccessibilityService
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.RectF
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The SHIELD (owner 2026-12-02: "non-interactive for me so I can't screw up Claude working on it"). While Ghost
 * Browser controls an app in split or float mode, an accessibility overlay (TYPE_ACCESSIBILITY_OVERLAY: no extra
 * permission) lies exactly over that app's window and swallows the owner's touches there; her own app stays
 * fully usable. Transparent, a thin green border, "Ghost Browser is working here", a drag handle (float only:
 * moves the window, a corner grip resizes it) and "Take over" (away until the next command).
 *
 * Ghost Browser's own finger gestures go through it: [passThrough] makes it untouchable for the gesture.
 * Node actions (click, set text, scroll) never touch the screen, so the shield does not matter to them.
 */
class AppShield(private val svc: AccessibilityService) {
    interface Listener {
        /** The owner dragged the window (handle) or its size (grip) to [r]; place the window there. */
        fun onOwnerPlaced(r: IRect)
        fun onTakeOver()
    }

    var listener: Listener? = null
    private val main = Handler(Looper.getMainLooper())
    private val wm by lazy { svc.getSystemService(Context.WINDOW_SERVICE) as WindowManager }
    private var root: FrameLayout? = null
    private var lp: WindowManager.LayoutParams? = null
    private var handleBar: View? = null
    private var grip: View? = null
    @Volatile var bounds: IRect? = null; private set
    @Volatile var showing = false; private set
    @Volatile private var movable = false

    private val green = Color.parseColor("#3FB950")
    private fun dp(v: Float) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, svc.resources.displayMetrics)

    private fun onMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) { block(); return }
        val done = CountDownLatch(1)
        main.post { try { block() } finally { done.countDown() } }
        done.await(2, TimeUnit.SECONDS)
    }

    /** Over [r] (screen pixels). [canMove]: show the drag handle and the resize grip (float mode). */
    fun show(r: IRect, canMove: Boolean) = onMain {
        movable = canMove
        if (root == null) build()
        val p = lp!!
        p.x = r.l; p.y = r.t; p.width = r.w; p.height = r.h
        p.flags = p.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE.inv()
        handleBar?.visibility = if (canMove) View.VISIBLE else View.GONE
        grip?.visibility = if (canMove) View.VISIBLE else View.GONE
        root!!.visibility = View.VISIBLE
        try {
            if (!showing) { wm.addView(root, p); showing = true } else wm.updateViewLayout(root, p)
            bounds = r
        } catch (e: Exception) { showing = false; bounds = null }
    }

    fun hide() = onMain {
        if (showing) try { wm.removeView(root) } catch (e: Exception) {}
        showing = false; bounds = null
    }

    /** Untouchable (true) while Ghost Browser's own finger is on the screen; touchable again after. */
    fun passThrough(on: Boolean) {
        if (!showing) return
        onMain {
            val p = lp ?: return@onMain
            p.flags = if (on) p.flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE else p.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE.inv()
            try { wm.updateViewLayout(root, p) } catch (e: Exception) {}
        }
        Thread.sleep(80)   // the input dispatcher takes a frame to see the new flag
    }

    /** Hidden for a screenshot of the app (it would show the border and the label), then back. */
    fun <T> hiddenFor(block: () -> T): T {
        if (!showing) return block()
        onMain { root?.visibility = View.INVISIBLE }
        Thread.sleep(120)
        try { return block() } finally { onMain { if (showing) root?.visibility = View.VISIBLE } }
    }

    @SuppressLint("ClickableViewAccessibility", "SetTextI18n")
    private fun build() {
        val ctx: Context = svc
        val type = WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY
        lp = WindowManager.LayoutParams(0, 0, type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT).apply {
            gravity = Gravity.TOP or Gravity.START
            title = "Ghost Browser shield"
            if (Build.VERSION.SDK_INT >= 28) layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            if (Build.VERSION.SDK_INT >= 30) setFitInsetsTypes(0)
        }
        val border = object : View(ctx) {
            val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; color = green; strokeWidth = dp(3f) }
            val wash = Paint().apply { color = Color.argb(18, 63, 185, 80) }
            override fun onDraw(c: Canvas) {
                val i = paint.strokeWidth / 2
                c.drawRect(0f, 0f, width.toFloat(), height.toFloat(), wash)
                c.drawRoundRect(RectF(i, i, width - i, height - i), dp(10f), dp(10f), paint)
            }
        }
        val f = FrameLayout(ctx)
        // the body swallows every touch of the owner's finger
        f.setOnTouchListener { _, _ -> true }
        f.addView(border, FrameLayout.LayoutParams(-1, -1))

        fun chip(text: String, bg: Int, fg: Int) = TextView(ctx).apply {
            this.text = text; setTextColor(fg); textSize = 12f
            val pad = dp(8f).toInt(); setPadding(pad, dp(5f).toInt(), pad, dp(5f).toInt())
            background = GradientDrawable().apply { setColor(bg); cornerRadius = dp(14f) }
        }
        // row 1: [Move] ........ [Take over]; row 2: the label (never cut off, also in a narrow window)
        val bar = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        val handle = chip("⠿ Move", Color.parseColor("#E61B1F23"), Color.WHITE)
        val label = chip("Ghost Browser is working here", Color.parseColor("#E61B1F23"), Color.WHITE)
        val take = chip("Take over", green, Color.parseColor("#0D1117"))
        bar.addView(handle); bar.addView(View(ctx), LinearLayout.LayoutParams(0, 1, 1f)); bar.addView(take)
        val col = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.START }
        col.addView(bar, LinearLayout.LayoutParams(-1, -2))
        col.addView(label, LinearLayout.LayoutParams(-2, -2).apply { topMargin = dp(4f).toInt() })
        val m = dp(6f).toInt()
        f.addView(col, FrameLayout.LayoutParams(-1, -2, Gravity.TOP).apply { setMargins(m, m, m, 0) })
        take.setOnClickListener { listener?.onTakeOver() }

        // drag the handle: the shield follows the finger, the window is placed where it is let go
        var sx = 0f; var sy = 0f; var ox = 0; var oy = 0; var ow = 0; var oh = 0
        handle.setOnTouchListener { _, e ->
            val p = lp!!
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> { sx = e.rawX; sy = e.rawY; ox = p.x; oy = p.y }
                MotionEvent.ACTION_MOVE -> { p.x = ox + (e.rawX - sx).toInt(); p.y = oy + (e.rawY - sy).toInt(); try { wm.updateViewLayout(f, p) } catch (x: Exception) {} }
                MotionEvent.ACTION_UP -> listener?.onOwnerPlaced(IRect.xywh(p.x, p.y, p.width, p.height))
            }
            true
        }
        handleBar = handle

        // the corner grip resizes
        val g = object : View(ctx) {
            val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = green; strokeWidth = dp(3f); strokeCap = Paint.Cap.ROUND }
            override fun onDraw(c: Canvas) {
                val w = width.toFloat(); val h = height.toFloat(); val s = dp(8f)
                for (k in 1..3) c.drawLine(w - s * k, h - dp(5f), w - dp(5f), h - s * k, paint)
            }
        }
        g.setOnTouchListener { _, e ->
            val p = lp!!
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> { sx = e.rawX; sy = e.rawY; ow = p.width; oh = p.height }
                MotionEvent.ACTION_MOVE -> {
                    p.width = (ow + (e.rawX - sx).toInt()).coerceAtLeast(dp(160f).toInt())
                    p.height = (oh + (e.rawY - sy).toInt()).coerceAtLeast(dp(160f).toInt())
                    try { wm.updateViewLayout(f, p) } catch (x: Exception) {}
                }
                MotionEvent.ACTION_UP -> listener?.onOwnerPlaced(IRect.xywh(p.x, p.y, p.width, p.height))
            }
            true
        }
        val gs = dp(40f).toInt()
        f.addView(g, FrameLayout.LayoutParams(gs, gs, Gravity.BOTTOM or Gravity.END))
        grip = g
        root = f
    }
}
