package ing.deft.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.print.PageRange
import android.print.PrintAttributes
import android.print.PrintDocumentAdapter
import android.print.PrintJob
import android.print.PrintJobInfo
import android.print.PrintManager
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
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
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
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

    private enum class Screen { ADDRESS, PAGE, OFFLINE }

    private var screen = Screen.ADDRESS
    private var addressProblem: String? = null

    /** What the button of the address screen says while nothing can be entered, or null. */
    private var waiting: Int? = null
    private var insecure = false

    private var web: WebView? = null
    private var bridge: Bridge? = null
    private var failed = false
    private val ends = PageEnds()

    /** The web view's process ended while the app was not in front: a new one is made when it is again. */
    private var renew = false
    private var retryUrl: String? = null
    private var keyboardShown = false
    private var edges = 0
    private var started = false
    private lateinit var look: Configuration

    // ---- Start and screens

    override fun onCreate(state: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(state)
        look = Configuration(resources.configuration)
        inflateScreens()
        onBackPressedDispatcher.addCallback(this) {
            val view = web
            if (view != null && view.canGoBack() && !failed) view.goBack() else moveTaskToBack(true)
        }
        push.onChanged = { tellPageAboutToken() }

        photo = state?.getString("photo")?.let(::File)
        toSave.addAll(state?.getStringArrayList("to_save").orEmpty().map(::File))
        askingWhere = state?.getBoolean("asking_where") == true

        val origin = store.origin
        when {
            store.clearing -> clearLastServer("")
            origin == null -> {
                addressProblem = state?.getString("problem")
                show(Screen.ADDRESS)
            }
            else -> openServer(origin, state?.getString("page"))
        }
        if (intent.action == CHANGE_ADDRESS && state == null) askToChangeAddress()
    }

    /** Also for a new look: dark or light and the size of text are read when a screen is made. The page itself stays. */
    private fun inflateScreens() {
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
    }

    override fun onStart() {
        super.onStart()
        started = true
        if (renew) renewWeb()
        askWhereToSave()
    }

    override fun onStop() {
        started = false
        super.onStop()
    }

    override fun onSaveInstanceState(state: Bundle) {
        super.onSaveInstanceState(state)
        state.putString("page", currentPage())
        state.putString("problem", addressProblem)
        state.putString("photo", photo?.path)
        state.putStringArrayList("to_save", ArrayList(toSave.map { it.path }))
        state.putBoolean("asking_where", askingWhere)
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

    /** Shows [next], or what changed on the screen that is there. */
    private fun show(next: Screen = screen) {
        screen = next
        addressScreen.isVisible = next == Screen.ADDRESS
        webHolder.isVisible = next == Screen.PAGE
        offlineScreen.isVisible = next == Screen.OFFLINE
        addressError.text = addressProblem
        addressError.isVisible = addressProblem != null
        addressField.isEnabled = waiting != R.string.clearing
        continueButton.isEnabled = waiting == null
        continueButton.setText(waiting ?: R.string.continue_label)
        val name = store.origin?.label.orEmpty()
        findViewById<TextView>(R.id.server_name).text = name
        findViewById<TextView>(R.id.offline_title).setText(if (insecure) R.string.insecure_title else R.string.offline_title)
        findViewById<TextView>(R.id.offline_text).text = if (insecure) getString(R.string.insecure_text, name) else getString(R.string.offline_text)
        showSignInBar()
        if (next != Screen.PAGE) colourEdges(getColor(R.color.surface))
    }

    private fun connect() {
        if (waiting != null) return
        val typed = addressField.text.toString()
        val origin = try {
            Origin.typed(typed, BuildConfig.DEBUG)
        } catch (error: AddressError) {
            return showAddressError(
                when (error.code) {
                    "empty" -> R.string.address_empty
                    "not_https" -> R.string.address_not_https
                    else -> R.string.address_invalid
                },
            )
        }
        addressProblem = null
        waiting = R.string.checking
        show()
        background.execute {
            val answer = ServerCheck.ask(origin)
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                waiting = null
                show()
                // Another address was typed meanwhile: this answer is not about it.
                if (addressField.text.toString() != typed) return@runOnUiThread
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
        addressProblem = getString(text, *names)
        show()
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
        deft.pendingPage = null
        photo = null
        toSave.clear()
        store.clearing = true
        store.origin = null
        clearLastServer(origin.label)
    }

    /** Another address can be entered only when nothing of the last server is left. */
    private fun clearLastServer(typed: String) {
        addressField.setText(typed)
        addressProblem = null
        waiting = R.string.clearing
        show(Screen.ADDRESS)
        deft.fileWork.execute {
            listOf(PHOTOS, FILES).forEach { File(cacheDir, it).deleteRecursively() }
            runOnUiThread {
                if (!isDestroyed) deleteSiteData {
                    store.clearing = false
                    waiting = null
                    if (!isDestroyed) show()
                }
            }
        }
    }

    private fun deleteSiteData(done: () -> Unit) {
        WebView(this).run {
            clearCache(true)
            destroy()
        }
        val cookies = CookieManager.getInstance()
        cookies.removeAllCookies {
            cookies.flush()
            val storage = WebStorage.getInstance()
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
                WebStorageCompat.deleteBrowsingData(storage) { done() }
            } else {
                // An older web view does not say when it is done, but it answers this question after it.
                storage.deleteAllData()
                storage.getOrigins { done() }
            }
        }
    }

    // ---- The web app

    private fun openServer(origin: Origin, lastPage: String? = null) {
        insecure = false
        show(Screen.PAGE)
        createWeb(origin)
        load(takePendingPage(origin) ?: lastPage?.takeIf { destinationOf(it, origin) == Destination.INSIDE } ?: "$origin/")
    }

    /** The page of a tapped notification, when it is one of the saved server's own. */
    private fun takePendingPage(origin: Origin): String? {
        val pending = deft.pendingPage ?: return null
        deft.pendingPage = null
        if (Origin.of(pending.origin) != origin) return null
        return notificationPage(pending.url, origin) ?: "$origin$DEFAULT_PAGE"
    }

    /** The page that is open or on its way, as the web view writes it. Also set off the main thread. */
    @Volatile private var pageUrl: String? = null

    private fun load(url: String) {
        failed = false
        insecure = false
        retryUrl = url
        pageUrl = url
        web?.loadUrl(url)
    }

    private fun tryAgain() {
        val origin = store.origin ?: return
        load(retryUrl?.takeIf { destinationOf(it, origin) == Destination.INSIDE } ?: "$origin/")
    }

    private fun showOffline(url: String?, certificate: Boolean = false) {
        if (web == null) return
        failed = true
        if (certificate) insecure = true
        if (url != null) retryUrl = url
        show(Screen.OFFLINE)
    }

    /** The page that is open, or the one that is wanted. */
    private fun currentPage() = if (failed) retryUrl else web?.url ?: retryUrl

    /** After the web view's process ended: the same page again, or the offline screen when that happened too often. */
    private fun renewWeb() {
        renew = false
        val origin = store.origin ?: return
        createWeb(origin)
        if (failed) showOffline(retryUrl) else tryAgain()
    }

    private fun closeWeb() {
        web?.let {
            webHolder.removeView(it)
            it.stopLoading()
            it.destroy()
        }
        web = null
        chosenFiles = null // The page that asked is gone; a photo made meanwhile is offered at the next question.
        bridge?.forgetFiles()
        bridge = null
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
            textZoom = textSize()
        }
        view.setBackgroundColor(getColor(R.color.surface))
        view.webViewClient = Pages(origin)
        view.webChromeClient = Requests(origin)
        view.setDownloadListener { url, _, _, _, _ -> openOutside(url) }
        bridge = Bridge(origin, store, push, permission, requests, PageFiles(File(cacheDir, FILES)), deft.fileWork).also { it.attach(view) }
        addPage(view)
        web = view
    }

    private fun addPage(view: WebView) =
        webHolder.addView(view, 0, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

    private inner class Pages(private val origin: Origin) : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url.toString()
            if (!request.isForMainFrame) {
                // A frame may show what the page's own policy allows; it may not start another app.
                return request.url.scheme?.lowercase() !in setOf("https", "http", "about", "blob", "data")
            }
            return when (destinationOf(url, origin)) {
                Destination.INSIDE -> false.also { pageUrl = url }
                Destination.BROWSER -> true.also { openOutside(url) }
                Destination.BLOCKED -> true
            }
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            if (!request.isForMainFrame) return null
            val url = request.url.toString()
            if (destinationOf(url, origin) == Destination.INSIDE) {
                pageUrl = url
                return null
            }
            // A form does not pass through the check above. "No content" keeps the page, and nothing leaves the phone.
            return WebResourceResponse("text/plain", "utf-8", 204, "No Content", emptyMap(), ByteArrayInputStream(ByteArray(0)))
        }

        override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
            bridge?.forgetFiles()
            // Whatever way led to another site, it is not shown here.
            if (url != "about:blank" && destinationOf(url, origin) != Destination.INSIDE) {
                view.stopLoading()
                view.loadUrl("$origin/")
            }
        }

        override fun onPageCommitVisible(view: WebView, url: String) {
            if (failed) return
            insecure = false
            if (screen != Screen.PAGE) show(Screen.PAGE)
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
            if (request.isForMainFrame) showOffline(request.url.toString(), error.errorCode == ERROR_FAILED_SSL_HANDSHAKE)
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            // The proxy in front of Deft answers, Deft does not.
            if (request.isForMainFrame && response.statusCode in 502..504) showOffline(request.url.toString())
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            if (isPageOf(origin, error.url, pageUrl)) showOffline(error.url, certificate = true)
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            if (view !== web) return true
            retryUrl = currentPage()
            failed = ends.tooMany(SystemClock.elapsedRealtime())
            closeWeb()
            renew = true
            if (started) renewWeb()
            return true
        }
    }

    private fun openOutside(url: String) {
        val origin = store.origin ?: return
        // A download from the server itself is handed over too; anything that is not a web, mail or phone address is not.
        if (destinationOf(url, origin) == Destination.BLOCKED) return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url).normalizeScheme()).addCategory(Intent.CATEGORY_BROWSABLE))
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
        signInBar.isVisible = path == "/login" && screen == Screen.PAGE && !failed && !keyboardShown
    }

    /**
     * The strips behind the clock and the navigation bar take the page's own colour, light or dark. Some pages, sign-in
     * for one, lay a colour of their own over the page's background, so it is the one at the top that counts. A page
     * inside the web app is drawn some time after its address changed, so it is looked at a few times.
     */
    private fun readColours() {
        root.removeCallbacks(lookAtPage)
        listOf(0L, 300L, 1000L, 3000L).forEach { root.postDelayed(lookAtPage, it) }
    }

    private val lookAtPage = Runnable {
        web?.evaluateJavascript(COLOURS_AT_THE_TOP) { text ->
            val colour = opaqueColour(*(text ?: "").trim('"').split('|').toTypedArray()) ?: return@evaluateJavascript
            if (screen == Screen.PAGE) colourEdges(colour)
        }
    }

    private fun colourEdges(colour: Int) {
        edges = colour
        root.setBackgroundColor(colour)
        val light = Color.luminance(colour) > 0.4
        WindowCompat.getInsetsController(window, root).run {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        val changed = look.diff(newConfig)
        look = Configuration(newConfig)
        if (changed and NEW_LOOK != 0) {
            val page = web
            val typed = addressField.text
            val typing = addressField.hasFocus()
            webHolder.removeAllViews()
            theme.applyStyle(R.style.Deft, true)
            inflateScreens()
            addressField.setText(typed)
            if (page != null) {
                page.settings.textZoom = textSize()
                addPage(page)
            }
            show()
            if (screen == Screen.PAGE) colourEdges(edges)
            if (typing) addressField.requestFocus()
        }
        // The page redraws itself for dark or light.
        readColours()
    }

    private fun textSize() = (resources.configuration.fontScale * 100).toInt()

    // ---- Permissions and files

    private var permissionAnswer: (() -> Unit)? = null
    private val permissionRequest = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val answer = permissionAnswer
        permissionAnswer = null
        answer?.invoke()
        askNextPermission()
    }
    private val permissionQuestions = ArrayDeque<Pair<List<String>, () -> Unit>>()

    private fun has(permission: String) = checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    /** Asks for what is missing, then goes on; what was refused shows in [has]. One question at a time. */
    private fun withPermissions(wanted: List<String>, then: () -> Unit) {
        permissionQuestions.addLast(wanted to then)
        askNextPermission()
    }

    private fun askNextPermission() {
        while (permissionAnswer == null) {
            val (wanted, then) = permissionQuestions.removeFirstOrNull() ?: return
            val missing = wanted.filterNot(::has)
            if (missing.isEmpty()) {
                then()
            } else {
                permissionAnswer = then
                permissionRequest.launch(missing.toTypedArray())
            }
        }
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
    private val fileRequest = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val data = result.data
        val several = data?.clipData
        val files = when {
            result.resultCode != RESULT_OK -> null
            several != null -> (0 until several.itemCount).mapNotNull { several.getItemAt(it).uri }
            else -> listOfNotNull(data?.data)
        }
        answerFiles(files?.filter(::isAnotherAppsFile))
    }

    private fun answerFiles(files: List<Uri>?) {
        chosenFiles?.onReceiveValue(files?.toTypedArray())
        chosenFiles = null
    }

    /** Where the camera puts its picture. Kept when the system ends the app behind the camera. */
    private var photo: File? = null
    private val photoRequest = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val made = photo?.takeIf { result.resultCode == RESULT_OK && it.length() > 0 }
        // The page that asked went with the app; the next question for a picture offers this one.
        if (made != null && chosenFiles == null) return@registerForActivityResult
        photo = null
        answerFiles(
            when {
                // Some cameras also name our own file in their answer, so what they name counts only when ours is empty.
                made != null -> listOf(shared(made))
                result.resultCode == RESULT_OK -> listOfNotNull(result.data?.data).filter(::isAnotherAppsFile)
                else -> null
            },
        )
    }

    private fun shared(file: File): Uri = FileProvider.getUriForFile(this, "$packageName.photos", file)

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
            val camera = Intent(MediaStore.ACTION_IMAGE_CAPTURE).resolveActivity(packageManager) != null
            if (!camera || !acceptsPictures(params.acceptTypes)) {
                chooseFiles(params)
                return true
            }
            val kept = photo?.takeIf { it.length() > 0 }
            val answers = listOfNotNull<Pair<Int, () -> Unit>>(
                kept?.let { R.string.use_last_photo to { photo = null; answerFiles(listOf(shared(it))) } },
                R.string.take_photo to { withPermissions(listOf(Manifest.permission.CAMERA), ::takePhoto) },
                R.string.choose_file to { chooseFiles(params) },
            )
            AlertDialog.Builder(this@MainActivity)
                .setItems(answers.map { getString(it.first) }.toTypedArray()) { _, at -> answers[at].second() }
                .setOnCancelListener { answerFiles(null) }
                .show()
            return true
        }
    }

    private fun takePhoto() {
        if (!has(Manifest.permission.CAMERA)) {
            say(R.string.camera_refused)
            return answerFiles(null)
        }
        val folder = File(cacheDir, PHOTOS).apply { mkdirs() }
        deleteOld(folder)
        val file = File(folder, "photo-${System.currentTimeMillis()}.jpg").also { photo = it }
        val uri = shared(file)
        val camera = Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, uri)
            .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        // The permission to write there follows the clip, also through a choice between camera apps.
        camera.clipData = ClipData.newRawUri("", uri)
        try {
            photoRequest.launch(camera)
        } catch (_: ActivityNotFoundException) {
            photo = null
            answerFiles(null)
        }
    }

    /** Yesterday's files were uploaded, looked at or given up long ago. */
    private fun deleteOld(folder: File) {
        folder.listFiles()?.filter { it.lastModified() < System.currentTimeMillis() - 86_400_000 }?.forEach { it.deleteRecursively() }
    }

    private fun chooseFiles(params: WebChromeClient.FileChooserParams) {
        val pick = Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
        // Only real types: a page may also give endings such as `.csv`, which Android does not understand.
        val types = params.acceptTypes.flatMap { it.split(',') }.map { it.trim() }.filter { it.contains('/') }
        if (types.isNotEmpty() && types.size == params.acceptTypes.count { it.isNotBlank() }) pick.putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
        if (params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        try {
            fileRequest.launch(Intent.createChooser(pick, null))
        } catch (_: ActivityNotFoundException) {
            answerFiles(null)
        }
    }

    // ---- What the page made: files and print

    private fun say(text: Int, vararg values: Any) = Toast.makeText(this, getString(text, *values), Toast.LENGTH_LONG).show()

    private val requests = object : PageRequests {
        private var printing: PrintJob? = null

        override fun print(closed: () -> Unit) {
            val view = web
            if (view == null || !started || printing?.info?.state == PrintJobInfo.STATE_CREATED) return closed()
            val name = cleanFileName(view.title, getString(R.string.app_name))
            printing = openPanel(closed, { say(R.string.print_failed) }) { answer ->
                getSystemService(PrintManager::class.java)?.print(name, PagePrint(view.createPrintDocumentAdapter(name), answer), null)
            }
        }

        override fun forgotten() {
            // Left from a camera that outlived the page that asked for it. The next person must not be offered it.
            photo?.delete()
            photo = null
        }

        override fun received(file: PageFile) {
            // The person chose another address meanwhile. (Without a web view there can still be an address: see `renew`.)
            if (store.origin == null) return deleteReceived(file.file)
            deft.fileWork.execute { deleteOld(File(cacheDir, FILES)) }
            if (file.show) return showElsewhere(file)
            toSave.addLast(file.file)
            askWhereToSave()
        }

        override fun refused(tooLarge: Boolean) = if (tooLarge) say(R.string.file_too_large, PageFiles.LIMIT_MB) else say(R.string.file_failed)
    }

    /** The web view's own pages for the printer, and word of when Android no longer needs them. */
    private class PagePrint(private val pages: PrintDocumentAdapter, private val closed: () -> Unit) : PrintDocumentAdapter() {
        override fun onStart() = pages.onStart()

        override fun onLayout(old: PrintAttributes?, new: PrintAttributes, cancel: CancellationSignal, answer: LayoutResultCallback, extras: Bundle?) =
            pages.onLayout(old, new, cancel, answer, extras)

        override fun onWrite(wanted: Array<out PageRange>, to: ParcelFileDescriptor, cancel: CancellationSignal, answer: WriteResultCallback) =
            pages.onWrite(wanted, to, cancel, answer)

        override fun onFinish() {
            pages.onFinish()
            closed()
        }
    }

    private fun showElsewhere(page: PageFile) {
        val look = Intent(Intent.ACTION_VIEW).setDataAndType(shared(page.file), page.type).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        try {
            startActivity(look)
        } catch (_: ActivityNotFoundException) {
            say(R.string.file_no_app)
            deleteReceived(page.file)
        }
    }

    /** Whole files that wait for a place, the first of them on the screen when [askingWhere]. */
    private val toSave = ArrayDeque<File>()
    private var askingWhere = false
    private val saveRequest = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        askingWhere = false
        val file = toSave.removeFirstOrNull()
        val place = result.data?.data?.takeIf { result.resultCode == RESULT_OK && isAnotherAppsFile(it) }
        if (file != null) if (place != null) save(file, place) else deleteReceived(file)
        askWhereToSave()
    }

    private fun askWhereToSave() {
        // Android starts nothing for an app that is not in front; then it waits until it is.
        if (askingWhere || !started) return
        val file = toSave.firstOrNull() ?: return
        // The type goes by the ending: with any other, Android would add a second ending to the name.
        val type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase()) ?: "application/octet-stream"
        val question = Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(type).putExtra(Intent.EXTRA_TITLE, file.name)
        try {
            askingWhere = true
            saveRequest.launch(question)
        } catch (_: ActivityNotFoundException) {
            askingWhere = false
            toSave.removeFirst()
            deleteReceived(file)
            say(R.string.file_failed)
        }
    }

    private fun save(file: File, place: Uri) {
        val app = deft
        app.fileWork.execute {
            val saved = try {
                val out = app.contentResolver.openOutputStream(place, "wt") ?: throw IOException("no way to write")
                out.use { to -> file.inputStream().use { it.copyTo(to) } }
                true
            } catch (error: Exception) {
                Log.w("Deft", "A file could not be saved: ${error.javaClass.simpleName}")
                // Half a file is worse than none.
                runCatching { DocumentsContract.deleteDocument(app.contentResolver, place) }
                false
            }
            file.parentFile?.deleteRecursively()
            ContextCompat.getMainExecutor(app).execute {
                Toast.makeText(app, if (saved) R.string.file_saved else R.string.file_failed, Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun deleteReceived(file: File) = deft.fileWork.execute { file.parentFile?.deleteRecursively() }

    private companion object {
        /** Everything in the page's top left corner, the uppermost first, then the page itself. In the middle a scrolled card can be. */
        const val COLOURS_AT_THE_TOP = "[...document.elementsFromPoint(1, 1), document.body, document.documentElement]" +
            ".map((element) => element ? getComputedStyle(element).backgroundColor : '').join('|')"

        const val CHANGE_ADDRESS = "ing.deft.app.CHANGE_ADDRESS"

        /** Folders in the cache; res/xml/photos.xml names them too. */
        const val PHOTOS = "photos"
        const val FILES = "files"

        const val NEW_LOOK = ActivityInfo.CONFIG_UI_MODE or ActivityInfo.CONFIG_FONT_SCALE or ActivityInfo.CONFIG_DENSITY or
            ActivityInfo.CONFIG_LOCALE or ActivityInfo.CONFIG_LAYOUT_DIRECTION
    }
}
