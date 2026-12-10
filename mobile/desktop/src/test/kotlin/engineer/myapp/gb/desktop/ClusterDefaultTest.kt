package engineer.myapp.gb.desktop

import kotlin.test.Test
import kotlin.test.assertEquals

/* The built-in instance is a build setting: a build without one starts with none, and a value that is
   not a plain origin is not taken. */
class ClusterDefaultTest {
    @Test fun `a build without the setting has no built-in instance`() {
        assertEquals("", Cluster.builtIn { null })
        assertEquals("", Cluster.builtIn { "  \n" })
    }

    @Test fun `the setting is taken as written`() {
        assertEquals("https://gb.example.com", Cluster.builtIn { "https://gb.example.com\n" })
    }

    @Test fun `a value that is not a plain origin is refused`() {
        assertEquals("", Cluster.builtIn { "https://gb.example.com/path" })
        assertEquals("", Cluster.builtIn { "javascript:alert(1)" })
        assertEquals("", Cluster.builtIn { throw IllegalStateException("unreadable") })
    }

    @Test fun `with no instance the control browser sits on a blank page`() {
        val before = Cluster.clusterUrl
        try {
            Cluster.clusterUrl = ""; assertEquals("about:blank", Cluster.controlUrl())
            Cluster.clusterUrl = "https://gb.example.com/"; assertEquals("https://gb.example.com/api/auth/state", Cluster.controlUrl())
        } finally { Cluster.clusterUrl = before }
    }
}
