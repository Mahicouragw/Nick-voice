package com.nick.bridge

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageFormat
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.util.Base64
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * One frame from the selfie camera, on demand.
 *
 * Small on purpose: no preview surface, no recording, no service to keep alive.
 * The agent asks "look at me", one JPEG comes back, the camera closes again. If
 * the phone refuses — no permission, camera busy, timeout — the answer is null
 * and `error()` says why, because a silent null has already cost this project
 * enough time.
 */
object CameraFrame {

    @Volatile private var lastError: String? = null

    fun error(): String? = lastError

    /** Blocking. Call from a background thread. */
    fun dataUrl(ctx: Context, maxWidth: Int = 640, quality: Int = 60): String? {
        val jpeg = capture(ctx) ?: return null
        return runCatching {
            val bitmap = BitmapFactory.decodeByteArray(jpeg, 0, jpeg.size) ?: return null
            val scale = minOf(1f, maxWidth.toFloat() / bitmap.width)
            val width = (bitmap.width * scale).toInt().coerceAtLeast(1)
            val height = (bitmap.height * scale).toInt().coerceAtLeast(1)
            val scaled = Bitmap.createScaledBitmap(bitmap, width, height, true)
            val out = ByteArrayOutputStream()
            scaled.compress(Bitmap.CompressFormat.JPEG, quality, out)
            if (scaled !== bitmap) scaled.recycle()
            bitmap.recycle()
            "data:image/jpeg;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
        }.getOrNull()
    }

    private fun capture(ctx: Context): ByteArray? {
        if (ctx.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            lastError = "camera permission not granted"
            return null
        }
        val manager = ctx.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
        if (manager == null) {
            lastError = "this phone has no camera service"
            return null
        }

        val thread = HandlerThread("nick-camera").apply { start() }
        val handler = Handler(thread.looper)
        val latch = CountDownLatch(1)
        var device: CameraDevice? = null
        var session: CameraCaptureSession? = null
        var reader: ImageReader? = null
        var jpeg: ByteArray? = null

        try {
            val id = chooseCamera(manager)
            if (id == null) {
                lastError = "no camera found"
                return null
            }
            val configs = manager.getCameraCharacteristics(id)
                .get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
            val size = configs?.getOutputSizes(ImageFormat.JPEG)
                ?.minByOrNull { it.width.toLong() * it.height }
            if (size == null) {
                lastError = "this camera cannot produce a JPEG"
                return null
            }

            val imageReader = ImageReader.newInstance(size.width, size.height, ImageFormat.JPEG, 1)
            reader = imageReader
            imageReader.setOnImageAvailableListener({ source ->
                try {
                    val image = source.acquireLatestImage()
                    if (image != null) {
                        try {
                            val buffer = image.planes[0].buffer
                            val bytes = ByteArray(buffer.remaining())
                            buffer.get(bytes)
                            jpeg = bytes
                        } finally {
                            image.close()
                        }
                    }
                } catch (e: Exception) {
                    lastError = e.message ?: "could not read the frame"
                } finally {
                    latch.countDown()
                }
            }, handler)

            manager.openCamera(id, object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) {
                    device = camera
                    try {
                        val surface = imageReader.surface
                        val request = camera
                            .createCaptureRequest(CameraDevice.TEMPLATE_STILL_CAPTURE)
                            .apply { addTarget(surface) }
                        camera.createCaptureSession(
                            listOf(surface),
                            object : CameraCaptureSession.StateCallback() {
                                override fun onConfigured(configured: CameraCaptureSession) {
                                    session = configured
                                    try {
                                        configured.capture(request.build(), null, handler)
                                    } catch (e: Exception) {
                                        lastError = e.message ?: "capture failed"
                                        latch.countDown()
                                    }
                                }

                                override fun onConfigureFailed(failed: CameraCaptureSession) {
                                    lastError = "the camera refused the session"
                                    latch.countDown()
                                }
                            },
                            handler,
                        )
                    } catch (e: Exception) {
                        lastError = e.message ?: "could not open a capture session"
                        latch.countDown()
                    }
                }

                override fun onDisconnected(camera: CameraDevice) {
                    camera.close()
                    device = null
                    lastError = lastError ?: "camera disconnected"
                    latch.countDown()
                }

                override fun onError(camera: CameraDevice, error: Int) {
                    camera.close()
                    device = null
                    lastError = "camera error $error"
                    latch.countDown()
                }
            }, handler)

            latch.await(5, TimeUnit.SECONDS)
            if (jpeg == null && lastError == null) lastError = "the camera did not answer in 5s"
            return jpeg
        } catch (e: Exception) {
            lastError = e.message ?: e.javaClass.simpleName
            return null
        } finally {
            runCatching { session?.close() }
            runCatching { device?.close() }
            runCatching { reader?.close() }
            runCatching { thread.quitSafely() }
        }
    }

    private fun chooseCamera(manager: CameraManager): String? {
        val ids = runCatching { manager.cameraIdList }.getOrNull() ?: return null
        for (id in ids) {
            val facing = runCatching {
                manager.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING)
            }.getOrNull()
            if (facing == CameraCharacteristics.LENS_FACING_FRONT) return id
        }
        return ids.firstOrNull()
    }
}
