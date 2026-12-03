package engineer.myapp.gbmobile

import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/*
 * NEXT TO THE OWNER'S APP (owner 2026-12-02): "I want the split screen when supported, and the extra option to
 * float on top". The pure parts, apart from Android so they are tested on the JVM:
 *  - which window mode an app_open gets (asked, else the owner's default; auto = float, else split, else full),
 *    and what it falls back to;
 *  - where a floating window goes (default size and corner, presets, x/y/w/h, kept on the screen),
 *    remembered per app as fractions of the screen so a Fold's two screens both keep it;
 *  - what the Setup checks say.
 */

/** A rectangle in screen pixels: left, top, right, bottom (right/bottom exclusive). */
data class IRect(val l: Int, val t: Int, val r: Int, val b: Int) {
    val w get() = r - l
    val h get() = b - t
    val area: Long get() = if (w <= 0 || h <= 0) 0 else w.toLong() * h
    val isEmpty get() = w <= 0 || h <= 0
    fun contains(x: Int, y: Int) = x >= l && y >= t && x < r && y < b
    fun intersect(o: IRect): IRect = IRect(max(l, o.l), max(t, o.t), min(r, o.r), min(b, o.b)).let { if (it.isEmpty) IRect(0, 0, 0, 0) else it }
    fun offset(dx: Int, dy: Int) = IRect(l + dx, t + dy, r + dx, b + dy)
    fun toList() = listOf(l, t, w, h)
    override fun toString() = "$l,$t,$r,$b"

    companion object {
        fun xywh(x: Int, y: Int, w: Int, h: Int) = IRect(x, y, x + w, y + h)
        fun parse(s: String?): IRect? {
            val p = s?.split(',')?.mapNotNull { it.trim().toIntOrNull() } ?: return null
            return if (p.size == 4) IRect(p[0], p[1], p[2], p[3]) else null
        }
    }
}

enum class WinMode(val wire: String) {
    FULL("full"), SPLIT("split"), FLOAT("float");

    companion object { fun of(s: String?): WinMode? = values().firstOrNull { it.wire == s?.trim()?.lowercase() } }
}

object AppWindowRules {
    val MODES = listOf("auto", "split", "float", "full")
    val PRESETS = listOf("top-right", "bottom-right", "top-left", "bottom-left", "top", "bottom")

    /** "auto" | "split" | "float" | "full", or null when the word is none of them (blank = not given = "auto"). */
    fun parseMode(s: String?): String? {
        val m = (s ?: "").trim().lowercase()
        if (m.isEmpty()) return "auto"
        return if (m in MODES) m else null
    }

    /**
     * The modes to try, in order, for an app_open. [asked] is the request's mode (blank = the owner's [default]).
     * A mode the phone cannot do is left out up front, with the reason in [Plan.skipped]; at run time the next
     * one is tried when a mode does not take (the app refuses, the window did not appear where it should).
     *  - full: full only.
     *  - auto: float, else split, else full.
     *  - split: split, else float, else full ("fall back per auto").
     *  - float: float, else split, else full.
     */
    data class Plan(val asked: String, val order: List<WinMode>, val skipped: List<Pair<WinMode, String>>)

    fun plan(asked: String?, default: String?, splitOk: Boolean, floatOk: Boolean, splitWhy: String = "split screen is not supported on this phone",
             floatWhy: String = "floating windows are not set up on this phone"): Plan {
        val a = parseMode(asked).takeIf { !asked.isNullOrBlank() } ?: parseMode(default) ?: "auto"
        val wish = when (a) {
            "full" -> listOf(WinMode.FULL)
            "split" -> listOf(WinMode.SPLIT, WinMode.FLOAT, WinMode.FULL)
            "float" -> listOf(WinMode.FLOAT, WinMode.SPLIT, WinMode.FULL)
            else -> listOf(WinMode.FLOAT, WinMode.SPLIT, WinMode.FULL)
        }
        val skipped = ArrayList<Pair<WinMode, String>>()
        val order = wish.filter { m ->
            when (m) {
                WinMode.SPLIT -> splitOk.also { if (!it) skipped.add(m to splitWhy) }
                WinMode.FLOAT -> floatOk.also { if (!it) skipped.add(m to floatWhy) }
                WinMode.FULL -> true
            }
        }
        return Plan(a, order, skipped)
    }

    /**
     * The answer's fellBack: set only when an EXPLICIT mode was asked and another one was used
     * ("split: Clock did not open in the other half"); every mode tried before the one used, with its reason.
     */
    fun fellBack(asked: String, used: WinMode, reasons: List<Pair<WinMode, String>>): String? {
        val want = when (asked) { "split" -> WinMode.SPLIT; "float" -> WinMode.FLOAT; "full" -> WinMode.FULL; else -> WinMode.FLOAT }
        if (used == want) return null
        val tried = reasons.filter { it.first != used }.distinctBy { it.first }
        if (tried.isEmpty()) return null
        return tried.joinToString("; ") { "${it.first.wire}: ${it.second}" }
    }

    // ── where a floating window goes ─────────────────────────────────────────────────────────────────

    /** The default floating size: 60 % of the width, 45 % of the height of the usable screen. */
    fun defaultSize(area: IRect): Pair<Int, Int> = (area.w * 0.60).roundToInt() to (area.h * 0.45).roundToInt()

    /**
     * The smallest a floating window may be made (an app is still usable): 35 % wide, 25 % high, and at least
     * [floor] px (Android's own minimum for a floating task is 220 dp; the caller passes it in pixels).
     */
    fun minSize(area: IRect, floor: Int = 200): Pair<Int, Int> = max(floor, (area.w * 0.35).roundToInt()) to max(floor, (area.h * 0.25).roundToInt())

    /**
     * The default corner: top right. The owner's app keeps its bottom (the text box, the keyboard and the
     * approve buttons of a chat app such as Claude live there) and its left edge (back, the menu).
     */
    const val DEFAULT_PRESET = "top-right"

    /** A window of w x h at a preset inside [area], [margin] px from the edges. Unknown preset = the default. */
    fun place(preset: String?, w: Int, h: Int, area: IRect, margin: Int): IRect {
        val ww = min(w, area.w - 2 * margin).coerceAtLeast(1); val hh = min(h, area.h - 2 * margin).coerceAtLeast(1)
        val left = area.l + margin; val right = area.r - margin - ww
        val top = area.t + margin; val bottom = area.b - margin - hh
        val cx = area.l + (area.w - ww) / 2
        return when (preset?.lowercase()) {
            "top-left" -> IRect.xywh(left, top, ww, hh)
            "bottom-left" -> IRect.xywh(left, bottom, ww, hh)
            "bottom-right" -> IRect.xywh(right, bottom, ww, hh)
            "top" -> IRect.xywh(cx, top, ww, hh)
            "bottom" -> IRect.xywh(cx, bottom, ww, hh)
            else -> IRect.xywh(right, top, ww, hh)
        }
    }

    fun defaultBounds(area: IRect, margin: Int): IRect { val (w, h) = defaultSize(area); return place(DEFAULT_PRESET, w, h, area, margin) }

    /** Kept usable: no smaller than [minSize], no bigger than the area, and wholly on the screen. */
    fun clamp(r: IRect, area: IRect, floor: Int = 200): IRect {
        val (mw, mh) = minSize(area, floor)
        val w = r.w.coerceIn(min(mw, area.w), area.w); val h = r.h.coerceIn(min(mh, area.h), area.h)
        val x = r.l.coerceIn(area.l, area.r - w); val y = r.t.coerceIn(area.t, area.b - h)
        return IRect.xywh(x, y, w, h)
    }

    /**
     * /v1/app/window: the new bounds from the current ones. A preset places the window (its size kept, or w/h
     * when given) in that corner/edge; otherwise x, y, w, h each replace what was there. Always clamped.
     */
    fun moveResize(cur: IRect, x: Int?, y: Int?, w: Int?, h: Int?, preset: String?, area: IRect, margin: Int, floor: Int = 200): IRect {
        if (!preset.isNullOrBlank()) {
            val (mw, mh) = minSize(area, floor)
            val ww = (w ?: cur.w).coerceAtLeast(min(mw, area.w)); val hh = (h ?: cur.h).coerceAtLeast(min(mh, area.h))
            return clamp(place(preset, ww, hh, area, margin), area, floor)
        }
        return clamp(IRect.xywh(x ?: cur.l, y ?: cur.t, w ?: cur.w, h ?: cur.h), area, floor)
    }

    /** Remembered per app as fractions of the usable area (a Fold has two screens of other sizes). */
    fun toFractions(r: IRect, area: IRect): String {
        fun f(v: Int, o: Int, s: Int) = "%.4f".format(java.util.Locale.ROOT, (v - o).toDouble() / max(1, s))
        return listOf(f(r.l, area.l, area.w), f(r.t, area.t, area.h), f(r.r, area.l, area.w), f(r.b, area.t, area.h)).joinToString(",")
    }

    fun fromFractions(s: String?, area: IRect): IRect? {
        val p = s?.split(',')?.mapNotNull { it.trim().toDoubleOrNull() } ?: return null
        if (p.size != 4 || p.any { it.isNaN() || it < -0.5 || it > 1.5 }) return null
        val r = IRect((area.l + p[0] * area.w).roundToInt(), (area.t + p[1] * area.h).roundToInt(),
            (area.l + p[2] * area.w).roundToInt(), (area.t + p[3] * area.h).roundToInt())
        return if (r.isEmpty) null else clamp(r, area)
    }

    // ── did it take? ─────────────────────────────────────────────────────────────────────────────────

    /** A real floating window: clearly smaller than the screen, and something of another app still shows. */
    fun isFloating(win: IRect?, screen: IRect): Boolean =
        win != null && !win.isEmpty && win.area < screen.area * 0.85 && (win.w < screen.w * 0.95 || win.h < screen.h * 0.9)

    /** One half of a split screen: it spans the whole width (top / bottom) or the whole height (left / right), not all of the screen. */
    fun isHalf(r: IRect?, screen: IRect): Boolean =
        r != null && !r.isEmpty && r.area < screen.area * 0.75 && (r.w >= screen.w * 0.95 || r.h >= screen.h * 0.85)

    /**
     * Split for real: the target and the owner's app both visible, neither covering most of the screen,
     * and they share little (split halves touch, they do not overlap).
     */
    fun isSplit(target: IRect?, other: IRect?, screen: IRect): Boolean {
        if (target == null || other == null || target.isEmpty || other.isEmpty) return false
        if (target.area > screen.area * 0.8 || other.area > screen.area * 0.8) return false
        if (target.area < screen.area * 0.12 || other.area < screen.area * 0.12) return false
        return target.intersect(other).area < min(target.area, other.area) * 0.1
    }

    /** A screenshot of the whole screen cropped to the window, in the picture's own pixels (it may be scaled). */
    fun cropFor(win: IRect, screenW: Int, screenH: Int, bmpW: Int, bmpH: Int): IRect {
        val sx = bmpW.toDouble() / max(1, screenW); val sy = bmpH.toDouble() / max(1, screenH)
        val r = IRect((win.l * sx).roundToInt(), (win.t * sy).roundToInt(), (win.r * sx).roundToInt(), (win.b * sy).roundToInt())
        return r.intersect(IRect(0, 0, bmpW, bmpH))
    }

    // ── the Setup checks ─────────────────────────────────────────────────────────────────────────────

    enum class Check { OK, NEEDS_SETUP, UNTESTED, FAILED, NOT_SUPPORTED }

    data class Verdict(val check: Check, val message: String)

    fun splitCheck(multiWindowConfig: Boolean?, splitConfig: Boolean?, lowRam: Boolean): Verdict = when {
        lowRam -> Verdict(Check.NOT_SUPPORTED, "Not supported: this phone runs as a low-memory device, which has no split screen.")
        multiWindowConfig == false || splitConfig == false -> Verdict(Check.NOT_SUPPORTED, "Not supported on this phone.")
        else -> Verdict(Check.OK, "Supported. The app you are using keeps one half, the controlled app gets the other.")
    }

    /** What a Float test is tied to: when one of these changes, the old test result no longer counts. */
    fun floatFingerprint(freeform: Boolean, forceResizable: Boolean, release: String) = "ff=${if (freeform) 1 else 0};fr=${if (forceResizable) 1 else 0};os=$release"

    /**
     * Floating windows. [lastTest] is the result of the last real test launch (Test it, or a float app_open),
     * null when never tested with the present settings.
     */
    fun floatCheck(freeform: Boolean, forceResizable: Boolean, featureDeclared: Boolean, samsung: Boolean, lastTest: Boolean?): Verdict {
        val settingOn = freeform || forceResizable
        return when {
            lastTest == true -> Verdict(Check.OK, "Works: a floating window opened next to your app.")
            lastTest == false && !settingOn -> Verdict(Check.NEEDS_SETUP, "Not set up: the test window did not float. Turn on the developer options below, then test again.")
            lastTest == false -> Verdict(Check.FAILED, "The switches are on, but the test window did not float. Restart the phone once, then test again.")
            settingOn || featureDeclared -> Verdict(Check.UNTESTED, "Probably works. Press Test it to be sure.")
            samsung -> Verdict(Check.UNTESTED, "Samsung's pop-up view may work without developer options. Press Test it to see.")
            else -> Verdict(Check.NEEDS_SETUP, "Not set up: turn on the developer options below.")
        }
    }

    /** May auto choose float? Only when it worked, or is likely to (it is still checked after opening). */
    fun floatUsable(v: Verdict) = v.check == Check.OK || v.check == Check.UNTESTED
}
