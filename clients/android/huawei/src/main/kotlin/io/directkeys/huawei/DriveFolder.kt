package io.directkeys.huawei

import android.content.Context
import android.content.Intent
import com.huawei.cloud.base.auth.DriveCredential
import com.huawei.cloud.base.http.ByteArrayContent
import com.huawei.cloud.base.http.HttpResponseException
import com.huawei.cloud.services.drive.Drive
import com.huawei.cloud.services.drive.DriveScopes
import com.huawei.cloud.services.drive.model.File
import com.huawei.hmf.tasks.Task
import com.huawei.hmf.tasks.Tasks
import com.huawei.hms.common.ApiException
import com.huawei.hms.support.account.AccountAuthManager
import com.huawei.hms.support.account.request.AccountAuthParams
import com.huawei.hms.support.account.request.AccountAuthParamsHelper
import com.huawei.hms.support.account.result.AuthAccount
import com.huawei.hms.support.account.service.AccountAuthService
import com.huawei.hms.support.api.entity.auth.Scope
import io.directkeys.PersonalStoreException
import io.directkeys.PersonalStoreException.Reason
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** The sign-in with HUAWEI ID, asking for one thing: the folder Drive keeps hidden for this app. */
internal object HuaweiId {
    private val folder = listOf(Scope(DriveScopes.SCOPE_DRIVE_APPDATA))

    fun service(context: Context): AccountAuthService = AccountAuthManager.getService(
        context,
        // The UnionID and the access token are what Drive's library signs its calls with.
        AccountAuthParamsHelper(AccountAuthParams.DEFAULT_AUTH_REQUEST_PARAM).setId().setAccessToken().setScopeList(folder).createParams(),
    )

    suspend fun allowed(data: Intent?): Boolean = try {
        data != null && AccountAuthManager.containScopes(done(AccountAuthManager.parseAuthResultFromIntent(data)), folder)
    } catch (e: PersonalStoreException) {
        false
    }

    /** The person as they signed in before, with nothing shown. Throws `REFUSED` when they haven't, or didn't allow the folder. */
    suspend fun current(context: Context): AuthAccount {
        val account = done(service(context).silentSignIn())
        if (!AccountAuthManager.containScopes(account, folder)) throw PersonalStoreException(Reason.REFUSED, "the app's folder in HUAWEI Drive wasn't allowed")
        return account
    }

    /** A new access token, for Drive's library when the one it has ends. It asks from a thread of its own, and waits. */
    fun freshToken(context: Context): String = try {
        Tasks.await(service(context).silentSignIn(), 15, TimeUnit.SECONDS).accessToken
    } catch (e: Exception) {
        throw IOException("HUAWEI ID gave no new token", e)
    }

    private suspend fun <T> done(task: Task<T>): T = suspendCancellableCoroutine { waiting ->
        task.addOnCompleteListener(Executor { it.run() }) { finished ->
            if (finished.isSuccessful) {
                waiting.resume(finished.result)
            } else {
                waiting.resumeWithException(failure(finished.exception))
            }
        }
    }

    /**
     * Account Kit's 2002, "the app has not been authorized", is what a silent sign-in answers when the person has to be shown
     * the sheet. Any other (2005 is the network's) is not having been able to ask: no button of the app's would mend it.
     */
    internal fun failure(e: Exception?): PersonalStoreException {
        val code = (e as? ApiException)?.statusCode
        val said = "${code ?: ""} ${e?.message ?: "cancelled"}".trim()
        return if (code == 2002) PersonalStoreException(Reason.REFUSED, "nobody has allowed the app with a HUAWEI ID: $said", e)
        else PersonalStoreException(Reason.UNAVAILABLE, "HUAWEI ID couldn't be asked: $said", e)
    }
}

/**
 * What Drive said no to, in the words of a [PersonalStoreException]. It answers with an HTTP status and, in the body, a code
 * whose last four digits say which case it is: a 403 is anything from terms nobody accepted to a full Drive.
 *
 * https://developer.huawei.com/consumer/en/doc/HMSCore-Guides/status-code-0000001050992633
 */
internal object DriveAnswer {
    /** The four digits, or null when the body has none. */
    fun code(body: String?): Int? = body?.let { Regex("\"errorCode\"\\s*:\\s*\"?\\d*?(\\d{4})\"?\\s*[,}]").find(it) }?.groupValues?.get(1)?.toIntOrNull()

    fun reason(status: Int, code: Int?): Reason = when {
        // Not authorized, or not any more: they said no, or haven't been asked, or took it back.
        status == 401 -> Reason.REFUSED
        code == 4033 -> Reason.TERMS
        code == 4032 -> Reason.UNSUPPORTED
        code == 4039 -> Reason.FULL
        // The policy being updated, a cursor or a lock that ended, too many requests, its own servers: it passes.
        code == 4031 || status in setOf(409, 410, 412, 429) || status >= 500 -> Reason.UNAVAILABLE
        else -> Reason.FAILED
    }

    /** The folder isn't there: Drive makes it with the first file. */
    fun isNoFolder(status: Int, code: Int?): Boolean = status == 404 || (status == 400 && code == 4009)

    /** With the status and the code, for whoever reads the app's log, and nothing else of the answer. */
    fun exception(status: Int, body: String?, cause: Throwable? = null): PersonalStoreException {
        val code = code(body)
        return PersonalStoreException(reason(status, code), "HUAWEI Drive answered $status${code?.let { " ($it)" }.orEmpty()}", cause)
    }
}

/** Drive Kit, as Huawei's guide uses it ("Storing App Data"): files whose parent is `applicationData`, in its container. */
internal class DriveFolder(private val context: Context) : Folder {
    override suspend fun files(): List<Folder.Kept> = drive { drive ->
        val found = mutableListOf<Folder.Kept>()
        var cursor: String? = null
        // A page has a hundred, and this app's folder a handful: the bound is for a cursor that never ends.
        for (page in 1..20) {
            val request = drive.files().list().setContainers(CONTAINER).setPageSize(100).setFields("category,nextCursor,files/id,files/fileName,files/size")
            if (cursor != null) request.setCursor(cursor)
            val answer = try {
                request.execute()
            } catch (e: HttpResponseException) {
                // Nobody has seen what it says of a folder with nothing in it yet: if it is that there is none, there are none.
                if (page == 1 && DriveAnswer.isNoFolder(e.statusCode, DriveAnswer.code(e.content))) return@drive emptyList<Folder.Kept>()
                throw e
            }
            // getSize(), not `size`: Drive's models are maps, and a map's size is how many fields it has.
            for (file in answer.getFiles().orEmpty()) found += Folder.Kept(file.getId(), file.getFileName().orEmpty(), file.getSize() ?: 0L)
            cursor = answer.getNextCursor()
            if (cursor.isNullOrEmpty()) break
        }
        found
    }

    override suspend fun read(file: Folder.Kept): ByteArray = drive { drive ->
        // A half is a line of text. Anything bigger isn't one, and an empty file has no range to ask for.
        if (file.size !in 1..MAX_BYTES) return@drive ByteArray(0)
        val request = drive.files().get(file.id)
        request.setForm("content")
        request.mediaHttpDownloader?.setContentRange(0, file.size - 1)?.setDirectDownloadEnabled(true)
        val out = ByteArrayOutputStream()
        request.executeContentAndDownloadTo(out)
        out.toByteArray()
    }

    override suspend fun create(name: String, bytes: ByteArray) {
        drive { drive ->
            val file = File().setFileName(name).setMimeType(TEXT).setParentFolder(listOf(CONTAINER))
            val request = drive.files().create(file, ByteArrayContent(TEXT, bytes))
            request.mediaHttpUploader?.setDirectUploadEnabled(true)
            request.setFields("id,fileName,size").execute()
        }
    }

    override suspend fun delete(file: Folder.Kept) {
        drive { drive -> drive.files().delete(file.id).execute() }
    }

    override suspend fun agreement(): String? = try {
        drive { drive ->
            val about: Map<*, *> = drive.about().get().setFields("*").execute()
            if (about["needUpdate"] == true) about["updateUrl"] as? String ?: DRIVE else null
        }
    } catch (e: PersonalStoreException) {
        // Terms never accepted at all: Huawei says to send the person there.
        if (e.reason == Reason.TERMS) DRIVE else throw e
    }

    /** Runs [work] off the main thread with a Drive signed in as the person, and says why when it can't. */
    private suspend fun <T> drive(work: (Drive) -> T): T {
        val account = HuaweiId.current(context)
        return withContext(Dispatchers.IO) {
            try {
                val credential = DriveCredential.Builder(account.unionId, DriveCredential.AccessMethod { HuaweiId.freshToken(context) }).build()
                work(Drive.Builder(credential.setAccessToken(account.accessToken), context).build())
            } catch (e: HttpResponseException) {
                throw DriveAnswer.exception(e.statusCode, e.content, e)
            } catch (e: IOException) {
                throw PersonalStoreException(Reason.UNAVAILABLE, "HUAWEI Drive couldn't be reached: ${e.message}", e)
            }
        }
    }

    private companion object {
        const val CONTAINER = "applicationData"
        const val DRIVE = "https://cloud.huawei.com/"
        const val TEXT = "text/plain"
        const val MAX_BYTES = 4096L
    }
}
