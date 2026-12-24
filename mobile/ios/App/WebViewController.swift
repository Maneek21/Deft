import UIKit
import WebKit

/// The web app of one server, full screen, with the native offline screen over it when it cannot be reached.
final class WebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, UIGestureRecognizerDelegate {
    var onChangeAddress: (() -> Void)?
    /// Hands an address to the phone's browser, mail or phone app.
    var openURL: (URL) -> Void = { UIApplication.shared.open($0) }

    private let origin: Origin
    let web: WKWebView
    private let bar = UIView()
    private let offlineParts = UIStackView()
    private(set) lazy var offline = Make.scroll(offlineParts)
    private lazy var downloads = Downloads(on: self) { [weak self] in
        Task { _ = await self?.ask(Text.downloadFailed, field: nil, cancel: false) }
    }
    private var bottom: NSLayoutConstraint!
    private var keyboardShown = false
    private var watching: [NSKeyValueObservation] = []
    private var wanted: String
    /// The page that is on the screen, or nil before the first one.
    private var shown: String?
    private var loading = false
    /// When the page's process ended, lately.
    private var ends: [Date] = []
    private var lastTap = Date.distantPast
    private var printing = false
    private var pageColour: UIColor?
    private var looking: Task<Void, Never>?

    init(origin: Origin) {
        self.origin = origin
        wanted = "\(origin)/"
        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = [] // The other side of a call must be heard without a tap.
        let bridge = Bridge(origin: origin)
        bridge.attach(to: configuration)
        web = WKWebView(frame: .zero, configuration: configuration)
        super.init(nibName: nil, bundle: nil)
        bridge.onPrint = { [weak self] in await self?.printPage() }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("not used") }

    // ---- Layout

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Colour.surface
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = true
        // Opaque, as it is by itself: WebKit tells the colour of a page (`colourEdges`) only for an opaque web view.
        web.backgroundColor = Colour.surface
        web.scrollView.contentInsetAdjustmentBehavior = .never
        #if DEBUG
        if #available(iOS 16.4, *) { web.isInspectable = true }
        #endif
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
        tap.cancelsTouchesInView = false
        tap.delegate = self
        web.addGestureRecognizer(tap)
        makeBar()
        makeOffline()

        // The page starts under the clock and reaches the lower edge, where it keeps its own distance
        // (`env(safe-area-inset-bottom)`); with the keyboard open it ends above the keyboard.
        let stack = UIStackView(arrangedSubviews: [web, bar])
        stack.axis = .vertical
        for part in [stack, offline] {
            part.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(part)
        }
        bottom = stack.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: safe.topAnchor),
            stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            bottom,
            offline.topAnchor.constraint(equalTo: safe.topAnchor),
            offline.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
            offline.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            offline.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
        ])

        NotificationCenter.default.addObserver(self, selector: #selector(keyboardMoves), name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
        watching = [
            web.observe(\.url) { [weak self] _, _ in
                MainActor.assumeIsolated {
                    self?.showBar()
                    self?.lookAtPage()
                }
            },
            web.observe(\.underPageBackgroundColor) { [weak self] _, _ in
                MainActor.assumeIsolated {
                    self?.pageColour = nil
                    self?.colourEdges()
                    self?.lookAtPage()
                }
            },
        ]
    }

    private func makeBar() {
        let name = Make.label(origin.label, .subheadline, Colour.quiet)
        name.numberOfLines = 1
        name.lineBreakMode = .byTruncatingMiddle
        let change = Make.button(Text.changeAddress, primary: false) { [weak self] in self?.onChangeAddress?() }
        change.setContentCompressionResistancePriority(.required, for: .horizontal)
        change.setContentHuggingPriority(.required, for: .horizontal)
        let row = UIStackView(arrangedSubviews: [name, change])
        row.alignment = .center
        row.translatesAutoresizingMaskIntoConstraints = false
        bar.addSubview(row)
        bar.isHidden = true
        NSLayoutConstraint.activate([
            row.topAnchor.constraint(equalTo: bar.topAnchor),
            row.leadingAnchor.constraint(equalTo: bar.leadingAnchor, constant: 20),
            row.trailingAnchor.constraint(equalTo: bar.trailingAnchor),
            row.bottomAnchor.constraint(equalTo: bar.safeAreaLayoutGuide.bottomAnchor),
        ])
    }

    private func makeOffline() {
        let title = Make.label(Text.offlineTitle, .title2, bold: true)
        title.accessibilityTraits = .header
        let text = Make.label(Text.offlineText, .body, Colour.quiet)
        for label in [title, text] { label.textAlignment = .center }
        let parts: [UIView] = [
            Make.logo(), title, text,
            Make.button(Text.tryAgain, primary: true) { [weak self] in self?.start() },
            Make.button(Text.changeAddress, primary: false) { [weak self] in self?.onChangeAddress?() },
        ]
        parts.forEach(offlineParts.addArrangedSubview)
        offlineParts.axis = .vertical
        offlineParts.alignment = .center
        offlineParts.spacing = 8
        offlineParts.setCustomSpacing(24, after: parts[0])
        offlineParts.setCustomSpacing(24, after: text)
        offline.isHidden = true
    }

    @objc private func keyboardMoves(_ note: Notification) {
        guard let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect, view.window != nil else { return }
        let covered = max(0, view.bounds.maxY - view.convert(frame, from: nil).minY)
        bottom.constant = -covered
        keyboardShown = covered > 0
        showBar()
        view.layoutIfNeeded()
    }

    private func showBar() {
        bar.isHidden = web.url?.path != "/login" || keyboardShown || !offline.isHidden
    }

    /// The strip behind the clock takes the page's own colour, light or dark, and what stands on it follows.
    private func colourEdges() {
        view.backgroundColor = offline.isHidden && shown != nil ? pageColour ?? web.underPageBackgroundColor : Colour.surface
        bar.overrideUserInterfaceStyle = preferredStatusBarStyle == .lightContent ? .dark : .light
        setNeedsStatusBarAppearanceUpdate()
    }

    /// Some pages, sign-in for one, lay a colour of their own over the page's background: the edges take what is at the
    /// top. A page inside the web app is drawn some time after its address changed, so it is looked at a few times.
    private func lookAtPage() {
        looking?.cancel()
        looking = Task { [weak self] in
            for wait in [0, 300, 700, 2000] {
                try? await Task.sleep(nanoseconds: UInt64(wait) * 1_000_000)
                guard let self, !Task.isCancelled else { return }
                let found = try? await self.web.callAsyncJavaScript(WebViewController.colourAtTheTop, contentWorld: .defaultClient) as? [Double]
                guard !Task.isCancelled else { return }
                self.pageColour = found.flatMap { $0.count == 3 ? UIColor(red: $0[0] / 255, green: $0[1] / 255, blue: $0[2] / 255, alpha: 1) : nil }
                self.colourEdges()
            }
        }
    }

    /// Red, green and blue of the first thing under the top edge that is not see-through, or null.
    private static let colourAtTheTop = """
        for (const element of document.elementsFromPoint(innerWidth / 2, 1)) {
          const parts = getComputedStyle(element).backgroundColor.match(/^rgb\\((\\d+), (\\d+), (\\d+)\\)$/);
          if (parts) return parts.slice(1).map(Number);
        }
        return null;
        """

    override func traitCollectionDidChange(_ previous: UITraitCollection?) {
        super.traitCollectionDidChange(previous)
        colourEdges()
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        var white: CGFloat = 1
        (view.backgroundColor ?? Colour.surface).resolvedColor(with: traitCollection).getWhite(&white, alpha: nil)
        return white > 0.5 ? .darkContent : .lightContent
    }

    // ---- Pages

    /// Loads the page that is wanted: the start page, or the one that failed.
    func start() {
        guard let url = URL(string: wanted) else { return }
        loading = true
        web.load(URLRequest(url: url))
    }

    func open(_ page: String) {
        wanted = page
        start()
    }

    /// Ends the page, so nothing of it runs on while its data is removed.
    func close() {
        Push.shared.onChanged = nil
        watching = []
        looking?.cancel()
        web.stopLoading()
        web.navigationDelegate = nil
        web.configuration.userContentController.removeAllScriptMessageHandlers()
        web.configuration.userContentController.removeAllUserScripts()
        web.loadHTMLString("", baseURL: nil)
        downloads.end()
    }

    private func showOffline(_ now: Bool) {
        offline.isHidden = !now
        web.isHidden = now
        showBar()
        colourEdges()
    }

    @objc private func tapped() { lastTap = Date() }

    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

    /// Whether a person tapped a link just now. A script can click a link too, but it cannot touch the screen.
    private func takeTap(_ action: WKNavigationAction) -> Bool {
        guard action.navigationType == .linkActivated, Date().timeIntervalSince(lastTap) < 2 else { return false }
        lastTap = .distantPast
        return true
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        // Read this way because there is none when the app itself loads a page, although Swift is told there always is.
        let source = action.value(forKey: "sourceFrame") as? WKFrameInfo
        let target = action.targetFrame.map { $0.isMainFrame ? Target.page : .frame } ?? .newWindow
        let fromFrame = source?.isMainFrame == false
        NSLog("STEP %@ %@ fromFrame %d download %d", url.scheme ?? "", "\(target)", fromFrame ? 1 : 0, action.shouldPerformDownload ? 1 : 0)
        switch step(to: url.absoluteString, saved: origin, target: target, fromFrame: fromFrame,
                    tappedLink: fromFrame && takeTap(action), download: action.shouldPerformDownload) {
        case .allow:
            if target == .page { wanted = url.absoluteString }
            return .allow
        case .here: // A link that asks for a new window: there is only this one.
            webView.load(action.request)
            return .cancel
        case .browser:
            openURL(url)
            return .cancel
        case .download:
            return .download
        case .cancel:
            return .cancel
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        guard response.isForMainFrame else { return .allow }
        let http = response.response as? HTTPURLResponse
        if let status = http?.statusCode, (502...504).contains(status) {
            showOffline(true) // The proxy in front of Deft answers, Deft does not.
            return .cancel
        }
        let asksToSave = http?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased().hasPrefix("attachment") == true
        if asksToSave || !response.canShowMIMEType {
            // The page stays, so "Try again" and a reload are for the page and not for the file.
            loading = false
            wanted = shown ?? "\(origin)/"
            return .download
        }
        return .allow
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { downloads.start(download) }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { downloads.start(download) }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let error = error as NSError
        // Stopped by the app itself, or by the next page: nothing is wrong.
        if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled { return }
        if error.domain == "WebKitErrorDomain" && error.code == 102 { return }
        showOffline(true)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        loading = false
        shown = webView.url?.absoluteString
        showOffline(false)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        lookAtPage()
        Push.shared.onChanged = { [weak self] in self?.tellPageAboutToken() }
        if Push.shared.changed { tellPageAboutToken() }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        let now = Date()
        ends = ends.filter { now.timeIntervalSince($0) < 10 } + [now]
        // The page it was on, or the one that was on its way: then there is nothing yet to load again.
        if !loading, let page = webView.url?.absoluteString, Origin(page) == origin { wanted = page }
        if ends.count > 2 {
            ends = []
            showOffline(true)
        } else {
            start()
        }
    }

    private func tellPageAboutToken() {
        web.evaluateJavaScript(Bridge.changedEvent(for: origin))
    }

    // ---- What a page may ask for

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        nil // decidePolicyFor has already opened it where it belongs.
    }

    func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor source: WKSecurityOrigin, initiatedBy frame: WKFrameInfo,
                 type: WKMediaCaptureType) async -> WKPermissionDecision {
        // Granted to the page; iOS still asks the person for the camera and the microphone.
        mayUseBridge(saved: origin, source: source.address, isMainFrame: frame.isMainFrame) ? .grant : .deny
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        _ = await ask(message, field: nil, cancel: false)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await ask(message, field: nil, cancel: true) != nil
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo) async -> String? {
        await ask(prompt, field: defaultText ?? "", cancel: true)
    }

    /// The iPhone's print panel for the page. Returns when it is closed.
    private func printPage() async {
        guard !printing, view.window != nil else { return }
        printing = true
        defer { printing = false }
        let panel = UIPrintInteractionController.shared
        let info = UIPrintInfo.printInfo()
        info.jobName = web.title.flatMap { $0.isEmpty ? nil : $0 } ?? "Deft"
        panel.printInfo = info
        panel.printFormatter = web.viewPrintFormatter()
        await withCheckedContinuation { (closed: CheckedContinuation<Void, Never>) in
            var waiting: CheckedContinuation<Void, Never>? = closed
            let end = {
                waiting?.resume()
                waiting = nil
            }
            if !panel.present(animated: true, completionHandler: { _, _, _ in end() }) { end() }
        }
    }

    /// The page's own alert, question or text question. Nil when it was cancelled.
    private func ask(_ message: String, field: String?, cancel: Bool) async -> String? {
        guard presentedViewController == nil, view.window != nil else { return nil }
        return await withCheckedContinuation { continuation in
            let panel = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            if let field { panel.addTextField { $0.text = field } }
            if cancel { panel.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in continuation.resume(returning: nil) }) }
            panel.addAction(UIAlertAction(title: "OK", style: .default) { [unowned panel] _ in
                continuation.resume(returning: panel.textFields?.first?.text ?? "")
            })
            present(panel, animated: true)
        }
    }
}
