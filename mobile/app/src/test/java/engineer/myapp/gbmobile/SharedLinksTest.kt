package engineer.myapp.gbmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.DataInputStream
import java.io.File
import java.util.zip.ZipFile

/**
 * EVERY COMPOSE CALL OF THE SHARED SCREENS EXISTS ON THE PHONE. The shared module is compiled against Compose 1.6 (what the
 * desktop runs), the phone app ships a newer one. A call that newer version no longer has compiles, passes the desktop tests and
 * crashes the app when the screen opens: 1.45 and 1.46 did, on the AI model cards (2026-12-31, HorizontalPager).
 */
class SharedLinksTest {
    private class Klass(val parents: List<String>, val members: Set<String>, val refs: List<Triple<String, String, String>>)
    private val seen = HashMap<String, Klass?>()

    private fun read(d: DataInputStream): Klass {
        d.readInt(); d.readInt()
        val n = d.readUnsignedShort(); val text = arrayOfNulls<String>(n); val a = IntArray(n); val b = IntArray(n); val tag = IntArray(n)
        var i = 1
        while (i < n) {
            tag[i] = d.readUnsignedByte()
            when (tag[i]) {
                1 -> text[i] = d.readUTF()
                3, 4 -> d.readInt()
                5, 6 -> { d.readLong(); i++ }
                7, 8, 16, 19, 20 -> a[i] = d.readUnsignedShort()
                9, 10, 11, 12, 17, 18 -> { a[i] = d.readUnsignedShort(); b[i] = d.readUnsignedShort() }
                15 -> { d.readByte(); d.readShort() }
                else -> error("constant ${tag[i]}")
            }
            i++
        }
        val refs = (1 until n).filter { tag[it] in 9..11 }.map { Triple(text[a[a[it]]]!!, text[a[b[it]]]!!, text[b[b[it]]]!!) }
        d.readUnsignedShort(); d.readUnsignedShort()
        val sup = d.readUnsignedShort()
        val parents = listOfNotNull(if (sup == 0) null else text[a[sup]]) + List(d.readUnsignedShort()) { text[a[d.readUnsignedShort()]]!! }
        val members = HashSet<String>()
        repeat(2) { repeat(d.readUnsignedShort()) {
            d.readUnsignedShort(); members.add(text[d.readUnsignedShort()] + text[d.readUnsignedShort()])
            repeat(d.readUnsignedShort()) { d.readUnsignedShort(); d.skipBytes(d.readInt()) }
        } }
        return Klass(parents, members, refs)
    }
    private fun klass(name: String): Klass? = seen.getOrPut(name) { javaClass.classLoader!!.getResourceAsStream("$name.class")?.use { read(DataInputStream(it.buffered())) } }
    /** true / false, or null when a parent is not on the classpath (then nothing can be said). */
    private fun has(name: String, member: String): Boolean? {
        val k = klass(name) ?: return null
        if (member in k.members) return true
        val up = k.parents.map { has(it, member) }
        return if (true in up) true else if (null in up) null else false
    }

    @Test fun everyComposeCallOfTheSharedScreensExistsInTheLibrariesThePhoneShips() {
        val home = File(engineer.myapp.gb.shared.AiModelUi::class.java.protectionDomain.codeSource.location.toURI())
        val shared = if (home.isDirectory) home.walk().filter { it.extension == "class" }.map { it.readBytes() }.toList()
            else ZipFile(home).use { z -> z.entries().asSequence().filter { it.name.endsWith(".class") }.map { z.getInputStream(it).readBytes() }.toList() }
        assertTrue("the shared classes were found", shared.size > 200)
        val calls = shared.flatMap { read(DataInputStream(it.inputStream())).refs }.filter { it.first.startsWith("androidx/") }.toSet()
        assertTrue("the calls were read", calls.size > 300)
        val missing = calls.filter { (c, m, t) -> klass(c) == null || has(c, m + t) == false }.map { "${it.first}.${it.second}${it.third}" }
        assertEquals("not in the phone's libraries: " + missing.joinToString("\n"), 0, missing.size)
    }
}
