import AVFoundation
import VisionKit

/// Captured frames stay in VisionKit. Only a code explicitly tapped by the
/// user is returned to the instance editor for normal invitation validation.
@MainActor
final class InstanceScanner: UINavigationController, DataScannerViewControllerDelegate {
    private var completion: ((String?, String?) -> Void)?
    private var scanner: DataScannerViewController?

    init(completion: @escaping (String?, String?) -> Void) {
        self.completion = completion
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .fullScreen
        let placeholder = UIViewController()
        placeholder.view.backgroundColor = .systemBackground
        setViewControllers([placeholder], animated: false)
    }

    required init?(coder: NSCoder) { nil }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard scanner == nil, completion != nil else { return }
        Task { [self] in
            guard DataScannerViewController.isSupported else { finish(error: "unavailable"); return }
            let granted = await AVCaptureDevice.requestAccess(for: .video)
            guard completion != nil else { return }
            guard granted else { finish(error: "denied"); return }
            guard DataScannerViewController.isAvailable else { finish(error: "unavailable"); return }
            let camera = DataScannerViewController(
                recognizedDataTypes: [.barcode(symbologies: [.qr])],
                qualityLevel: .balanced, recognizesMultipleItems: false,
                isHighFrameRateTrackingEnabled: false)
            scanner = camera
            camera.delegate = self
            camera.title = String(localized: "Tap the DSH QR code")
            camera.navigationItem.leftBarButtonItem = UIBarButtonItem(
                systemItem: .cancel, primaryAction: UIAction { [weak self] _ in self?.finish() })
            setViewControllers([camera], animated: false)
            do { try camera.startScanning() }
            catch { finish(error: "unavailable") }
        }
    }

    func dataScanner(_ dataScanner: DataScannerViewController, didTapOn item: RecognizedItem) {
        guard case .barcode(let code) = item, let value = code.payloadStringValue,
              value.contains("?login=qr#") else { finish(error: "invalid"); return }
        finish(value: value)
    }

    func dataScanner(_ dataScanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
        finish(error: "unavailable")
    }

    func finish(value: String? = nil, error: String? = nil) {
        guard let completion else { return }
        self.completion = nil
        scanner?.stopScanning()
        dismiss(animated: true) { completion(value, error) }
    }
}
