import Foundation
import Network

/// Answers a web view or a session on this machine, and remembers what was asked for.
final class TinyServer {
    struct Answer {
        var status = "200 OK"
        var headers = ["Content-Type": "text/html"]
        var body = "<!doctype html><title>Page</title><p>page</p>"
    }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "tiny-server")
    private let answers: [String: Answer]
    private var asked: [String] = []

    var paths: [String] { queue.sync { asked } }
    var address: String { "http://localhost:\(listener.port!.rawValue)" }

    /// Any address that is not in `answers` gets a plain page.
    init(_ answers: [String: Answer] = [:]) async throws {
        self.answers = answers
        listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { [weak self] connection in self?.take(connection) }
        await withCheckedContinuation { (ready: CheckedContinuation<Void, Never>) in
            listener.stateUpdateHandler = { [listener] state in
                guard case .ready = state else { return }
                listener.stateUpdateHandler = nil
                ready.resume()
            }
            listener.start(queue: queue)
        }
    }

    deinit { listener.cancel() }

    private func take(_ connection: NWConnection) {
        connection.start(queue: queue)
        read(connection, Data())
    }

    private func read(_ connection: NWConnection, _ before: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, ended, error in
            let all = before + (data ?? Data())
            guard let self, error == nil, all.range(of: Data("\r\n\r\n".utf8)) != nil else {
                if ended || error != nil || self == nil { connection.cancel() } else { self?.read(connection, all) }
                return
            }
            let path = String(decoding: all, as: UTF8.self).split(separator: " ").dropFirst().first.map(String.init) ?? ""
            // The web view asks for an icon by itself.
            if !path.contains("icon") { asked.append(path) }
            let answer = answers[path] ?? Answer()
            var head = "HTTP/1.1 \(answer.status)\r\nContent-Length: \(answer.body.utf8.count)\r\nConnection: close\r\n"
            for (name, value) in answer.headers { head += "\(name): \(value)\r\n" }
            connection.send(content: Data((head + "\r\n" + answer.body).utf8), completion: .contentProcessed { _ in connection.cancel() })
        }
    }
}
