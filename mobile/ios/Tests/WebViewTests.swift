import QuickLook
import WebKit
import XCTest
@testable import Deft

/// The app's own web view with a server on this machine.
@MainActor
final class WebViewTests: XCTestCase {
    private var before: Origin?
    private var window: UIWindow?
    private var server: TinyServer? // It answers for as long as somebody holds it.

    override func setUp() async throws { before = Server.saved }

    override func tearDown() async throws {
        window?.isHidden = true
        window = nil
        server = nil
        Server.saved = before
        Server.clearing = false
        _ = PendingPage.shared.take()
        Downloads.clearLeftovers()
    }

    private func show(_ controller: UIViewController, _ size: CGSize? = nil) {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        let window = UIWindow(windowScene: scene)
        if let size { window.frame = CGRect(origin: .zero, size: size) }
        window.rootViewController = controller
        window.isHidden = false
        window.layoutIfNeeded()
        self.window = window
    }

    /// Long, because a fresh simulator has needed 43 seconds to start WebKit's first page process.
    @discardableResult
    private func wait<T>(_ what: @autoclosure () -> String, _ seconds: TimeInterval = 120, line: UInt = #line, _ look: () async throws -> T?) async throws -> T {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            if let found = try await look() { return found }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        XCTFail("waited \(Int(seconds)) s for \(what())", line: line)
        throw CancellationError()
    }

    private func open(_ html: String = TinyServer.Answer().body, _ more: [String: TinyServer.Answer] = [:]) async throws -> (WebViewController, TinyServer) {
        let server = try await TinyServer(more.merging(["/": .init(body: html)]) { $1 })
        self.server = server
        let controller = WebViewController(origin: Origin(server.address)!)
        show(controller)
        controller.start()
        try await wait("the page") { try await self.run(controller, "return location.origin + document.readyState") == server.address + "complete" ? true : nil }
        return (controller, server)
    }

    private func run(_ controller: WebViewController, _ script: String) async throws -> String? {
        try await controller.web.callAsyncJavaScript(script, contentWorld: .page) as? String
    }

    // ---- Downloads

    private func preview(_ controller: WebViewController, line: UInt = #line) async throws -> (QLPreviewController, URL) {
        let preview = try await wait("the preview, not \(String(describing: controller.presentedViewController))", line: line) { controller.presentedViewController as? QLPreviewController }
        let item = try XCTUnwrap(preview.dataSource?.previewController(preview, previewItemAt: 0).previewItemURL)
        return (preview, item)
    }

    private func close(_ preview: QLPreviewController) {
        let delegate = preview.delegate
        preview.delegate = nil // So that it is told once, whether or not UIKit tells it for this kind of closing.
        preview.dismiss(animated: false) { delegate?.previewControllerDidDismiss?(preview) }
    }

    func testAFileThePageMadeIsShownAndThenDeleted() async throws {
        let (controller, _) = try await open()
        let made = """
            const url = URL.createObjectURL(new Blob(['two loaves'], { type: 'text/plain' }));
            const link = Object.assign(document.createElement('a'), { href: url });
            """
        // Both ways Deft does it: a download whose address is gone right after the click, and a new window.
        for (how, name) in [("link.download = '../Order: 7.txt'; link.click(); URL.revokeObjectURL(url);", nil as String?),
                            ("link.download = 'Order.txt'; document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 0);", "Order.txt"),
                            ("link.target = '_blank'; link.rel = 'noopener'; link.click();", nil)] {
            _ = try await run(controller, made + how + " return ''")
            let (preview, file) = try await preview(controller)
            XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "two loaves", how)
            XCTAssertEqual(file.pathExtension, "txt", how)
            XCTAssertEqual(file.deletingLastPathComponent().deletingLastPathComponent().lastPathComponent, "downloads", how)
            if let name { XCTAssertEqual(file.lastPathComponent, name) }
            close(preview)
            try await wait("no file") { FileManager.default.fileExists(atPath: file.path) ? nil : true }
            try await wait("the page again") { controller.presentedViewController == nil ? true : nil }
        }
        let title = try await run(controller, "return document.title")
        XCTAssertEqual(title, "Page", "the page stayed")
    }

    func testManyFilesWithAnAddressThatIsGoneAtOnce() async throws {
        let (controller, _) = try await open("<title>Page</title><iframe srcdoc='<a href=#>frame</a>'></iframe>")
        for number in 1...12 {
            // With the page busy or not, and with the frame in it in use or not.
            _ = try await run(controller, """
                if (\(number) % 2) { const frame = document.querySelector('iframe').contentWindow; frame.focus(); frame.document.querySelector('a').focus(); }
                const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob(['\(number)'])), download: '\(number).txt' });
                document.body.append(link); link.click(); link.remove();
                setTimeout(() => { URL.revokeObjectURL(link.href); if (\(number) % 3 === 0) for (const end = Date.now() + 300; Date.now() < end;); }, 0);
                return ''
                """)
            let (preview, file) = try await preview(controller)
            XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "\(number)")
            close(preview)
            try await wait("the page again") { controller.presentedViewController == nil ? true : nil }
        }
    }

    func testAFileOfTheServerIsShownAndThePageStays() async throws {
        let (controller, _) = try await open("<title>List</title><a id=a href=/export>1</a><a id=b href=/note>2</a>", [
            "/export": .init(headers: ["Content-Type": "application/octet-stream"], body: "bytes"),
            "/note": .init(headers: ["Content-Type": "text/plain", "Content-Disposition": "attachment; filename=\"Note.txt\""], body: "a note"),
        ])
        for (id, body) in [("a", "bytes"), ("b", "a note")] {
            _ = try await run(controller, "document.getElementById('\(id)').click(); return ''")
            let (preview, file) = try await preview(controller)
            XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), body)
            close(preview)
            try await wait("the page again") { controller.presentedViewController == nil ? true : nil }
        }
        let title = try await run(controller, "return document.title")
        XCTAssertEqual(title, "List")
        XCTAssertTrue(controller.offline.isHidden)
    }

    func testAFailedDownloadIsSaid() async throws {
        let (controller, server) = try await open("<a id=a href=/gone download>file</a>", ["/gone": .init(status: "404 Not Found", body: "no")])
        _ = try await run(controller, "document.getElementById('a').click(); return ''")
        let alert = try await wait("a message") { controller.presentedViewController as? UIAlertController }
        XCTAssertEqual(alert.message, Text.downloadFailed)
        XCTAssertEqual(server.paths, ["/", "/gone"])
    }

    func testFileNames() {
        for (name, type, clean) in [
            ("Order.pdf", "application/pdf", "Order.pdf"), ("../../etc/hosts", "text/plain", "-..-etc-hosts.txt"), ("a/b\\c:d.txt", "text/plain", "a-b-c-d.txt"),
            ("..", nil, "File"), ("", "image/png", "File.png"), (".hidden", nil, "hidden"), ("bill\u{202E}fdp.exe\n", nil, "billfdp.exe"),
            ("Unknown", "application/octet-stream", "Unknown"), ("Notiz März 🥖.md", nil, "Notiz März 🥖.md"),
        ] as [(String, String?, String)] {
            XCTAssertEqual(Downloads.cleanName(name, type: type), clean, name)
        }
        let long = Downloads.cleanName(String(repeating: "ü", count: 400) + ".docx", type: nil)
        XCTAssertLessThan(long.utf8.count, 200)
        XCTAssertTrue(long.hasSuffix("ü.docx"))
    }

    // ---- Frames

    func testAFrameWithoutATapOpensNothing() async throws {
        let (controller, server) = try await open("<title>Page</title><iframe srcdoc='<p>frame</p>'></iframe>")
        var opened: [URL] = []
        controller.openURL = { opened.append($0) }
        for (href, more) in [("https://example.org/", "target = '_blank'"), ("https://example.org/", "target = '_top'"), ("tel:+15550100", "target = '_top'"),
                             ("tel:+15550100", "target = '_self'"), ("mailto:robin@example.org", "target = '_blank'"), ("/other", "target = '_top'"),
                             ("/file", "download = 'x.txt'"), ("https://example.org/x", "download = 'x.txt'")] {
            _ = try await run(controller, """
                const inside = document.querySelector('iframe').contentDocument;
                const link = inside.createElement('a');
                link.href = '\(href)'; link.\(more); inside.body.append(link); link.click(); return ''
                """)
        }
        _ = try await run(controller, "document.querySelector('iframe').contentWindow.eval(\"top.location.href = '/other'\"); return ''")
        try await Task.sleep(nanoseconds: 1_500_000_000)
        XCTAssertEqual(opened, [])
        XCTAssertNil(controller.presentedViewController)
        XCTAssertEqual(server.paths, ["/"])
        // The page itself still can.
        _ = try await run(controller, "location.href = 'https://example.org/'; return ''")
        try await wait("the browser") { opened.isEmpty ? nil : true }
        XCTAssertEqual(opened.map(\.absoluteString), ["https://example.org/"])
    }

    func testWhereAStepLeads() {
        let saved = Origin("https://acme.deft.ing")!
        func from(frame: Bool, _ url: String, _ target: Target, tapped: Bool = false, download: Bool = false) -> Step {
            step(to: url, saved: saved, target: target, fromFrame: frame, tappedLink: tapped, download: download)
        }
        let page = "https://acme.deft.ing/chat", other = "https://example.org/", blob = "blob:https://acme.deft.ing/1"
        XCTAssertEqual(from(frame: false, page, .page), .allow)
        XCTAssertEqual(from(frame: false, page, .newWindow), .here)
        XCTAssertEqual(from(frame: false, page, .page, download: true), .download)
        XCTAssertEqual(from(frame: false, blob, .page, download: true), .download)
        XCTAssertEqual(from(frame: false, blob, .newWindow), .download)
        XCTAssertEqual(from(frame: false, "blob:https://example.org/1", .newWindow), .cancel)
        XCTAssertEqual(from(frame: false, "blob:https://acme.deft.ing.example.org/1", .page, download: true), .cancel)
        XCTAssertEqual(from(frame: false, other, .page, download: true), .browser)
        XCTAssertEqual(from(frame: false, "tel:+15550100", .page), .browser)
        XCTAssertEqual(from(frame: false, "javascript:alert(1)", .newWindow), .cancel)
        // A frame may show pages in itself; outside itself, only a tapped link to a web page.
        XCTAssertEqual(from(frame: true, other, .frame), .allow)
        XCTAssertEqual(from(frame: true, "tel:+15550100", .frame, tapped: true), .cancel)
        for target in [Target.page, .newWindow] {
            XCTAssertEqual(from(frame: true, other, target), .cancel)
            XCTAssertEqual(from(frame: true, other, target, tapped: true), .browser)
            XCTAssertEqual(from(frame: true, page, target), .cancel)
            for tapped in [true, false] {
                for url in ["tel:+15550100", "mailto:robin@example.org", "http://example.org/", blob] {
                    XCTAssertEqual(from(frame: true, url, target, tapped: tapped), .cancel, url)
                }
                XCTAssertEqual(from(frame: true, page, target, tapped: tapped, download: true), .cancel)
            }
        }
        XCTAssertEqual(from(frame: true, page, .frame, tapped: true, download: true), .cancel)
    }

    // ---- Pages

    func testAProcessThatEndsBeforeTheFirstPageStartsAgain() async throws {
        let server = try await TinyServer()
        self.server = server
        let controller = WebViewController(origin: Origin(server.address)!)
        show(controller)
        controller.webViewWebContentProcessDidTerminate(controller.web)
        try await wait("the page") { controller.web.title == "Page" ? true : nil }
        XCTAssertTrue(controller.offline.isHidden)
        controller.webViewWebContentProcessDidTerminate(controller.web)
        XCTAssertTrue(controller.offline.isHidden)
        controller.webViewWebContentProcessDidTerminate(controller.web)
        XCTAssertFalse(controller.offline.isHidden, "three times in a few seconds")
        XCTAssertTrue(controller.web.isHidden)
        controller.start()
        try await wait("the page again") { controller.offline.isHidden ? true : nil }
    }

    func testATappedPageIsTheFirstOneLoaded() async throws {
        let server = try await TinyServer()
        Server.saved = Origin(server.address)
        PendingPage.shared.open("\(server.address)/chat/1")
        show(RootViewController())
        try await wait("a page") { server.paths.isEmpty ? nil : true }
        try await Task.sleep(nanoseconds: 1_000_000_000)
        XCTAssertEqual(server.paths, ["/chat/1"])
    }

    func testAStartFinishesRemovingTheLastServersData() async throws {
        let cookies = WKWebsiteDataStore.default().httpCookieStore
        await cookies.setCookie(try XCTUnwrap(HTTPCookie(properties: [.domain: "deft.example.org", .path: "/", .name: "left", .value: "over", .expires: Date().addingTimeInterval(3600)])))
        let kept = await cookies.allCookies()
        XCTAssertTrue(kept.contains { $0.name == "left" })
        // Closed in the middle, also right at its beginning.
        Server.clearing = true
        Server.saved = Origin("https://deft.example.org")
        let root = RootViewController()
        show(root)
        XCTAssertFalse(root.children.contains { $0 is AddressViewController }, "nothing can be entered yet")
        try await wait("the address screen") { root.children.contains { $0 is AddressViewController } ? true : nil }
        let left = await cookies.allCookies()
        XCTAssertFalse(left.contains { $0.name == "left" })
        XCTAssertFalse(Server.clearing)
        XCTAssertNil(Server.saved)
    }

    func testTheEdgesHaveThePagesColour() async throws {
        let (controller, _) = try await open("<style>body { background: rgb(15, 14, 13) } .light body { background: rgb(251, 250, 247) }</style><p>page</p>")
        func brightness() -> CGFloat {
            var white: CGFloat = -1
            controller.view.backgroundColor?.resolvedColor(with: controller.traitCollection).getWhite(&white, alpha: nil)
            return white
        }
        for _ in 1...2 {
            try await wait("a dark edge, not \(brightness())") { brightness() < 0.1 ? true : nil }
            XCTAssertEqual(controller.preferredStatusBarStyle, .lightContent)
            _ = try await run(controller, "document.documentElement.className = 'light'; return ''")
            try await wait("a light edge, not \(brightness())") { brightness() > 0.9 ? true : nil }
            XCTAssertEqual(controller.preferredStatusBarStyle, .darkContent)
            _ = try await run(controller, "document.documentElement.className = ''; return ''")
        }
    }

    func testTheEdgesHaveTheColourAtTheTopOfThePage() async throws {
        let (controller, _) = try await open("<style>body { margin: 0; background: rgb(250, 250, 250) }</style><div style='height: 100vh; background: rgb(200, 100, 0)'><p style='margin: 0 40px; height: 50px; background: rgb(255, 255, 255)'>page</p></div>")
        let brown = UIColor(red: 200 / 255, green: 100 / 255, blue: 0, alpha: 1)
        try await wait("the colour, not \(String(describing: controller.view.backgroundColor))") { controller.view.backgroundColor == brown ? true : nil }
        // The page inside changes, without a new document.
        _ = try await run(controller, "history.pushState(null, '', '/inside'); setTimeout(() => document.querySelector('div').remove(), 200); return ''")
        try await wait("the page's own colour") { controller.view.backgroundColor == brown ? nil : true }
    }

    // ---- Small screens and large text

    func testTheNativeScreensScrollWhenThereIsNoRoom() async throws {
        let offline = WebViewController(origin: Origin("http://localhost:9")!)
        for (name, screen) in [("address", AddressViewController(typed: "")), ("offline", offline)] {
            for (size, text) in [(CGSize(width: 667, height: 375), UIContentSizeCategory.extraLarge), (CGSize(width: 375, height: 667), .accessibilityExtraExtraExtraLarge),
                                 (CGSize(width: 667, height: 375), .accessibilityExtraExtraExtraLarge)] {
                let parent = UIViewController()
                parent.addChild(screen)
                parent.setOverrideTraitCollection(UITraitCollection(preferredContentSizeCategory: text), forChild: screen)
                parent.view.addSubview(screen.view)
                screen.view.frame = CGRect(origin: .zero, size: size)
                screen.didMove(toParent: parent)
                show(parent, size)
                offline.offline.isHidden = false
                screen.view.setNeedsLayout()
                screen.view.layoutIfNeeded()
                let scroll = try XCTUnwrap(screen.view.subviews.compactMap { $0 as? UIScrollView }.first)
                let content = try XCTUnwrap(scroll.subviews.first { $0 is UIStackView })
                XCTAssertGreaterThanOrEqual(content.frame.minY, 24, "\(name) \(size) \(text.rawValue)")
                XCTAssertLessThanOrEqual(content.frame.maxY, scroll.contentSize.height - 23, "\(name) \(size) \(text.rawValue)")
                XCTAssertLessThanOrEqual(content.frame.maxX, scroll.bounds.width, "\(name) \(size) \(text.rawValue)")
                if text != .extraLarge { XCTAssertGreaterThan(scroll.contentSize.height, scroll.bounds.height, "\(name) \(size): it scrolls") }
                screen.willMove(toParent: nil)
                screen.view.removeFromSuperview()
                screen.removeFromParent()
            }
        }
    }
}
