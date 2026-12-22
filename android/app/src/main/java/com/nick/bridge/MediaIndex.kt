package com.nick.bridge

import android.content.ContentUris
import android.provider.MediaStore
import org.json.JSONArray
import org.json.JSONObject

/**
 * The media library, as the agent sees it: id, name, kind, duration, and the
 * content:// uri it needs to hand to another app.
 *
 * This is what makes "post the latest photo" possible without vision: the agent
 * picks a real filename from a real list, then selects that tile in the picker.
 */
object MediaIndex {
    private const val LIMIT = 40

    fun json(): JSONArray {
        val ctx = NickAccessibilityService.instance ?: return JSONArray()
        val out = JSONArray()
        val cols = arrayOf(
            MediaStore.MediaColumns._ID,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.DATE_ADDED,
            MediaStore.MediaColumns.MIME_TYPE,
        )
        ctx.contentResolver.query(
            MediaStore.Files.getContentUri("external"),
            cols,
            "${MediaStore.MediaColumns.MIME_TYPE} LIKE ? OR ${MediaStore.MediaColumns.MIME_TYPE} LIKE ?",
            arrayOf("image/%", "video/%"),
            "${MediaStore.MediaColumns.DATE_ADDED} DESC",
        )?.use { c ->
            while (c.moveToNext() && out.length() < LIMIT) {
                val id = c.getLong(0)
                val mime = c.getString(3) ?: continue
                val kind = if (mime.startsWith("video")) "video" else "photo"
                val uri = ContentUris.withAppendedId(
                    if (kind == "video") MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                    else MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    id,
                )
                out.put(
                    JSONObject().apply {
                        put("id", "m$id")
                        put("name", c.getString(1) ?: "item-$id")
                        put("kind", kind)
                        put("width", 0)
                        put("height", 0)
                        put("createdAt", (c.getLong(2) ?: 0L) * 1000)
                        put("uri", uri.toString())
                    },
                )
            }
        }
        return out
    }
}
