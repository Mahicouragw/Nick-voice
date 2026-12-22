package com.nickvoice.screen

/** Small resource and freshness limits; OCR is descriptive and must never execute screen content. */
object ScreenTextPolicy {
    fun frameAllowed(width: Int, height: Int, rowStride: Int, pixelStride: Int): Boolean {
        if (width <= 0 || height <= 0 || pixelStride != 4 || rowStride <= 0 || rowStride % pixelStride != 0) return false
        val padded = rowStride / pixelStride
        return padded >= width && padded <= 8192 && height <= 8192 && padded.toLong() * height <= 8_000_000
    }
    fun recent(sampleTime: Long, now: Long): Boolean = sampleTime > 0 && now >= sampleTime && now - sampleTime <= 10_000
    fun boundedText(text: String): String = text.trim().take(800)
}
