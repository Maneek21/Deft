import Foundation

/// A redirect is never followed: where an address leads is not decided by whoever answers there.
class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

/// The push relay of mobile/CONTRACT.md.
enum Relay {
    /// Tells the relay about this phone and gives back the endpoint for one subscription.
    static func register(_ token: String, _ applicationServerKey: String, at relay: Origin) async throws -> String {
        var request = URLRequest(url: URL(string: "\(relay)/v1/devices")!, timeoutInterval: 15)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "platform": "apns", "token": token, "sandbox": BuildSetting.sandbox, "application_server_key": applicationServerKey,
        ] as [String: Any])
        // No cookies, cache or passwords, from before or for later.
        let session = URLSession(configuration: .ephemeral, delegate: NoRedirects(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        guard let (data, response) = try? await session.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 201,
              let endpoint = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["endpoint"] as? String,
              Origin(endpoint) == relay, endpoint.hasPrefix("\(relay)/v1/push/") else { throw BridgeError.relay }
        return endpoint
    }
}
