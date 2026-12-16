package com.buckyos.buckyosapp.content

import android.content.ContentResolver
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.ThumbnailUtils
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Base64
import android.util.Log
import android.util.Size
import android.webkit.MimeTypeMap
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import androidx.core.content.IntentCompat
import com.buckyos.buckyosapp.MainActivity
import com.buckyos.buckyosapp.NativeBridge
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * What the user shares with the client from another app. The system lets its files be read only
 * while it is handed over, so they are copied first. An app of a Zone reads the copies under an
 * address of its own page (`/.buckyos/share/<share>/<n>`), in the one window the share was given to.
 */
class Shares(private val activity: MainActivity) {
  private class Copy(val name: String, val mime: String, val size: Long, val file: File)

  private class Share {
    @Volatile var copies: List<Copy> = emptyList()
    @Volatile var view: String? = null
    @Volatile var dropped = false
  }

  private class Refused(val reason: String) : Exception(reason)

  private val shares = ConcurrentHashMap<String, Share>()
  private val root = File(activity.cacheDir, "share")
  private val work = Executors.newSingleThreadExecutor()

  init {
    work.execute { root.deleteRecursively() }
  }

  // ---- taking it in ----

  fun take(intent: Intent?) {
    if (intent?.action != Intent.ACTION_SEND && intent?.action != Intent.ACTION_SEND_MULTIPLE) return
    // From the recent apps list the old intent comes again.
    if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
    val id = UUID.randomUUID().toString().replace("-", "")
    val share = Share()
    shares[id] = share
    val from = sender()
    tell(id, "reading") { put("origin", from) }
    work.execute {
      try {
        val text = text(intent)
        val streams = streams(intent)
        if (streams.size > MAX_ITEMS) throw Refused("many")
        share.copies = copy(share, File(root, id), streams, intent.type)
        if (share.dropped) return@execute
        if (text == null && share.copies.isEmpty()) throw Refused("empty")
        tell(id, "ready") {
          put("origin", from)
          put("title", title(intent))
          put("text", text ?: JSONObject.NULL)
          put("dir", File(root, id).path)
          put("thumbnail", share.copies.firstOrNull()?.let(::thumbnail) ?: JSONObject.NULL)
          put("files", JSONArray().apply {
            share.copies.forEach { put(JSONObject().put("name", it.name).put("mime", it.mime).put("size", it.size)) }
          })
        }
      } catch (error: Exception) {
        Log.w("BuckyOS", "a share was not taken in: $error")
        val told = !share.dropped
        shares.remove(id)
        File(root, id).deleteRecursively()
        if (told) tell(id, "failed") { put("reason", (error as? Refused)?.reason ?: "unreadable") }
      }
    }
  }

  private fun tell(id: String, state: String, fill: JSONObject.() -> Unit) =
    NativeBridge.onEvent(JSONObject().put("kind", "share").put("id", id).put("state", state).apply(fill).toString())

  /** The name of the app it comes from, to show only: the app itself says who it is. */
  private fun sender(): Any {
    val name = activity.referrer?.takeIf { it.scheme == "android-app" }?.host ?: return JSONObject.NULL
    return try {
      val manager = activity.packageManager
      manager.getApplicationLabel(manager.getApplicationInfo(name, 0)).toString()
    } catch (_: Exception) {
      name
    }
  }

  private fun title(intent: Intent): Any =
    (intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT) ?: intent.getCharSequenceExtra(Intent.EXTRA_TITLE))?.toString() ?: JSONObject.NULL

  private fun text(intent: Intent): String? {
    val parts = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.let { listOf(it) } ?: intent.getCharSequenceArrayListExtra(Intent.EXTRA_TEXT).orEmpty()
    val text = parts.filterNotNull().joinToString("\n").trim()
    if (text.length > MAX_TEXT || text.toByteArray().size > MAX_TEXT) throw Refused("long")
    return text.ifEmpty { null }
  }

  private fun streams(intent: Intent): List<Uri> =
    if (intent.action == Intent.ACTION_SEND) {
      listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
    } else {
      IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty().filterNotNull()
    }

  /** Whatever this app may read and others may not must not leave it because another app names it here. */
  private fun check(uri: Uri) {
    if (uri.scheme != ContentResolver.SCHEME_CONTENT) throw Refused("refused")
    // `<user>@` before the name is the system's way to say whose provider it is.
    val authority = uri.authority.orEmpty().substringAfterLast('@')
    val provider = activity.packageManager.resolveContentProvider(authority, 0)
    if (authority.isEmpty() || authority.startsWith("${activity.packageName}.") || provider?.packageName == activity.packageName) throw Refused("refused")
  }

  private fun copy(share: Share, folder: File, streams: List<Uri>, type: String?): List<Copy> {
    streams.forEach(::check)
    if (streams.isEmpty()) return emptyList()
    if (!folder.mkdirs()) throw Refused("space")
    val known = streams.map(::describe)
    if (known.sumOf { it.second ?: 0L } > root.usableSpace - SPARE_BYTES) throw Refused("space")
    return streams.mapIndexed { index, uri ->
      val file = File(folder, index.toString())
      val given = activity.contentResolver.getType(uri) ?: type
      val name = clean(known[index].first ?: uri.lastPathSegment.orEmpty().substringAfterLast('/'))
      val byName = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
      val mime = given?.substringBefore(';')?.trim()?.lowercase()?.takeIf { MIME.matches(it) && it != UNKNOWN } ?: byName ?: UNKNOWN
      write(share, uri, file)
      Copy(named(name, mime, index), mime, file.length(), file)
    }
  }

  private fun describe(uri: Uri): Pair<String?, Long?> = try {
    activity.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { row ->
      if (!row.moveToFirst()) return@use null
      val name = row.getColumnIndex(OpenableColumns.DISPLAY_NAME).takeIf { it >= 0 }?.let(row::getString)
      val size = row.getColumnIndex(OpenableColumns.SIZE).takeIf { it >= 0 && !row.isNull(it) }?.let(row::getLong)
      name to size
    } ?: (null to null)
  } catch (_: Exception) {
    null to null
  }

  private fun write(share: Share, uri: Uri, file: File) {
    val input = activity.contentResolver.openInputStream(uri) ?: throw IOException("nothing to read")
    input.use {
      file.outputStream().use { output ->
        val buffer = ByteArray(128 * 1024)
        while (!share.dropped) {
          val count = input.read(buffer)
          if (count < 0) return
          try {
            output.write(buffer, 0, count)
          } catch (error: IOException) {
            throw if (root.usableSpace < SPARE_BYTES) Refused("space") else error
          }
        }
        throw IOException("dropped")
      }
    }
  }

  private fun clean(name: String): String {
    val plain = name.replace(Regex("[\\\\/:*?\"<>|\\p{Cc}\\p{Cf}]"), "_").trim().trimEnd('.', ' ')
    if (plain.length <= MAX_NAME) return plain
    val extension = plain.substringAfterLast('.', "").takeIf { it.length in 1..10 }?.let { ".$it" }.orEmpty()
    return plain.take(MAX_NAME - extension.length) + extension
  }

  private fun named(name: String, mime: String, index: Int): String {
    val known = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)
    val stem = name.trimStart('.').ifEmpty { "file-${index + 1}" }
    return if (stem.contains('.') || known == null) stem else "$stem.$known"
  }

  private fun thumbnail(copy: Copy): String? = try {
    picture(copy)?.let {
      val small = ThumbnailUtils.extractThumbnail(it, THUMBNAIL, THUMBNAIL)
      val bytes = ByteArrayOutputStream().also { out -> small.compress(Bitmap.CompressFormat.JPEG, 80, out) }
      "data:image/jpeg;base64," + Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
    }
  } catch (_: Exception) {
    null
  }

  @Suppress("DEPRECATION")
  private fun picture(copy: Copy): Bitmap? {
    val video = copy.mime.startsWith("video/")
    if (!video && !copy.mime.startsWith("image/")) return null
    if (Build.VERSION.SDK_INT >= 29) {
      val size = Size(2 * THUMBNAIL, 2 * THUMBNAIL)
      return if (video) ThumbnailUtils.createVideoThumbnail(copy.file, size, null) else ThumbnailUtils.createImageThumbnail(copy.file, size, null)
    }
    if (video) return ThumbnailUtils.createVideoThumbnail(copy.file.path, MediaStore.Images.Thumbnails.MINI_KIND)
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(copy.file.path, bounds)
    val scale = minOf(bounds.outWidth, bounds.outHeight) / THUMBNAIL
    return BitmapFactory.decodeFile(copy.file.path, BitmapFactory.Options().apply { inSampleSize = maxOf(1, scale) })
  }

  // ---- handing it on ----

  /** From now on this window, and no other, reads the files. */
  fun give(id: String, view: String): Boolean {
    val share = shares[id] ?: return false
    share.view = view
    return true
  }

  fun drop(id: String) {
    shares.remove(id)?.dropped = true
    if (ID.matches(id)) work.execute { File(root, id).deleteRecursively() }
  }

  /** What a page gets under `PATH`. Called on a thread of the WebView that loads things. */
  fun answer(view: String, request: WebResourceRequest): WebResourceResponse {
    val parts = request.url.encodedPath.orEmpty().removePrefix(PATH).split('/')
    val share = shares[parts[0]]?.takeIf { it.view == view }
    val copy = parts.takeIf { it.size == 2 && request.method == "GET" }?.get(1)?.toIntOrNull()?.let { share?.copies?.getOrNull(it) }
    val stream = try {
      copy?.let { FileInputStream(it.file) }
    } catch (_: IOException) {
      null
    }
    if (copy == null || stream == null) {
      return WebResourceResponse("text/plain", "utf-8", 404, "Not Found", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(ByteArray(0)))
    }
    val headers = mapOf(
      "Cache-Control" to "no-store",
      "Content-Length" to copy.size.toString(),
      "Content-Disposition" to "attachment",
      "X-Content-Type-Options" to "nosniff",
    )
    // The page knows the type from the share. Opened as a page, a shared file must not run as one of the app's.
    return WebResourceResponse(UNKNOWN, null, 200, "OK", headers, stream)
  }

  companion object {
    const val PATH = "/.buckyos/share/"
    private const val UNKNOWN = "application/octet-stream"
    private const val MAX_ITEMS = 20
    private const val MAX_TEXT = 64 * 1024
    private const val MAX_NAME = 120
    private const val SPARE_BYTES = 64L * 1024 * 1024
    private const val THUMBNAIL = 160
    private val ID = Regex("[0-9a-f]{32}")
    private val MIME = Regex("[\\w.+-]+/[\\w.+-]+")
  }
}
