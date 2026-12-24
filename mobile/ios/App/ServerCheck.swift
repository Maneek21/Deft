import Foundation

enum ServerAnswer: Equatable {
    case deft, other, unreachable, insecure
    case moved(Origin)
}

/// Asks an address whether a Deft server is there.
final class ServerCheck: NSObject, URLSessionTaskDelegate {
    private enum Page {
        case found(Data), elsewhere(Origin), missing
    }

    static func ask(_ origin: Origin) async -> ServerAnswer {
        let check = ServerCheck()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 10
        configuration.timeoutIntervalForResource = 20
        let session = URLSession(configuration: configuration, delegate: check, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        do {
            // `/health` answers where the web app and the API share an address; the web app's own worker file anywhere else.
            if case .found(let data) = try await check.get("\(origin)/health", from: origin, session), isHealth(data) { return .deft }
            switch try await check.get("\(origin)/deft-sw.js", from: origin, session) {
            case .found(let data): return String(decoding: data, as: UTF8.self).contains("deft-attention") ? .deft : .other
            case .elsewhere(let to): return .moved(to)
            case .missing: return .other
            }
        } catch let error as URLError where error.isInsecure {
            return .insecure
        } catch {
            return .unreachable
        }
    }

    private func get(_ address: String, from origin: Origin, _ session: URLSession) async throws -> Page {
        guard let url = URL(string: address) else { return .missing }
        let (data, response) = try await session.data(from: url)
        guard let response = response as? HTTPURLResponse else { return .missing }
        switch response.statusCode {
        case 200:
            return .found(data.prefix(64 * 1024))
        case 300...399:
            guard let to = Origin(response.value(forHTTPHeaderField: "Location")), to != origin else { return .missing }
            return .elsewhere(to)
        default:
            return .missing
        }
    }

    private static func isHealth(_ data: Data) -> Bool {
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
        return json["status"] as? String == "ok" && json["release"] != nil && json["schema_head"] != nil
    }

    /// Never followed: where an address leads is told to the person, not chosen for them.
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private extension URLError {
    var isInsecure: Bool {
        [.secureConnectionFailed, .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateNotYetValid,
         .serverCertificateHasUnknownRoot, .appTransportSecurityRequiresSecureConnection].contains(code)
    }
}
