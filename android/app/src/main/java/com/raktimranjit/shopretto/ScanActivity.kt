package com.raktimranjit.shopretto

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Bundle
import android.widget.Toast
import android.widget.ToggleButton
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.common.InputImage
import java.util.concurrent.Executors

/** Reads one barcode with the camera and returns it. */
class ScanActivity : ComponentActivity() {
    companion object { const val CODE = "code" }

    private val analysis = Executors.newSingleThreadExecutor()
    private val barcodes = BarcodeScanning.getClient()
    @Volatile private var done = false

    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        if (it) start() else {
            Toast.makeText(this, R.string.camera_denied, Toast.LENGTH_LONG).show()
            finish()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.scan)
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) start()
        else permission.launch(Manifest.permission.CAMERA)
    }

    private fun start() {
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            val provider = future.get()
            val preview = Preview.Builder().build()
            preview.surfaceProvider = findViewById<PreviewView>(R.id.preview).surfaceProvider
            val frames = ImageAnalysis.Builder().setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build()
            frames.setAnalyzer(analysis, ::read)
            val selector = if (provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)) CameraSelector.DEFAULT_BACK_CAMERA else CameraSelector.DEFAULT_FRONT_CAMERA
            try {
                provider.unbindAll()
                val camera = provider.bindToLifecycle(this, selector, preview, frames)
                val torch = findViewById<ToggleButton>(R.id.torch)
                torch.isEnabled = camera.cameraInfo.hasFlashUnit()
                torch.setOnCheckedChangeListener { _, on -> camera.cameraControl.enableTorch(on) }
            } catch (e: Exception) {
                Toast.makeText(this, e.message ?: "Camera could not start", Toast.LENGTH_LONG).show()
                finish()
            }
        }, mainExecutor)
    }

    @androidx.annotation.OptIn(ExperimentalGetImage::class)
    private fun read(frame: ImageProxy) {
        val image = frame.image
        if (image == null || done) return frame.close()
        barcodes.process(InputImage.fromMediaImage(image, frame.imageInfo.rotationDegrees))
            .addOnSuccessListener { found ->
                val code = found.firstNotNullOfOrNull { it.rawValue?.takeIf(String::isNotBlank) }
                if (code != null && !done) {
                    done = true
                    beep()
                    setResult(RESULT_OK, Intent().putExtra(CODE, code))
                    finish()
                }
            }
            .addOnCompleteListener { frame.close() }
    }

    private fun beep() {
        val tone = ToneGenerator(AudioManager.STREAM_NOTIFICATION, 80)
        tone.startTone(ToneGenerator.TONE_PROP_BEEP, 120)
        window.decorView.postDelayed({ tone.release() }, 200)
    }

    override fun onDestroy() {
        super.onDestroy()
        analysis.shutdown()
        barcodes.close()
    }
}
