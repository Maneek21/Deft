package ing.deft.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewFeature
import java.io.File
import java.util.concurrent.Executors

/** The whole app: the address screen, the web app of the saved server, and the offline screen. */
class MainActivity : ComponentActivity() {
    private val store get() = deft.store
    private val push get() = deft.push
    private val background = Executors.newSingleThreadExecutor()

    private lateinit var root: ViewGroup
    private lateinit var addressScreen: View
    private lateinit var offlineScreen: View
    private lateinit var webHolder: FrameLayout
    private lateinit var signInBar: View
    private lateinit var addressField: EditText
    private lateinit var addressError: TextView
    private lateinit var continueButton: Button

    private var web: WebView? = null
    private var failed = false
    private var retryUrl: String? = null
    private var keyboardShown = false

    // ---- Start and screens

    override fun onCreate(state: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(state)
        setContentView(R.layout.main)
        root = findViewById(R.id.root)
        addressScreen = findViewById(R.id.address_screen)
        offlineScreen = findViewById(R.id.offline_screen)
        webHolder = findViewById(R.id.web_holder)
        signInBar = findViewById(R.id.sign_in_bar)
        addressField = findViewById(R.id.address)
        addressError = findViewById(R.id.address_error)
        continueButton = findViewById(R.id.continue_button)

        continueButton.setOnClickListener { connect() }
        addressField.setOnEditorActionListener { _, action, _ -> (action == EditorInfo.IME_ACTION_GO).also { if (it) connect() } }
        findViewById<View>(R.id.change_address).setOnClickListener { askToChangeAddress() }
        findViewById<View>(R.id.offline_change_address).setOnClickListener { askToChangeAddress() }
        findViewById<View>(R.id.try_again).setOnClickListener { tryAgain() }

        // The page ends above the keyboard and inside the bars, so nothing of it is ever covered.
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime())
            val all = Insets.max(bars, keyboard)
            view.setPadding(all.left, all.top, all.right, all.bottom)
            keyboardShown = insets.isVisible(WindowInsetsCompat.Type.ime())
            showSignInBar()
            WindowInsetsCompat.CONSUMED
        }
        onBackPressedDispatcher.addCallback(this) {
            val view = web
            if (view != null && view.canGoBack() && !failed) view.goBack() else moveTaskToBack(true)
        }
        push.onChanged = { tellPageAboutToken() }

        val origin = store.origin
        if (origin == null) showAddressScreen("") else openServer(origin)
        if (intent.action == CHANGE_ADDRESS && state == null) askToChangeAddress()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.action == CHANGE_ADDRESS) askToChangeAddress()
        val origin = store.origin ?: return
        takePendingPage(origin)?.let { load(it) }
    }

    override fun onDestroy() {
        push.onChanged = null
        closeWeb()
        background.shutdownNow()
        super.onDestroy()
    }

    private fun showAddressScreen(typed: String) {
        addressField.setText(typed)
        addressError.isVisible = false
        addressScreen.isVisible = true
        webHolder.isVisible = false
        offlineScreen.isVisible = false
        showSignInBar()
        colourEdges(getColor(R.color.surface))
    }

    private fun connect() {
        val origin = try {
            Origin.typed(addressField.text.toString(), BuildConfig.DEBUG)
        } catch (error: AddressError) {
            return showAddressError(
                when (error.code) {
                    "empty" -> R.string.address_empty
                    "not_https" -> R.string.address_not_https
                    else -> R.string.address_invalid
                },
            )
        }
        addressError.isVisible = false
        continueButton.isEnabled = false
        continueButton.setText(R.string.checking)
        background.execute {
            val answer = ServerCheck.ask(origin)
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                continueButton.isEnabled = true
                continueButton.setText(R.string.continue_label)
                when (answer) {
                    ServerAnswer.Deft -> {
                        store.origin = origin
                        WindowCompat.getInsetsController(window, addressField).hide(WindowInsetsCompat.Type.ime())
                        openServer(origin)
                    }
                    ServerAnswer.Other -> showAddressError(R.string.address_not_deft, origin.label)
                    ServerAnswer.Unreachable -> showAddressError(R.string.address_unreachable, origin.label)
                    ServerAnswer.Insecure -> showAddressError(R.string.address_insecure, origin.label)
                    is ServerAnswer.Moved -> showAddressError(R.string.address_moved, origin.label, answer.to.label)
                }
            }
        }
    }

    private fun showAddressError(text: Int, vararg names: String) {
        addressError.text = getString(text, *names)
        addressError.isVisible = true
    }

    private fun askToChangeAddress() {
        val origin = store.origin ?: return
        AlertDialog.Builder(this)
            .setTitle(R.string.change_title)
            .setMessage(getString(R.string.change_text, origin.label))
            .setNegativeButton(R.string.cancel, null)
            .setPositiveButton(R.string.change_confirm) { _, _ -> leaveServer(origin) }
            .show()
    }

    /** The server's session, stored data, notifications and keys all go before another can be chosen. */
    private fun leaveServer(origin: Origin) {
        // First the page: while it runs it could write its session back.
        closeWeb()
        push.disable()
        store.origin = null
        CookieManager.getInstance().run { removeAllCookies(null); flush() }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
            WebStorageCompat.deleteBrowsingData(WebStorage.getInstance()) {}
        } else {
            WebStorage.getInstance().deleteAllData()
        }
        showAddressScreen(origin.label)
    }

    // ---- The web app

    private fun openServer(origin: Origin) {
        addressScreen.isVisible = false
        offlineScreen.isVisible = false
        webHolder.isVisible = true
        findViewById<TextView>(R.id.server_name).text = origin.label
        createWeb(origin)
        load(takePendingPage(origin) ?: "$origin/")
    }

    /** The page of a tapped notification, when it is one of the saved server's own. */
    private fun takePendingPage(origin: Origin): String? {
        val pending = deft.pendingPage ?: return null
        deft.pendingPage = null
        if (Origin.of(pending.origin) != origin) return null
        return notificationPage(pending.url, origin) ?: "$origin$DEFAULT_PAGE"
    }

    private fun load(url: String) {
        failed = false
        retryUrl = url
        web?.loadUrl(url)
    }

    private fun tryAgain() {
        val origin = store.origin ?: return
        load(retryUrl?.takeIf { destinationOf(it, origin) == Destination.INSIDE } ?: "$origin/")
    }

    private fun showOffline(url: String?) {
        if (web == null) return
        failed = true
        if (url != null) retryUrl = url
        offlineScreen.isVisible = true
        webHolder.isVisible = false
        showSignInBar()
        colourEdges(getColor(R.color.surface))
    }

    private fun closeWeb() {
        web?.let {
            webHolder.removeView(it)
            it.stopLoading()
            it.destroy()
        }
        web = null
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWeb(origin: Origin) {
        closeWeb()
        val view = WebView(this)
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            mediaPlaybackRequiresUserGesture = false // The other side of a call must be heard without a tap.
            setGeolocationEnabled(false)
        }
        view.setBackgroundColor(getColor(R.color.surface))
        view.webViewClient = Pages(origin)
        view.webChromeClient = Requests(origin)
        view.setDownloadListener { url, _, _, _, _ -> openOutside(url) }
        Bridge(origin, store, push, permission).attach(view)
        webHolder.addView(view, 0, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        web = view
    }

    private inner class Pages(private val origin: Origin) : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url.toString()
            if (!request.isForMainFrame) {
                // A frame may show what the page's own policy allows; it may not start another app.
                return request.url.scheme?.lowercase() !in setOf("https", "http", "about", "blob", "data")
            }
            return when (destinationOf(url, origin)) {
                Destination.INSIDE -> false
                Destination.BROWSER -> true.also { openOutside(url) }
                Destination.BLOCKED -> true
            }
        }

        override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
            // A form sent to another site does not pass through the check above.
            if (url != "about:blank" && destinationOf(url, origin) != Destination.INSIDE) {
                view.stopLoading()
                view.loadUrl("$origin/")
            }
        }

        override fun onPageCommitVisible(view: WebView, url: String) {
            if (failed) return
            offlineScreen.isVisible = false
            webHolder.isVisible = true
        }

        override fun onPageFinished(view: WebView, url: String) {
            if (failed) return
            readColours()
            if (store.pushChanged) tellPageAboutToken()
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
            showSignInBar()
            if (!failed) readColours()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) showOffline(request.url.toString())
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            // The proxy in front of Deft answers, Deft does not.
            if (request.isForMainFrame && response.statusCode in 502..504) showOffline(request.url.toString())
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            if (error.url == view.url || error.url == retryUrl) showOffline(error.url)
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            if (view === web) {
                val url = view.url
                createWeb(origin)
                load(url?.takeIf { destinationOf(it, origin) == Destination.INSIDE } ?: "$origin/")
            }
            return true
        }
    }

    private fun openOutside(url: String) {
        val origin = store.origin ?: return
        // A download from the server itself is handed over too; anything that is not a web, mail or phone address is not.
        if (destinationOf(url, origin) == Destination.BLOCKED) return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            // No app on this phone opens it.
        }
    }

    private fun tellPageAboutToken() {
        val origin = store.origin ?: return
        web?.evaluateJavascript(Bridge.changedEvent(origin), null)
    }

    // ---- Around the page

    private fun showSignInBar() {
        val path = web?.url?.let(Uri::parse)?.path
        signInBar.isVisible = path == "/login" && webHolder.isVisible && !failed && !keyboardShown
    }

    /** The strips behind the clock and the navigation bar take the page's own colour, light or dark. */
    private fun readColours() {
        web?.evaluateJavascript("document.body ? getComputedStyle(document.body).backgroundColor : ''") { text ->
            val rgb = Regex("""^"rgb\((\d+), (\d+), (\d+)\)"$""").find(text ?: "") ?: return@evaluateJavascript
            val (red, green, blue) = rgb.destructured
            if (webHolder.isVisible) colourEdges(Color.rgb(red.toInt(), green.toInt(), blue.toInt()))
        }
    }

    private fun colourEdges(colour: Int) {
        root.setBackgroundColor(colour)
        val light = Color.luminance(colour) > 0.4
        WindowCompat.getInsetsController(window, root).run {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // The page stays, with what was typed in it; it redraws itself for dark or light.
        if (webHolder.isVisible) web?.postDelayed({ readColours() }, 300) else recreate()
    }

    // ---- Permissions and files

    private var permissionAnswer: (() -> Unit)? = null
    private val permissionRequest = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        permissionAnswer?.invoke()
        permissionAnswer = null
    }

    private fun has(permission: String) = checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    /** Asks for what is missing, then goes on; what was refused shows in [has]. One question at a time. */
    private fun withPermissions(wanted: List<String>, then: () -> Unit) {
        val missing = wanted.filterNot(::has)
        if (missing.isEmpty() || permissionAnswer != null) return then()
        permissionAnswer = then
        permissionRequest.launch(missing.toTypedArray())
    }

    private val permission = object : NotificationPermission {
        private val allowed get() = getSystemService(android.app.NotificationManager::class.java).areNotificationsEnabled()

        override fun state(): String = when {
            allowed -> "granted"
            Build.VERSION.SDK_INT >= 33 && !has(Manifest.permission.POST_NOTIFICATIONS) &&
                (!store.askedForNotifications || shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) -> "prompt"
            else -> "denied"
        }

        override fun ask(done: (Boolean) -> Unit) {
            if (Build.VERSION.SDK_INT < 33 || allowed) return done(allowed)
            store.askedForNotifications = true
            withPermissions(listOf(Manifest.permission.POST_NOTIFICATIONS)) { done(allowed) }
        }
    }

    /** Another app answers the question for a file. It must not be able to name one of this app's own. */
    private fun isAnotherAppsFile(file: Uri) = file.scheme == "content" && file.authority?.substringAfterLast('@')?.startsWith(packageName) == false

    private var chosenFiles: ValueCallback<Array<Uri>>? = null
    private var photo: Uri? = null
    private val fileRequest = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val data = result.data
        val several = data?.clipData
        val files = when {
            result.resultCode != RESULT_OK -> null
            several != null -> (0 until several.itemCount).mapNotNull { several.getItemAt(it).uri }.filter(::isAnotherAppsFile).toTypedArray()
            data?.data != null -> listOfNotNull(data.data).filter(::isAnotherAppsFile).toTypedArray()
            else -> photo?.let { arrayOf(it) }
        }
        chosenFiles?.onReceiveValue(files)
        chosenFiles = null
        photo = null
    }

    private inner class Requests(private val origin: Origin) : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            val wanted = request.resources.mapNotNull {
                when (it) {
                    PermissionRequest.RESOURCE_AUDIO_CAPTURE -> it to Manifest.permission.RECORD_AUDIO
                    PermissionRequest.RESOURCE_VIDEO_CAPTURE -> it to Manifest.permission.CAMERA
                    else -> null
                }
            }
            if (Origin.of(request.origin.toString().trimEnd('/')) != origin || wanted.isEmpty()) return request.deny()
            withPermissions(wanted.map { it.second }) {
                val granted = wanted.filter { has(it.second) }.map { it.first }
                if (granted.isEmpty()) request.deny() else request.grant(granted.toTypedArray())
            }
        }

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            chosenFiles?.onReceiveValue(null)
            chosenFiles = callback
            val types = params.acceptTypes.filter { it.isNotBlank() }
            val photos = types.isEmpty() || types.any { it.startsWith("image/") || it == "*/*" }
            if (photos) withPermissions(listOf(Manifest.permission.CAMERA)) { chooseFiles(params, has(Manifest.permission.CAMERA)) }
            else chooseFiles(params, false)
            return true
        }
    }

    private fun chooseFiles(params: WebChromeClient.FileChooserParams, withCamera: Boolean) {
        val pick = Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
        // Only real types: a page may also give endings such as `.csv`, which Android does not understand.
        val types = params.acceptTypes.flatMap { it.split(',') }.map { it.trim() }.filter { it.contains('/') }
        if (types.isNotEmpty() && types.size == params.acceptTypes.count { it.isNotBlank() }) pick.putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
        if (params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        val chooser = Intent.createChooser(pick, null)
        if (withCamera) {
            val folder = File(cacheDir, "photos").apply { mkdirs() }
            // Yesterday's photos were uploaded or given up long ago.
            folder.listFiles()?.filter { it.lastModified() < System.currentTimeMillis() - 86_400_000 }?.forEach { it.delete() }
            photo = FileProvider.getUriForFile(this, "$packageName.photos", File(folder, "photo-${System.currentTimeMillis()}.jpg"))
            val camera = Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, photo)
                .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(camera))
        }
        try {
            fileRequest.launch(chooser)
        } catch (_: ActivityNotFoundException) {
            chosenFiles?.onReceiveValue(null)
            chosenFiles = null
        }
    }

    private companion object {
        const val CHANGE_ADDRESS = "ing.deft.app.CHANGE_ADDRESS"
    }
}
