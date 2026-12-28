package com.buckyos.buckyosapp.content

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Environment
import android.os.StatFs
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject
import java.io.FileNotFoundException

/** The system's choice of a folder. Made with the activity: results need it from the start. */
class FolderChooser(private val activity: AppCompatActivity) {
  private var waiting: ((Uri?) -> Unit)? = null

  private val launcher = activity.registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
    // Kept, so that a download goes on in it after the app was ended.
    if (uri != null) activity.contentResolver.takePersistableUriPermission(uri, Folders.ACCESS)
    answer(uri)
  }

  private fun answer(uri: Uri?) {
    val callback = waiting
    waiting = null
    callback?.invoke(uri)
  }

  fun open(callback: (Uri?) -> Unit) {
    answer(null)
    waiting = callback
    try {
      launcher.launch(null)
    } catch (_: ActivityNotFoundException) {
      answer(null)
    }
  }
}

/**
 * Folders the user chose, for the Rust side (`download/android.rs`). Files there have no path of the file system: they
 * are found by asking the storage for what is in a folder, so what is known of it is remembered.
 */
object Folders {
  const val ACCESS = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
  private const val STORAGE = "com.android.externalstorage.documents"
  private const val FILE = "application/octet-stream"
  private const val KNOWN_FOLDERS = 64

  private class Failure(val kind: String) : Exception(kind)

  private class Tree(private val context: Context, private val uri: Uri) {
    private val resolver = context.contentResolver
    private val root = DocumentsContract.getTreeDocumentId(uri)
    /** The names in a folder and their documents, of the folders used last. */
    private val contents = object : LinkedHashMap<String, HashMap<String, String>>(16, 0.75f, true) {
      override fun removeEldestEntry(eldest: Map.Entry<String, HashMap<String, String>>) = size > KNOWN_FOLDERS
    }

    private fun document(id: String): Uri = DocumentsContract.buildDocumentUriUsingTree(uri, id)

    private fun <T> query(of: Uri, columns: Array<String>, read: (android.database.Cursor) -> T): T =
      resolver.query(of, columns, null, null, null)?.use(read) ?: throw Failure("missing")

    private fun nameOf(id: String): String? =
      query(document(id), arrayOf(Document.COLUMN_DISPLAY_NAME)) { if (it.moveToFirst()) it.getString(0) else null }

    val name: String get() = nameOf(root).orEmpty()

    private fun contentsOf(folder: String): HashMap<String, String> = contents.getOrPut(folder) {
      val children = DocumentsContract.buildChildDocumentsUriUsingTree(uri, folder)
      query(children, arrayOf(Document.COLUMN_DISPLAY_NAME, Document.COLUMN_DOCUMENT_ID)) { rows ->
        HashMap<String, String>().apply { while (rows.moveToNext()) put(rows.getString(0), rows.getString(1)) }
      }
    }

    /** The storage tells names apart as Android's own does: not by case. */
    private fun find(folder: String, name: String): String? {
      val known = contentsOf(folder)
      return known[name] ?: known.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
    }

    private fun find(path: String): String? = path.split('/').fold<String, String?>(root) { folder, name -> folder?.let { find(it, name) } }

    private fun parent(path: String): String {
      val above = path.substringBeforeLast('/', "")
      return if (above.isEmpty()) root else find(above) ?: throw Failure("missing")
    }

    /** Fails when the document did not get this name: something else has it, or the storage does not take it. */
    private fun named(id: String, name: String) {
      if (nameOf(id) != name) {
        throw Failure("exists")
      }
    }

    private fun make(path: String, type: String): String {
      val folder = parent(path)
      val name = path.substringAfterLast('/')
      if (find(folder, name) != null) throw Failure("exists")
      val made = DocumentsContract.createDocument(resolver, document(folder), type, name) ?: throw Failure("other")
      val id = DocumentsContract.getDocumentId(made)
      try {
        named(id, name)
      } catch (failure: Failure) {
        DocumentsContract.deleteDocument(resolver, made)
        throw failure
      }
      contentsOf(folder)[name] = id
      if (type == Document.MIME_TYPE_DIR) contents[id] = HashMap()
      return id
    }

    private fun open(path: String, keep: Boolean): Int {
      val id = find(path) ?: make(path, FILE)
      val file = resolver.openFileDescriptor(document(id), if (keep) "rw" else "rwt") ?: throw Failure("missing")
      return file.detachFd()
    }

    private fun rename(from: String, to: String) {
      val id = find(root, from) ?: throw Failure("missing")
      if (find(root, to) != null) throw Failure("exists")
      val renamed = DocumentsContract.renameDocument(resolver, document(id), to) ?: document(id)
      val now = DocumentsContract.getDocumentId(renamed)
      contents.clear()
      try {
        named(now, to)
      } catch (failure: Failure) {
        DocumentsContract.renameDocument(resolver, renamed, from)
        throw failure
      }
    }

    private fun remove(path: String) {
      val id = try {
        find(path)
      } catch (_: Failure) {
        null
      } ?: return
      if (!DocumentsContract.deleteDocument(resolver, document(id))) throw Failure("other")
      contents.clear()
    }

    /** Bytes that are free, null for a storage that is no volume of the device. */
    private fun free(): Long? {
      if (uri.authority != STORAGE) return null
      val volume = root.substringBefore(':')
      val path = if (volume == "primary") Environment.getExternalStorageDirectory().path else "/storage/$volume"
      return try {
        StatFs(path).availableBytes
      } catch (_: IllegalArgumentException) {
        null
      }
    }

    @Synchronized
    fun run(ask: JSONObject, answer: JSONObject) {
      val path = ask.optString("path")
      when (ask.getString("do")) {
        "enter" -> {
          // Other apps may have changed the folder since.
          contents.clear()
          val flags = query(document(root), arrayOf(Document.COLUMN_FLAGS)) { if (it.moveToFirst()) it.getInt(0) else 0 }
          if (flags and Document.FLAG_DIR_SUPPORTS_CREATE == 0) throw Failure("denied")
        }
        "free" -> answer.put("free", free())
        "exists" -> answer.put("exists", find(path) != null)
        "makeFolder" -> make(path, Document.MIME_TYPE_DIR)
        "makeFile" -> make(path, FILE)
        "open" -> answer.put("fd", open(path, ask.getBoolean("keep")))
        "rename" -> rename(path, ask.getString("to"))
        "remove" -> remove(path)
        else -> throw Failure("other")
      }
    }
  }

  private val trees = HashMap<String, Tree>()

  private fun tree(context: Context, uri: String) = synchronized(trees) { trees.getOrPut(uri) { Tree(context, Uri.parse(uri)) } }

  fun nameOf(context: Context, uri: Uri): String = tree(context, uri.toString()).name

  /** Waits for the storage: not for the main thread. */
  fun run(context: Context, json: String): String {
    val ask = JSONObject(json)
    val answer = JSONObject()
    val uri = ask.getString("tree")
    try {
      if (ask.getString("do") == "leave") leave(context, uri) else tree(context, uri).run(ask, answer)
    } catch (failure: Failure) {
      answer.put("error", failure.kind)
    } catch (_: FileNotFoundException) {
      answer.put("error", "missing")
    } catch (error: SecurityException) {
      // Taken back by the user, or the storage is gone.
      answer.put("error", "denied").put("message", error.toString())
    } catch (error: Exception) {
      answer.put("error", if (error is IllegalArgumentException && error.cause is FileNotFoundException) "missing" else "other").put("message", error.toString())
    }
    return answer.toString()
  }

  private fun leave(context: Context, uri: String) {
    synchronized(trees) { trees.remove(uri) }
    try {
      context.contentResolver.releasePersistableUriPermission(Uri.parse(uri), ACCESS)
    } catch (_: SecurityException) {
    }
  }
}
