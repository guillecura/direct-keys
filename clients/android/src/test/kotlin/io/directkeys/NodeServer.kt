package io.directkeys

import org.junit.Assume.assumeTrue
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit

/** The repository's folder: the shared vectors and the server the tests talk to. Gradle says where (build.gradle.kts). */
internal val repository = File(System.getProperty("direct-keys.repository") ?: "../..")

/**
 * The real server (test/serve.ts, run by Node 22.18 or later) on a port of this machine, for the client's flows. Without
 * Node these tests are skipped: a server made up here would only prove the client agrees with itself.
 */
internal object NodeServer {
    init {
        // The JVM sends a POST again by itself when the connection drops, which would hide the answers lost on purpose.
        System.setProperty("sun.net.http.retryPost", "false")
    }

    /** The API's address, or null when Node couldn't run it. */
    private val address: String? by lazy {
        try {
            val process = ProcessBuilder("node", File(repository, "test/serve.ts").path).redirectError(ProcessBuilder.Redirect.INHERIT).start()
            // It goes when its stdin closes; this is for a run that is stopped.
            Runtime.getRuntime().addShutdownHook(Thread { process.destroy(); process.waitFor(2, TimeUnit.SECONDS) })
            process.inputStream.bufferedReader().readLine()?.takeIf { it.startsWith("http://127.0.0.1:") }
        } catch (e: java.io.IOException) {
            null
        }
    }

    val url: String
        get() {
            assumeTrue("Node 22.18 or later runs the server these tests talk to", address != null)
            return address!!
        }

    /** `/test/…`: the server's clock, an account deleted, an answer lost or late, the record of another day. What it answers. */
    fun control(path: String): String {
        val connection = URL(url.removeSuffix("/keys") + "/test/$path").openConnection() as HttpURLConnection
        connection.requestMethod = "POST"
        check(connection.responseCode == 200)
        return connection.inputStream.bufferedReader().use { it.readText() }
    }
}
