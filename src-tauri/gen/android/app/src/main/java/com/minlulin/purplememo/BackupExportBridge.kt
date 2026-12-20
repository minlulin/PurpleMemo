package com.minlulin.purplememo

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.io.File
import java.lang.ref.WeakReference
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Backup export: save the archive the user just built to a file they pick with
 * the system document picker (SAF, [Intent.ACTION_CREATE_DOCUMENT]).
 *
 * The archive bytes are already on disk: Rust ([mobile_backup.rs]) appends the
 * base64 chunks to one cache file, then calls [save] with that path, the file
 * name and the MIME type. This bridge launches the system save screen from the
 * live Activity, copies the cache file to the returned content URI off the main
 * thread, and answers a result string — `saved`, `cancelled`, `failed` or
 * `unavailable` — because nothing may be thrown across JNI.
 *
 * Like [BiometricBridge], the picker needs the live Activity (registered here
 * as a weak reference on create and resume) and waits for a human, so the
 * calling Rust thread blocks on a latch while the UI thread stays free. SAF
 * needs no storage permission.
 */
object BackupExportBridge {
    private const val TAG = "PurpleMemo"

    /** How long the calling thread waits for the picker before giving up. */
    private const val PICK_TIMEOUT_SECONDS = 600L

    /** The one temp name in the app cache directory used for an in-flight export. */
    private const val CACHE_FILE = "purple-memo-backup-export.tmp"

    @Volatile
    private var attached: WeakReference<WryActivity>? = null

    @Volatile
    private var appContext: Context? = null

    /** True while a picker is up, so two exports cannot race one Activity. */
    private val busy = AtomicBoolean(false)

    /**
     * The leftover sweep runs once per process, at the first attach.
     * `attach` also runs on every resume, and an export archive being
     * built (begin/chunks, before the picker) is indistinguishable from a
     * dead process's leftover by name alone — sweeping on resume deleted
     * in-flight exports. A leftover can only predate this process, so the
     * first attach is the only moment it can exist.
     */
    private val sweptOnce = AtomicBoolean(false)

    private val mainHandler = Handler(Looper.getMainLooper())

    @JvmStatic
    fun attach(activity: WryActivity) {
        attached = WeakReference(activity)
        appContext = activity.applicationContext
        if (sweptOnce.compareAndSet(false, true)) {
            sweepCache(activity.applicationContext)
        }
    }

    /**
     * Remove a leftover plaintext export archive from a process that died
     * mid-export. Only ever called at the first attach of a process (see
     * [sweptOnce]) and never while a picker is up, so it cannot delete an
     * in-flight export. Missing is success.
     */
    @JvmStatic
    fun sweepCache(context: Context): Boolean {
        if (busy.get()) return false
        return try {
            val stale = File(context.cacheDir, CACHE_FILE)
            if (stale.exists() && !stale.delete()) {
                Log.w(TAG, "a leftover backup export cache file could not be removed")
                false
            } else true
        } catch (e: Exception) {
            Log.w(TAG, "a leftover backup export cache file could not be removed", e)
            false
        }
    }

    /** The app cache directory; empty when no Activity is attached yet. */
    @JvmStatic
    fun cacheDir(): String =
        appContext?.cacheDir?.absolutePath ?: ""

    /**
     * Ask the system where to save, copy [sourcePath] there, and return the
     * outcome. Never throws: every failure is a result string.
     */
    @JvmStatic
    fun save(sourcePath: String, fileName: String, mimeType: String): String {
        val activity = attached?.get()?.takeIf { !it.isFinishing && !it.isDestroyed }
            ?: return "unavailable"
        val source = File(sourcePath)
        if (!source.isFile) return "failed"
        if (!busy.compareAndSet(false, true)) return "failed"
        try {
            val waiter = Waiter()
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(mimeType.ifBlank { "application/octet-stream" })
                .putExtra(Intent.EXTRA_TITLE, fileName)
            val posted = mainHandler.post {
                try {
                    activity.launchActivityForResult(intent) { result ->
                        val uri = result?.data?.data
                        if (result?.resultCode != Activity.RESULT_OK || uri == null) {
                            waiter.settle("cancelled")
                        } else {
                            copyToUri(activity, source, uri, waiter)
                        }
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "the save picker could not be opened", e)
                    waiter.settle("failed")
                }
            }
            if (!posted) return "failed"
            return waiter.await(PICK_TIMEOUT_SECONDS)
        } finally {
            busy.set(false)
        }
    }

    /** Copy the cache file to the chosen document off the main thread. */
    private fun copyToUri(activity: Activity, source: File, uri: Uri, waiter: Waiter) {
        Thread {
            try {
                // "wt" truncates an existing destination; plain "w" can leave
                // the tail of a larger file after the new archive.
                val output = activity.contentResolver.openOutputStream(uri, "wt")
                if (output == null) {
                    waiter.settle("failed")
                    return@Thread
                }
                source.inputStream().use { input ->
                    output.use { out -> input.copyTo(out) }
                }
                waiter.settle("saved")
            } catch (e: Exception) {
                Log.w(TAG, "copying the backup to the chosen file failed", e)
                waiter.settle("failed")
            }
        }.start()
    }

    /** One save's outcome, handed from the picker/copy thread to the caller. */
    private class Waiter {
        private val result = AtomicReference("failed")
        private val answered = AtomicBoolean(false)
        private val latch = CountDownLatch(1)

        /** Record the answer; the first one wins and a late callback is ignored. */
        fun settle(outcome: String) {
            if (answered.compareAndSet(false, true)) {
                result.set(outcome)
                latch.countDown()
            }
        }

        /** The outcome, or `cancelled` when the picker never answered in time. */
        fun await(seconds: Long): String = try {
            if (latch.await(seconds, TimeUnit.SECONDS)) result.get() else "cancelled"
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            Log.w(TAG, "the wait for the save picker was interrupted", e)
            "cancelled"
        }
    }
}
