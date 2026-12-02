package space.veneno.dusky

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import org.json.JSONObject

/**
 * O app é o site do dusky num WebView (o mesmo Chromium do Chrome: microfone, câmera e call
 * funcionam igual ao navegador), mais o que o navegador não faz:
 *   - a call continua com o app minimizado ou a tela apagada (CallService);
 *   - "voltar" no fim do histórico só manda o app pro fundo, sem fechar (fechar = sair da call);
 *   - girar a tela, teclado etc. não recriam a página (configChanges no manifesto);
 *   - links de fora abrem no navegador; enviar arquivo e baixar anexo funcionam.
 * O site fala com o app por window.DuskyAndroidNative (public/js/app/38-android.js).
 */
class MainActivity : Activity() {

    private lateinit var web: WebView
    private lateinit var root: FrameLayout
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingPermission: PermissionRequest? = null
    private var fullscreenView: View? = null
    private var fullscreenCallback: WebChromeClient.CustomViewCallback? = null
    private val siteHost: String = Uri.parse(BuildConfig.SITE_URL).host ?: ""

    companion object {
        private const val REQ_FILES = 10
        private const val REQ_MEDIA = 11
        private const val REQ_NOTIFY = 12
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        root = FrameLayout(this)
        root.setBackgroundColor(Color.parseColor("#16141F"))
        // só na build de depuração: inspecionar a página pelo chrome://inspect do computador
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        web = WebView(this)
        web.setBackgroundColor(Color.parseColor("#16141F"))
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(root)

        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            // som da call e dos sons do site sem precisar de toque antes
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            allowFileAccess = false
            allowContentAccess = true
            setSupportMultipleWindows(false)
            loadWithOverviewMode = true
            useWideViewPort = true
            // o site sabe que é o app (e o servidor também, nos logs)
            userAgentString = "$userAgentString duskyAndroid/${BuildConfig.VERSION_NAME}"
        }
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true)
        // o processo da página fica com a mesma prioridade do app (que, numa call, tem o serviço
        // em primeiro plano): o Android não mata a página quando ela some da tela
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)

        web.addJavascriptInterface(Bridge(), "DuskyAndroidNative")
        web.webViewClient = Client()
        web.webChromeClient = Chrome()
        web.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ -> download(url, userAgent, contentDisposition, mimeType) }

        CallService.actionListener = { action ->
            runOnUiThread {
                web.evaluateJavascript("window.__duskyAndroidAction && window.__duskyAndroidAction(${JSONObject.quote(action)})", null)
            }
        }

        val start = intent?.data?.takeIf { isSite(it) }?.toString() ?: "${BuildConfig.SITE_URL}/"
        if (savedInstanceState != null) web.restoreState(savedInstanceState) else web.loadUrl(start)
    }

    // link do dusky aberto de fora (convite) com o app já aberto
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val data = intent.data
        if (data != null && isSite(data)) web.loadUrl(data.toString())
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    // importante: NÃO chama web.onPause()/pauseTimers() — a página (e a call) seguem rodando
    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        when {
            fullscreenView != null -> fullscreenCallback?.onCustomViewHidden()
            web.canGoBack() -> web.goBack()
            // fechar a tela fecharia a página e a call: só manda pro fundo, igual ao botão "início"
            else -> moveTaskToBack(true)
        }
    }

    override fun onDestroy() {
        CallService.actionListener = null
        CallService.stop(this)
        web.destroy()
        super.onDestroy()
    }

    private fun isSite(uri: Uri): Boolean = uri.scheme == "https" && uri.host == siteHost

    private fun openOutside(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, "nenhum app pra abrir esse link", Toast.LENGTH_SHORT).show()
        }
    }

    private fun download(url: String, userAgent: String, contentDisposition: String?, mimeType: String?) {
        val uri = Uri.parse(url)
        if (uri.scheme != "https" && uri.scheme != "http") {
            Toast.makeText(this, "esse arquivo não dá pra baixar por aqui", Toast.LENGTH_SHORT).show()
            return
        }
        try {
            val name = URLUtil.guessFileName(url, contentDisposition, mimeType)
            val req = DownloadManager.Request(uri)
                .setMimeType(mimeType)
                .addRequestHeader("User-Agent", userAgent)
                .setTitle(name)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            // anexos pedem o login: vai o cookie do site junto (só pro próprio site)
            if (isSite(uri)) CookieManager.getInstance().getCookie(url)?.let { req.addRequestHeader("Cookie", it) }
            getSystemService(DownloadManager::class.java).enqueue(req)
            Toast.makeText(this, "baixando $name", Toast.LENGTH_SHORT).show()
        } catch (e: Exception) {
            openOutside(uri)
        }
    }

    // ---------- navegação ----------

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val uri = request.url
            // a página principal só navega no próprio site; o resto (e qualquer outro esquema) vai
            // pro app certo. Iframes (YouTube etc.) carregam normal dentro da página.
            if (!request.isForMainFrame) return false
            if (isSite(uri)) return false
            openOutside(uri)
            return true
        }

        // o processo da página caiu (memória): recarrega em vez de fechar o app
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            CallService.stop(this@MainActivity)
            root.removeView(web)
            web.destroy()
            recreate()
            return true
        }
    }

    // ---------- microfone/câmera, arquivos, tela cheia ----------

    private inner class Chrome : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            runOnUiThread {
                if (Uri.parse(request.origin.toString()).host != siteHost) {
                    request.deny()
                    return@runOnUiThread
                }
                val need = androidPermissionsFor(request.resources).filter {
                    checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED
                }
                if (need.isEmpty()) {
                    request.grant(request.resources)
                } else {
                    pendingPermission?.deny()
                    pendingPermission = request
                    requestPermissions(need.toTypedArray(), REQ_MEDIA)
                }
            }
        }

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            return try {
                val intent = params.createIntent().apply {
                    if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                startActivityForResult(intent, REQ_FILES)
                true
            } catch (_: ActivityNotFoundException) {
                fileCallback = null
                false
            }
        }

        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            fullscreenView?.let { root.removeView(it) }
            fullscreenView = view
            fullscreenCallback = callback
            root.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_FULLSCREEN or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
        }

        override fun onHideCustomView() {
            fullscreenView?.let { root.removeView(it) }
            fullscreenView = null
            fullscreenCallback = null
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_VISIBLE
        }
    }

    private fun androidPermissionsFor(resources: Array<String>): List<String> {
        val out = mutableListOf<String>()
        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE in resources) out += Manifest.permission.RECORD_AUDIO
        if (PermissionRequest.RESOURCE_VIDEO_CAPTURE in resources) out += Manifest.permission.CAMERA
        return out
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQ_MEDIA) return
        val req = pendingPermission ?: return
        pendingPermission = null
        val allowed = req.resources.filter { res ->
            androidPermissionsFor(arrayOf(res)).all { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }
        }
        if (allowed.isEmpty()) req.deny() else req.grant(allowed.toTypedArray())
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_FILES) return
        val cb = fileCallback ?: return
        fileCallback = null
        if (resultCode != RESULT_OK || data == null) {
            cb.onReceiveValue(null)
            return
        }
        val clip = data.clipData
        val uris = if (clip != null) Array(clip.itemCount) { clip.getItemAt(it).uri } else data.data?.let { arrayOf(it) }
        cb.onReceiveValue(uris)
    }

    // ---------- ponte com o site (public/js/app/38-android.js) ----------

    /** Só o estado da call: o pior que uma página de fora (iframe) poderia fazer com isto é
     *  mostrar a notificação de call — e mesmo isso é conferido pelo endereço da página. */
    inner class Bridge {
        @JavascriptInterface
        fun callState(json: String) {
            runOnUiThread {
                val url = web.url?.let { Uri.parse(it) }
                if (url == null || !isSite(url)) return@runOnUiThread
                val st = try { JSONObject(json) } catch (_: Exception) { return@runOnUiThread }
                if (st.optBoolean("inCall")) {
                    askNotificationPermissionOnce()
                    CallService.start(
                        this@MainActivity,
                        st.optString("channel", "call").take(60),
                        st.optBoolean("muted"),
                        st.optBoolean("deafened"),
                    )
                } else {
                    CallService.stop(this@MainActivity)
                }
            }
        }

        @JavascriptInterface
        fun version(): String = BuildConfig.VERSION_NAME
    }

    private var askedNotify = false
    private fun askNotificationPermissionOnce() {
        if (askedNotify || Build.VERSION.SDK_INT < 33) return
        askedNotify = true
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFY)
        }
    }
}
