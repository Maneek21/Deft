import QuickLook
import UniformTypeIdentifiers
import WebKit

/// The files a page gives the person: each is saved in a temporary folder of its own, shown with Quick Look, which can
/// share and save it, and then deleted.
@MainActor
final class Downloads: NSObject, WKDownloadDelegate, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
    nonisolated static let folder = FileManager.default.temporaryDirectory.appendingPathComponent("downloads", isDirectory: true)

    /// What a run that ended early left behind.
    nonisolated static func clearLeftovers() {
        try? FileManager.default.removeItem(at: folder)
    }

    private weak var screen: UIViewController?
    private let onFailure: () -> Void
    private var running: [ObjectIdentifier: (download: WKDownload, file: URL?)] = [:]
    private var ready: [URL] = []
    /// The file that Quick Look has. It may ask for it again while it closes.
    private var showing: URL?

    init(on screen: UIViewController, onFailure: @escaping () -> Void) {
        self.screen = screen
        self.onFailure = onFailure
    }

    func start(_ download: WKDownload) {
        running[ObjectIdentifier(download)] = (download, nil)
        download.delegate = self
    }

    /// Another server is chosen: nothing of this one stays.
    func end() {
        let all = running.values
        running = [:]
        ready = []
        all.forEach { $0.download.cancel { _ in } }
        Downloads.clearLeftovers()
    }

    // ---- Saving

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let own = Downloads.folder.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 200
        guard running[ObjectIdentifier(download)] != nil, (200...299).contains(status), // An error page is not the file.
              (try? FileManager.default.createDirectory(at: own, withIntermediateDirectories: true)) != nil else {
            failed(download)
            return nil // Ends the download.
        }
        let file = own.appendingPathComponent(Downloads.cleanName(suggestedFilename, type: response.mimeType), isDirectory: false)
        running[ObjectIdentifier(download)]?.file = file
        return file
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = running.removeValue(forKey: ObjectIdentifier(download))?.file else { return }
        ready.append(file)
        showNext()
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        NSLog("A download failed: %@ %ld", (error as NSError).domain, (error as NSError).code)
        failed(download)
    }

    /// Says it once, however many ways WebKit reports it.
    private func failed(_ download: WKDownload) {
        guard let one = running.removeValue(forKey: ObjectIdentifier(download)) else { return }
        if let file = one.file { delete(file) }
        onFailure()
    }

    private func delete(_ file: URL) {
        try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }

    /// The name a page or server gave, as a plain file name: no folders, nothing hidden or invisible, not too long.
    nonisolated static func cleanName(_ name: String, type: String?) -> String {
        var text = ""
        for scalar in name.unicodeScalars where !CharacterSet.controlCharacters.contains(scalar) && !CharacterSet.newlines.contains(scalar) {
            text.unicodeScalars.append("/\\:".unicodeScalars.contains(scalar) ? "-" : scalar)
        }
        text = text.trimmingCharacters(in: CharacterSet.whitespaces.union(CharacterSet(charactersIn: ".")))
        var ending = (text as NSString).pathExtension
        var base = (text as NSString).deletingPathExtension
        if ending.isEmpty || ending.utf8.count > 16 || !ending.unicodeScalars.allSatisfy(CharacterSet.alphanumerics.contains) {
            base = text
            ending = type.flatMap { UTType(mimeType: $0)?.preferredFilenameExtension } ?? ""
        }
        while base.utf8.count > 180 { base.removeLast() }
        if base.isEmpty { base = "File" }
        return ending.isEmpty ? base : "\(base).\(ending)"
    }

    // ---- Showing

    private func showNext() {
        guard showing == nil, let screen, !ready.isEmpty else { return }
        guard screen.presentedViewController == nil, screen.view.window != nil else {
            // Something else is over the page: after it.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in self?.showNext() }
            return
        }
        showing = ready.removeFirst()
        let preview = QLPreviewController()
        preview.dataSource = self
        preview.delegate = self
        screen.present(preview, animated: true)
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { showing == nil ? 0 : 1 }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { (showing ?? Downloads.folder) as NSURL }

    func previewControllerDidDismiss(_ controller: QLPreviewController) {
        if let showing { delete(showing) }
        showing = nil
        showNext()
    }
}
