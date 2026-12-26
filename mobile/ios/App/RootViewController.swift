import UIKit
import WebKit

/// Shows the address screen, or the web app of the saved server.
final class RootViewController: UIViewController {
    private var current: UIViewController?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Colour.surface
        if Server.clearing {
            Task { await clearLastServer("") }
        } else if let origin = Server.saved {
            openServer(origin)
        } else {
            showAddressScreen("")
        }
    }

    override var childForStatusBarStyle: UIViewController? { current }

    private func show(_ next: UIViewController) {
        current?.willMove(toParent: nil)
        current?.view.removeFromSuperview()
        current?.removeFromParent()
        current = next
        addChild(next)
        next.view.frame = view.bounds
        next.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(next.view)
        next.didMove(toParent: self)
        setNeedsStatusBarAppearanceUpdate()
    }

    private func showAddressScreen(_ typed: String) {
        PendingPage.shared.onOpen = nil
        _ = PendingPage.shared.take()
        let screen = AddressViewController(typed: typed)
        screen.onConnected = { [weak self] origin in
            Server.saved = origin
            self?.openServer(origin)
        }
        show(screen)
    }

    private func openServer(_ origin: Origin) {
        let web = WebViewController(origin: origin)
        web.onChangeAddress = { [weak self] in self?.askToChangeAddress() }
        show(web)
        web.open(PendingPage.shared.take() ?? "\(origin)/")
        PendingPage.shared.onOpen = { [weak web] page in web?.open(page) }
    }

    func askToChangeAddress() {
        guard let origin = Server.saved, presentedViewController == nil else { return }
        let question = UIAlertController(
            title: "Change workspace address?",
            message: "You will be signed out of \(origin.label) on this phone, and its notifications stop here.",
            preferredStyle: .alert
        )
        question.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        question.addAction(UIAlertAction(title: "Change", style: .destructive) { [weak self] _ in
            Server.clearing = true
            Task { await self?.clearLastServer(origin.label) }
        })
        present(question, animated: true)
    }

    /// The server's session, stored data, notifications and keys all go before another can be chosen.
    private func clearLastServer(_ typed: String) async {
        Server.saved = nil
        Push.shared.disable()
        // First the page: while it runs it could write its session back.
        (current as? WebViewController)?.close()
        show(UIViewController())
        await WKWebsiteDataStore.default().removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
        Server.clearing = false
        showAddressScreen(typed)
    }
}
