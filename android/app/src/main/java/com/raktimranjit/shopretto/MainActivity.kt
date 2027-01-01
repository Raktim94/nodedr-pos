package com.raktimranjit.shopretto

import android.Manifest
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.util.Base64
import android.view.View
import android.view.WindowInsets
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * The shop's own ShopRetto server in a WebView, plus what a browser on a phone
 * cannot do: a native barcode scanner and Bluetooth receipt printers.
 */
class MainActivity : ComponentActivity() {
    private val prefs by lazy { getSharedPreferences("shop", MODE_PRIVATE) }
    private val printer by lazy { BluetoothPrinter(this) }
    private var web: WebView? = null

    private var pendingScan: ((String) -> Unit)? = null
    private val scanner = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        pendingScan?.invoke(it.data?.getStringExtra(ScanActivity.CODE).orEmpty())
        pendingScan = null
    }

    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private val filePicker = registerForActivityResult(ActivityResultContracts.GetContent()) {
        fileCallback?.onReceiveValue(if (it == null) emptyArray() else arrayOf(it))
        fileCallback = null
    }

    private var afterBluetooth: ((Boolean) -> Unit)? = null
    private val bluetoothPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        afterBluetooth?.invoke(it)
        afterBluetooth = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val view = web
                if (view != null && view.canGoBack()) view.goBack() else confirmLeave()
            }
        })
        val saved = prefs.getString("url", null)
        if (saved == null) showSetup(null) else showShop(saved)
    }

    private fun confirmLeave() {
        if (web == null) return finish()
        AlertDialog.Builder(this)
            .setMessage("Leave ShopRetto?")
            .setPositiveButton("Exit") { _, _ -> finish() }
            .setNeutralButton("Change server") { _, _ -> showSetup(null) }
            .setNegativeButton("Stay", null)
            .show()
    }

    // Keeps content clear of the status bar, navigation bar and keyboard
    // (edge-to-edge is enforced from Android 15).
    private fun fit(view: View) {
        val own = intArrayOf(view.paddingLeft, view.paddingTop, view.paddingRight, view.paddingBottom)
        if (Build.VERSION.SDK_INT >= 30) view.setOnApplyWindowInsetsListener { v, insets ->
            val i = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime() or WindowInsets.Type.displayCutout())
            v.setPadding(own[0] + i.left, own[1] + i.top, own[2] + i.right, own[3] + i.bottom)
            WindowInsets.CONSUMED
        }
    }

    private fun showSetup(message: String?) {
        web?.let { (it.parent as? FrameLayout)?.removeView(it); it.destroy() }
        web = null
        val root = layoutInflater.inflate(R.layout.setup, null)
        fit(root)
        setContentView(root)
        val url = root.findViewById<EditText>(R.id.url)
        val error = root.findViewById<TextView>(R.id.error)
        val connect = root.findViewById<Button>(R.id.connect)
        url.setText(prefs.getString("url", ""))
        error.text = message
        val go = {
            val address = normalize(url.text.toString())
            if (address != null) {
                connect.isEnabled = false
                error.text = getString(R.string.checking)
                thread {
                    val ok = isShopRetto(address)
                    runOnUiThread {
                        connect.isEnabled = true
                        if (ok) {
                            prefs.edit().putString("url", address).apply()
                            showShop(address)
                        } else error.text = getString(R.string.not_found)
                    }
                }
            } else error.text = getString(R.string.not_found)
        }
        connect.setOnClickListener { go() }
        url.setOnEditorActionListener { _, _, _ -> go(); true }
    }

    // "192.168.1.20:1994" -> "http://192.168.1.20:1994"; only the origin is kept.
    private fun normalize(input: String): String? {
        val text = input.trim()
        if (text.isEmpty()) return null
        val uri = Uri.parse(if ("://" in text) text else "http://$text")
        if (uri.scheme != "http" && uri.scheme != "https") return null
        if (uri.host.isNullOrEmpty() || uri.userInfo != null) return null
        return "${uri.scheme}://${uri.encodedAuthority}".lowercase()
    }

    private fun isShopRetto(base: String): Boolean = try {
        val connection = URL("$base/api/health").openConnection() as HttpURLConnection
        connection.connectTimeout = 6000
        connection.readTimeout = 6000
        val body = connection.inputStream.bufferedReader().use { it.readText() }
        JSONObject(body).let { it.optString("status") == "ok" && it.has("version") }
    } catch (e: Exception) {
        false
    }

    private fun sameOrigin(base: String, uri: Uri) = "${uri.scheme}://${uri.encodedAuthority}".lowercase() == base

    private fun showShop(base: String) {
        val view = WebView(this)
        web = view
        // A WebView ignores its own padding, so the insets go on a frame around it.
        val frame = FrameLayout(this)
        frame.addView(view, FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        fit(frame)
        setContentView(frame)
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
        }
        view.webViewClient = object : WebViewClient() {
            // Anything that is not the shop opens outside the app, so no other
            // site ever runs with the scanner and printer bridge.
            override fun shouldOverrideUrlLoading(v: WebView, request: WebResourceRequest): Boolean {
                if (sameOrigin(base, request.url)) return false
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, request.url))
                } catch (e: Exception) {
                    // No app can open it; stay where we are.
                }
                return true
            }

            override fun onReceivedError(v: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) showSetup("Could not reach $base: ${error.description}")
            }
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(v: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(emptyArray())
                fileCallback = callback
                filePicker.launch(params.acceptTypes.firstOrNull { it.contains('/') } ?: "*/*")
                return true
            }
        }
        view.setDownloadListener { url, _, disposition, mime, _ -> download(base, url, disposition, mime) }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            // Injected into the shop's origin only.
            try {
                WebViewCompat.addWebMessageListener(view, "ShopRettoAndroid", setOf(base)) { _, message, _, isMainFrame, reply ->
                    if (isMainFrame) handle(message.data ?: return@addWebMessageListener, reply)
                }
            } catch (e: IllegalArgumentException) {
                // A host name WebView will not accept as an origin: the shop
                // still works, without the scanner and printer.
            }
        }
        view.loadUrl("$base/login")
    }

    private fun handle(message: String, reply: JavaScriptReplyProxy) {
        val json = try { JSONObject(message) } catch (e: Exception) { return }
        val id = json.optInt("id")
        fun answer(ok: Boolean, result: String) = runOnUiThread {
            reply.postMessage(JSONObject().put("id", id).put("ok", ok).put("result", result).toString())
        }
        when (json.optString("action")) {
            "scan" -> {
                pendingScan = { answer(true, it) }
                scanner.launch(Intent(this, ScanActivity::class.java))
            }
            "pickPrinter" -> withBluetooth({ answer(false, it) }) {
                printer.pick { name -> if (name == null) answer(false, "No printer chosen") else answer(true, name) }
            }
            "print" -> withBluetooth({ answer(false, it) }) {
                val data = try { Base64.decode(json.optString("data"), Base64.DEFAULT) } catch (e: IllegalArgumentException) { ByteArray(0) }
                if (data.isEmpty()) answer(false, "Nothing to print")
                else printer.print(data) { error -> answer(error == null, error ?: "ok") }
            }
            else -> answer(false, "Unknown action")
        }
    }

    private fun withBluetooth(denied: (String) -> Unit, action: () -> Unit) {
        if (Build.VERSION.SDK_INT < 31 || checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED) return action()
        afterBluetooth = { granted -> if (granted) action() else denied("Allow Bluetooth to print receipts") }
        bluetoothPermission.launch(Manifest.permission.BLUETOOTH_CONNECT)
    }

    // Invoice PDFs and exports, with the signed-in session.
    private fun download(base: String, url: String, disposition: String?, mime: String?) {
        val uri = Uri.parse(url)
        if (!sameOrigin(base, uri)) return
        val name = URLUtil.guessFileName(url, disposition, mime)
        val request = DownloadManager.Request(uri)
            .addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url).orEmpty())
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
        if (Build.VERSION.SDK_INT >= 29) request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
        else request.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, name)
        getSystemService(DownloadManager::class.java).enqueue(request)
    }
}
