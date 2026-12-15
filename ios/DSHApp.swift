import SwiftUI
import WebKit

@main
struct DSHApp: App {
    static let launchSecret = UUID().uuidString
    // OPFS and IndexedDB are scoped to the origin, including the port.
    static let home: URL? = {
        guard let root = Bundle.main.url(forResource: "dist", withExtension: nil) else { return nil }
        #if VM_PROFILE
        let address = VMProfile.enabled ? "127.0.0.1:47322" : "127.0.0.1:47321"
        #else
        let address = "127.0.0.1:47321"
        #endif
        var path = Array(root.path.utf8CString)
        var host = Array(address.utf8CString)
        var secret = Array(launchSecret.utf8CString)
        guard StartDSH(&path, &host, &secret) == 1 else { return nil }
        return URL(string: "http://\(address)/")
    }()

    var body: some Scene {
        WindowGroup {
            if let home = Self.home {
                // Extend the page's backdrops under the system bars. The web layout
                // insets interactive content, and SwiftUI still resizes for the keyboard.
                Browser(home: home)
                    .ignoresSafeArea(.container, edges: .vertical)
            } else {
                ContentUnavailableView("Couldn’t start DSH", systemImage: "exclamationmark.triangle",
                    description: Text("Close the app and reopen it to restart the local server."))
            }
        }
    }
}

private struct Browser: UIViewControllerRepresentable {
    @Environment(\.scenePhase) private var phase
    let home: URL

    func makeUIViewController(context: Context) -> BrowserController {
        let controller = BrowserController()
        controller.open(home)
        return controller
    }

    func updateUIViewController(_ controller: BrowserController, context: Context) {
        controller.transition(to: phase)
    }
}

final class BrowserController: UIViewController, WKNavigationDelegate, WKDownloadDelegate {
    private lazy var native = NativeBridge(host: self)
    private lazy var web: WKWebView = {
        let config = WKWebViewConfiguration()
        native.install(in: config.userContentController)
        return WKWebView(frame: .zero, configuration: config)
    }()
    private var downloads: [WKDownload: URL] = [:]
    private var phase: ScenePhase = .inactive
    private var needsReload = false
    private var saveTask: UIBackgroundTaskIdentifier = .invalid

    func open(_ home: URL) {
        view = web
        web.navigationDelegate = self
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.bounces = false
        #if DEBUG
        web.isInspectable = true
        #endif
        var request = URLRequest(url: home)
        request.setValue(DSHApp.launchSecret, forHTTPHeaderField: "X-DSH-Launch")
        web.load(request)
    }

    func transition(to next: ScenePhase) {
        let previous = phase
        phase = next
        if next == .background { native.cancelScan() }
        if next == .active, needsReload, let home = DSHApp.home {
            needsReload = false
            open(home)
        }
        // Request a short save window before WebKit suspends the page.
        guard previous == .active, next != .active, saveTask == .invalid else { return }
        saveTask = UIApplication.shared.beginBackgroundTask(withName: "Save workspace") { [weak self] in
            self?.endSave()
        }
        let task = saveTask
        Task {
            _ = try? await web.callAsyncJavaScript("await window.__DSH_BROWSER__?.flush()",
                                                  arguments: [:], in: nil, contentWorld: .page)
            if saveTask == task { endSave() }
        }
    }

    private func endSave() {
        guard saveTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(saveTask)
        saveTask = .invalid
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        if action.shouldPerformDownload { return .download }
        if action.targetFrame?.isMainFrame == false { return .allow }
        guard let url = action.request.url else { return .cancel }
        if action.targetFrame != nil, let home = DSHApp.home,
           url.scheme == home.scheme && url.host == home.host && url.port == home.port {
            return .allow
        }
        if ["https", "http", "mailto"].contains(url.scheme) {
            await UIApplication.shared.open(url)
        }
        return .cancel
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        native.cancelScan()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        native.cancelScan()
        endSave()
        if phase == .active, let home = DSHApp.home {
            open(home)
        } else {
            needsReload = true
        }
    }

    #if VM_PROFILE
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard VMProfile.enabled else { return }
        Task { await VMProfile.run(webView) }
    }
    #elseif DEBUG
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard CommandLine.arguments.contains("--check-runtime") else { return }
        Task {
            do {
                let result = try await webView.callAsyncJavaScript("""
                    for (let i = 0; i < 300 && !performance.getEntriesByName('dsh:mounted').length; i++)
                        await new Promise(resolve => setTimeout(resolve, 100))
                    if (!performance.getEntriesByName('dsh:mounted').length)
                        throw Error(document.querySelector('#boot-progress')?.innerText || 'Mount timeout')
                    const api = window.__DSH_BROWSER__
                    const status = await api.vmStatus()
                    const storage = await api.storageStatus()
                    const uname = await api.vmExec('uname', ['-sm'])
                    const prefs = await api.getPreferences()
                    const relay = prefs.effectiveWispUrl
                    if (relay !== 'ws://' + location.host + '/_relay/wisp/') throw Error('Unexpected relay')
                    const network = checkNetwork ? await api.vmExec('curl', [
                        '-sS', '--max-time', '18', '-o', '/dev/null', '-w', '%{http_code}', 'https://example.com/'
                    ]) : undefined
                    // Fetch real artifacts even if the packages are already installed.
                    const apk = checkPackages ? await api.vmExec('sh', [
                        '-c', 'timeout 60 apk --no-cache fetch --stdout sysbench >/dev/null'
                    ]) : undefined
                    const pip = checkPackages ? await api.vmExec('sh', ['-ec', `
                        dir=$(mktemp -d)
                        trap 'rm -r "$dir"' EXIT
                        pip download --disable-pip-version-check --retries 1 --no-deps --only-binary=:all: -d "$dir" six==1.17.0
                    `]) : undefined
                    // An explicit resolver bypasses the VM's synthetic DNS answers.
                    const udp = checkUDP ? await api.vmExec('timeout', [
                        '12', 'nslookup', '-type=A', 'example.com', '1.1.1.1'
                    ]) : undefined
                    return JSON.stringify({mounted: true, secure: isSecureContext, storage: storage.backend,
                        jspi: status.support.jspi, linux: uname.stdout.trim(), exitCode: uname.exitCode, relay, network, apk, pip, udp})
                    """, arguments: ["checkNetwork": CommandLine.arguments.contains("--check-network"),
                                     "checkPackages": CommandLine.arguments.contains("--check-packages"),
                                     "checkUDP": CommandLine.arguments.contains("--check-udp")],
                        in: nil, contentWorld: .page)
                print("DSH check", result ?? "No result")
            } catch {
                print("DSH check failed", error)
            }
        }
    }
    #endif

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String) async -> URL? {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
            let url = folder.appendingPathComponent((suggestedFilename as NSString).lastPathComponent)
            downloads[download] = url
            return url
        } catch {
            return nil
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let url = downloads.removeValue(forKey: download) else { return }
        let share = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        share.completionWithItemsHandler = { _, _, _, _ in
            try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
        }
        present(share, animated: true)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let url = downloads.removeValue(forKey: download) {
            try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
        }
    }
}
