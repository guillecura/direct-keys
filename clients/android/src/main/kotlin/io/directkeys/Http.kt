package io.directkeys

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import kotlin.coroutines.cancellation.CancellationException

/** An answer from the server: its status, its text, and its `Retry-After` header when it had one. */
internal class Response(val status: Int, val text: String, val retryAfter: String? = null)

/**
 * The calls to a direct-keys server (docs/API.md): [path] under its base URL (`/release`, or nothing for the status), a
 * JSON [body] or none. Throws only when no answer came; a status that says no is an answer.
 */
internal fun interface Transport {
    suspend fun call(method: String, path: String, body: String?): Response
}

/** Over HttpURLConnection: no HTTP library to bring along for five calls. Called off the main thread ([DirectKeys]). */
internal class HttpTransport(
    baseUrl: String,
    private val timeoutMs: Int = 15_000,
    private val headers: suspend () -> Map<String, String>,
) : Transport {
    private val base = baseUrl.trimEnd('/')

    override suspend fun call(method: String, path: String, body: String?): Response {
        // The app's own session may need the network too, to renew itself: failing there is not having asked.
        val sent = try {
            headers()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            throw DirectKeysException("offline", cause = e)
        }
        try {
            val connection = URL(base + path).openConnection() as HttpURLConnection
            try {
                connection.requestMethod = method
                connection.connectTimeout = timeoutMs
                connection.readTimeout = timeoutMs
                connection.useCaches = false
                // An address that moved is a setting to fix, not one to follow with a half in hand.
                connection.instanceFollowRedirects = false
                for ((name, value) in sent) connection.setRequestProperty(name, value)
                connection.setRequestProperty("Accept", "application/json")
                // Only with a body: HttpURLConnection turns a GET that may write into a POST.
                connection.doOutput = body != null
                if (body != null) {
                    connection.setRequestProperty("Content-Type", "application/json")
                    connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                }
                val status = connection.responseCode
                val stream = if (status in 200..299) connection.inputStream else connection.errorStream
                val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
                return Response(status, text, connection.getHeaderField("Retry-After"))
            } finally {
                connection.disconnect()
            }
        } catch (e: IOException) {
            // The address and the error's text, never the body: it carries a half.
            throw DirectKeysException("offline", message = "$method $base$path: ${e.message ?: e}", cause = e)
        }
    }
}
