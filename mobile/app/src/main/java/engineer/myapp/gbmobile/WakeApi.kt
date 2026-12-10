package engineer.myapp.gbmobile

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * The Wake Claude screen's calls to the owner's own Ghost Browser server (/v1/wake/...), with the same durable
 * key the app's other cluster calls use (Authorization: Bearer clusterKey). Blocking: call off the main thread.
 */
object WakeApi {
    class Result(val code: Int, val text: String) {
        val ok get() = code in 200..299
        fun json(): JSONObject? = try { JSONObject(text) } catch (e: Exception) { null }
        /** The server's own words for a failure, else a plain one. */
        fun error(): String = json()?.optString("error")?.ifBlank { null }
            ?: when (code) { -2 -> "Sign in to your Ghost Browser first (Settings, Account & sync)."; -1 -> text.ifBlank { "No connection to your Ghost Browser." }
                404 -> "Your Ghost Browser does not have Wake Claude yet (it needs an update)."; 401 -> "Your sign-in expired: sign in again (Settings, Account & sync)."
                else -> "HTTP $code ${text.take(160)}" }
        /** A list answer: a bare array, or the array under [key] (or "items"). */
        fun list(key: String): List<JSONObject> {
            val arr: JSONArray? = try { JSONArray(text) } catch (e: Exception) { json()?.let { it.optJSONArray(key) ?: it.optJSONArray("items") } }
            return arr?.let { a -> (0 until a.length()).mapNotNull { a.optJSONObject(it) } } ?: emptyList()
        }
    }

    fun signedIn(ctx: Context): Boolean {
        val sp = ctx.getSharedPreferences("gb", Context.MODE_PRIVATE)
        return !(sp.getString("clusterUrl", "") ?: "").isBlank() && !(sp.getString("clusterKey", "") ?: "").isBlank()
    }

    fun call(ctx: Context, method: String, path: String, body: JSONObject? = null): Result {
        val sp = ctx.getSharedPreferences("gb", Context.MODE_PRIVATE)
        val base = (sp.getString("clusterUrl", "") ?: "").trim().trimEnd('/')
        val key = sp.getString("clusterKey", "") ?: ""
        if (base.isEmpty() || key.isBlank()) return Result(-2, "")
        return try {
            val c = java.net.URL(base + path).openConnection() as java.net.HttpURLConnection
            // Android's connection (OkHttp inside) takes PATCH; a plain JVM one does not, then POST + override header
            try { c.requestMethod = method } catch (e: java.net.ProtocolException) { c.requestMethod = "POST"; c.setRequestProperty("X-HTTP-Method-Override", method) }
            c.connectTimeout = 15000; c.readTimeout = 45000
            c.setRequestProperty("Authorization", "Bearer $key"); c.setRequestProperty("Accept", "application/json")
            if (body != null) { c.doOutput = true; c.setRequestProperty("Content-Type", "application/json"); c.outputStream.use { it.write(body.toString().toByteArray()) } }
            val code = c.responseCode
            val txt = (if (code in 200..299) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            Result(code, txt)
        } catch (e: Exception) { Result(-1, e.message ?: "network error") }
    }
}
