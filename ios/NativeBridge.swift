import WebKit

/// Only the local top-level page can request these fixed operations. No file paths,
/// URLs to open, selectors or arbitrary device commands cross this boundary.
@MainActor
final class NativeBridge: NSObject, WKScriptMessageHandlerWithReply {
    private weak var host: UIViewController?
    private var lastFeedback = -Double.infinity
    private var pending: Task<Void, Never>?
    private var scanner: InstanceScanner?

    init(host: UIViewController) {
        self.host = host
    }

    func install(in content: WKUserContentController) {
        content.addScriptMessageHandler(self, contentWorld: .page, name: "dshNative")
        // Page scripts can post messages directly. Require a real click on the
        // scan button, recorded in a world they cannot write to.
        let script = """
            document.addEventListener('click', event => {
                if (event.isTrusted && event.target.closest?.('button#dsh-scan-instance:enabled'))
                    window.dshScanTap = performance.now()
            }, true)
            """
        content.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart,
                                           forMainFrameOnly: true, in: .defaultClient))
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler reply: @escaping @MainActor (Any?, String?) -> Void) {
        let origin = message.frameInfo.securityOrigin
        guard let web = message.webView, let host, host.viewIfLoaded === web,
              let home = DSHApp.home, message.frameInfo.isMainFrame,
              origin.protocol == home.scheme, origin.host == home.host, origin.port == home.port,
              web.window?.windowScene?.activationState == .foregroundActive,
              let action = message.body as? String else {
            reply(nil, "Unavailable")
            return
        }
        if action == "scanInstance" {
            guard pending == nil, scanner == nil, host.presentedViewController == nil else {
                reply(nil, "Busy")
                return
            }
            pending = Task { [self, web] in
                defer { pending = nil }
                let tap = try? await web.callAsyncJavaScript("""
                    const time = window.dshScanTap
                    delete window.dshScanTap
                    return performance.now() - time < 1500
                    """, arguments: [:], in: nil, contentWorld: .defaultClient)
                guard !Task.isCancelled, tap as? Bool == true, host.presentedViewController == nil,
                      web.window?.windowScene?.activationState == .foregroundActive else {
                    reply(nil, nil)
                    return
                }
                let sheet = InstanceScanner { [weak self, weak web] value, error in
                    self?.scanner = nil
                    guard web?.window?.windowScene?.activationState == .foregroundActive else {
                        reply(nil, nil)
                        return
                    }
                    reply(value, error)
                }
                scanner = sheet
                host.present(sheet, animated: true)
            }
            return
        }

        guard let feedback = Feedback(rawValue: action) else {
            reply(nil, "Unknown action")
            return
        }
        let now = ProcessInfo.processInfo.systemUptime
        if pending == nil, scanner == nil, now - lastFeedback >= 0.35 {
            lastFeedback = now
            feedback.play(in: web)
        }
        reply(nil, nil)
    }

    func cancelScan() {
        pending?.cancel()
        scanner?.finish()
    }
}

private enum Feedback: String {
    case selection, approval, success, error

    @MainActor func play(in view: UIView) {
        switch self {
        case .selection: UISelectionFeedbackGenerator(view: view).selectionChanged()
        case .approval: UIImpactFeedbackGenerator(style: .medium, view: view).impactOccurred()
        case .success: UINotificationFeedbackGenerator(view: view).notificationOccurred(.success)
        case .error: UINotificationFeedbackGenerator(view: view).notificationOccurred(.error)
        }
    }
}
