import AVFoundation
import AVKit
import CoreLocation
import CoreText
import Flutter
import MediaPlayer
import PDFKit
import Photos
import PhotosUI
import QuickLook
import Security
import Speech
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import WebKit
#if canImport(AppIntents)
import AppIntents
#endif
#if canImport(Translation)
import Translation
#endif

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  private var voiceController: PsyberVoiceController?
  private var musicController: PsyberMusicPlayerController?
  private var translationController: PsyberIosTranslationController?
  private var mediaController: PsyberIosMediaController?
  private var fontController: PsyberIosFontController?
  private var filePreviewController: PsyberIosFilePreviewController?
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    // 尽早挂载地理围栏代理：即使 App 被杀后由系统围栏唤醒，也可直接原生上报语义标签
    PsyberIosPerceptionManager.shared.bootstrapOnLaunch()
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)

    let storageChannel = FlutterMethodChannel(
      name: "psyber/storage",
      binaryMessenger: engineBridge.applicationRegistrar.messenger()
    )
    storageChannel.setMethodCallHandler { call, result in
      if call.method == "getAppSupportDir" {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        result(dir?.path)
      } else if call.method == "openExternalUrl" {
        guard let args = call.arguments as? [String: Any],
              let raw = args["url"] as? String,
              let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = url.scheme?.lowercased(),
              (scheme == "http" || scheme == "https") else {
          result(false)
          return
        }
        DispatchQueue.main.async {
          UIApplication.shared.open(url, options: [:]) { ok in
            result(ok)
          }
        }
      } else {
        result(FlutterMethodNotImplemented)
      }
    }

    let qrChannel = FlutterMethodChannel(
      name: "psyber/qr",
      binaryMessenger: engineBridge.applicationRegistrar.messenger()
    )
    qrChannel.setMethodCallHandler { [weak self] call, result in
      guard call.method == "scanQrCode" else {
        result(FlutterMethodNotImplemented)
        return
      }
      DispatchQueue.main.async {
        self?.presentQrScanner(result: result)
      }
    }

    let musicChannel = FlutterMethodChannel(
      name: "psyber/music",
      binaryMessenger: engineBridge.applicationRegistrar.messenger()
    )
    let musicCtrl = PsyberMusicPlayerController(channel: musicChannel)
    musicChannel.setMethodCallHandler { [weak musicCtrl] call, result in
      musicCtrl?.handle(call, result: result)
    }
    self.musicController = musicCtrl

    let voiceChannel = FlutterMethodChannel(
      name: "psyber/voice",
      binaryMessenger: engineBridge.applicationRegistrar.messenger()
    )
    let voiceCtrl = PsyberVoiceController(channel: voiceChannel) { [weak musicCtrl] in
      musicCtrl?.pauseForExternalAudio()
    }
    voiceChannel.setMethodCallHandler { [weak voiceCtrl] call, result in
      voiceCtrl?.handle(call, result: result)
    }
    self.voiceController = voiceCtrl

    let perceptionChannel = FlutterMethodChannel(
      name: "psyber/perception",
      binaryMessenger: engineBridge.applicationRegistrar.messenger()
    )
    perceptionChannel.setMethodCallHandler { call, result in
      PsyberIosPerceptionManager.shared.handle(call, result: result)
    }

    let translationChannel = FlutterMethodChannel(
      name: "psyber/translation",
      binaryMessenger: engineBridge.applicationRegistrar.messenger()
    )
    let translationCtrl = PsyberIosTranslationController()
    translationChannel.setMethodCallHandler { [weak translationCtrl] call, result in
      translationCtrl?.handle(call, result: result)
    }
    self.translationController = translationCtrl

    let mediaChannel = FlutterMethodChannel(
      name: "psyber/media",
      binaryMessenger: engineBridge.applicationRegistrar.messenger()
    )
    let mediaCtrl = PsyberIosMediaController { [weak self] in
      self?.topViewController()
    }
    mediaChannel.setMethodCallHandler { [weak mediaCtrl] call, result in
      mediaCtrl?.handle(call, result: result)
    }
    self.mediaController = mediaCtrl

    let fontChannel = FlutterMethodChannel(
      name: "psyber/fonts",
      binaryMessenger: engineBridge.applicationRegistrar.messenger()
    )
    let fontCtrl = PsyberIosFontController()
    fontChannel.setMethodCallHandler { [weak fontCtrl] call, result in
      fontCtrl?.handle(call, result: result)
    }
    self.fontController = fontCtrl

    let filePreviewChannel = FlutterMethodChannel(
      name: "psyber/file_preview",
      binaryMessenger: engineBridge.applicationRegistrar.messenger()
    )
    let filePreviewCtrl = PsyberIosFilePreviewController { [weak self] in
      self?.topViewController()
    }
    filePreviewChannel.setMethodCallHandler { [weak filePreviewCtrl] call, result in
      filePreviewCtrl?.handle(call, result: result)
    }
    self.filePreviewController = filePreviewCtrl
  }

  private func presentQrScanner(result: @escaping FlutterResult) {
    guard let rootVc = topViewController() else {
      result(nil)
      return
    }
    let scanner = PsyberQrScannerViewController { scanned in
      result(scanned)
    }
    scanner.modalPresentationStyle = .fullScreen
    rootVc.present(scanner, animated: true)
  }

  private func topViewController() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let keyWindow = scenes.flatMap { $0.windows }.first { $0.isKeyWindow }
    var top = keyWindow?.rootViewController
    while let presented = top?.presentedViewController {
      top = presented
    }
    return top
  }
}

/// 轻量原生 AVFoundation 二维码扫描视图控制器（零第三方插件）。
private final class PsyberQrScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
  private let onComplete: (String?) -> Void
  private let session = AVCaptureSession()
  private let sessionQueue = DispatchQueue(label: "psyber.qr.session")
  private var previewLayer: AVCaptureVideoPreviewLayer?
  private var cameraReady = false
  private var finished = false
  private var callbackInvoked = false

  init(onComplete: @escaping (String?) -> Void) {
    self.onComplete = onComplete
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .black
    setupCamera()
    setupOverlay()
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    // 等转场动画完全结束后再启动取景扫描，避免 present 动画进行中识别到二维码导致 UIKit 丢弃 dismiss
    guard cameraReady, !finished else { return }
    sessionQueue.async { [weak self] in
      guard let self = self, !self.finished, !self.session.isRunning else { return }
      self.session.startRunning()
    }
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    previewLayer?.frame = view.bounds
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    stopSessionAsync()
  }

  private func setupCamera() {
    guard let device = AVCaptureDevice.default(for: .video),
          let input = try? AVCaptureDeviceInput(device: device),
          session.canAddInput(input) else {
      DispatchQueue.main.async { [weak self] in
        self?.finish(with: nil)
      }
      return
    }
    session.addInput(input)
    let output = AVCaptureMetadataOutput()
    guard session.canAddOutput(output) else {
      DispatchQueue.main.async { [weak self] in
        self?.finish(with: nil)
      }
      return
    }
    session.addOutput(output)
    output.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
    output.metadataObjectTypes = [.qr]

    let preview = AVCaptureVideoPreviewLayer(session: session)
    preview.videoGravity = .resizeAspectFill
    preview.frame = view.bounds
    view.layer.addSublayer(preview)
    previewLayer = preview
    cameraReady = true
  }

  private func setupOverlay() {
    let cancelButton = UIButton(type: .system)
    cancelButton.setTitle("取消", for: .normal)
    cancelButton.setTitleColor(.white, for: .normal)
    cancelButton.titleLabel?.font = .systemFont(ofSize: 16, weight: .medium)
    cancelButton.backgroundColor = UIColor.black.withAlphaComponent(0.5)
    cancelButton.layer.cornerRadius = 18
    cancelButton.contentEdgeInsets = UIEdgeInsets(top: 8, left: 16, bottom: 8, right: 16)
    cancelButton.translatesAutoresizingMaskIntoConstraints = false
    cancelButton.addTarget(self, action: #selector(handleCancel), for: .touchUpInside)
    view.addSubview(cancelButton)

    let hintLabel = UILabel()
    hintLabel.text = "对准终端或桌面端设置页中的 Psyber 配对二维码"
    hintLabel.textColor = .white
    hintLabel.font = .systemFont(ofSize: 14, weight: .regular)
    hintLabel.textAlignment = .center
    hintLabel.numberOfLines = 0
    hintLabel.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(hintLabel)

    NSLayoutConstraint.activate([
      cancelButton.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 16),
      cancelButton.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 20),
      hintLabel.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -36),
      hintLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
      hintLabel.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -24),
    ])
  }

  @objc private func handleCancel() {
    finish(with: nil)
  }

  func metadataOutput(
    _ output: AVCaptureMetadataOutput,
    didOutput metadataObjects: [AVMetadataObject],
    from connection: AVCaptureConnection
  ) {
    guard !finished,
          let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
          obj.type == .qr,
          let value = obj.stringValue,
          !value.isEmpty else {
      return
    }
    finish(with: value)
  }

  private func stopSessionAsync() {
    sessionQueue.async { [weak self] in
      guard let self = self, self.session.isRunning else { return }
      self.session.stopRunning()
    }
  }

  private func invokeCallbackOnce(_ value: String?) {
    guard !callbackInvoked else { return }
    callbackInvoked = true
    onComplete(value)
  }

  private func finish(with value: String?) {
    let wasFinished = finished
    finished = true
    if !wasFinished && value != nil {
      UINotificationFeedbackGenerator().notificationOccurred(.success)
    }
    stopSessionAsync()

    let performDismiss = { [weak self] in
      guard let self = self else { return }
      if self.presentingViewController != nil {
        self.dismiss(animated: true) {
          self.invokeCallbackOnce(value)
        }
      } else {
        self.invokeCallbackOnce(value)
      }
    }

    // 若仍处于弹出转场动画中，等转场收尾后再执行 dismiss，确保相机页不会残留
    if let coordinator = transitionCoordinator {
      coordinator.animate(alongsideTransition: nil) { _ in
        performDismiss()
      }
    } else if isBeingPresented {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
        performDismiss()
      }
    } else {
      performDismiss()
    }
  }
}

/// 原生 Apple AVAudioEngine + SFSpeechRecognizer 语音条录制/实时识别与回放控制器（零第三方插件）。
private final class PsyberVoiceController: NSObject, AVAudioPlayerDelegate {
  private let channel: FlutterMethodChannel
  private let onAudioTakeover: (() -> Void)?
  private let stateLock = NSLock()

  private var audioEngine: AVAudioEngine?
  private var audioFile: AVAudioFile?
  private var tempAudioUrl: URL?
  private var speechRecognizer: SFSpeechRecognizer?
  private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
  private var recognitionTask: SFSpeechRecognitionTask?

  private var isRecording = false
  private var recordingStartedAt: Date?
  private var lastUpdateEmitAt: TimeInterval = 0
  private var committedTranscript = ""
  private var currentSegmentTranscript = ""
  private var activeLocaleId: String?
  private var recognitionGeneration: Int = 0
  private var pendingStopFinalCallback: (() -> Void)?

  private var audioPlayer: AVAudioPlayer?
  private var playingAudioId: String?
  private var playbackTimer: Timer?
  private var downloadTask: URLSessionDownloadTask?
  private var playbackGeneration: Int = 0
  private var pendingAudioResult: FlutterResult?
  private lazy var audioUrlSession: URLSession = {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = 25
    return URLSession(configuration: cfg, delegate: PsyberIosMediaRedirectDelegate(), delegateQueue: nil)
  }()

  init(channel: FlutterMethodChannel, onAudioTakeover: (() -> Void)? = nil) {
    self.channel = channel
    self.onAudioTakeover = onAudioTakeover
    super.init()
  }

  func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "checkPermission":
      result(currentPermissionDict())
    case "requestPermission":
      requestPermissions(result: result)
    case "startRecording":
      let args = call.arguments as? [String: Any]
      let locale = args?["locale"] as? String
      startRecording(localeIdentifier: locale, result: result)
    case "switchLocale":
      let args = call.arguments as? [String: Any]
      let locale = args?["locale"] as? String
      switchLocale(localeIdentifier: locale)
      result(true)
    case "stopRecording":
      stopRecording(result: result)
    case "cancelRecording":
      cancelRecording()
      result(true)
    case "playAudio":
      guard let args = call.arguments as? [String: Any],
            let id = args["id"] as? String,
            let urlStr = args["url"] as? String else {
        result(FlutterError(code: "INVALID_ARGS", message: "缺少音频播放参数", details: nil))
        return
      }
      let token = (args["token"] as? String) ?? ""
      let ext = (args["ext"] as? String) ?? "m4a"
      let bypassCache = (args["bypassCache"] as? Bool) ?? false
      playAudio(id: id, urlString: urlStr, token: token, fileExtension: ext, bypassCache: bypassCache, result: result)
    case "stopAudio":
      stopPlayback(notify: true)
      result(true)
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private func currentPermissionDict() -> [String: Any] {
    let micGranted = AVAudioSession.sharedInstance().recordPermission == .granted
    let speechGranted = SFSpeechRecognizer.authorizationStatus() == .authorized
    return ["mic": micGranted, "speech": speechGranted]
  }

  private func requestPermissions(result: @escaping FlutterResult) {
    AVAudioSession.sharedInstance().requestRecordPermission { micGranted in
      DispatchQueue.main.async {
        SFSpeechRecognizer.requestAuthorization { speechStatus in
          DispatchQueue.main.async {
            result([
              "mic": micGranted,
              "speech": speechStatus == .authorized,
            ])
          }
        }
      }
    }
  }

  private func buildFullTranscriptLocked() -> String {
    let a = committedTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
    let b = currentSegmentTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
    if a.isEmpty { return b }
    if b.isEmpty { return a }
    return a + " " + b
  }

  private func startRecording(localeIdentifier: String?, result: @escaping FlutterResult) {
    onAudioTakeover?()
    stopPlayback(notify: true)
    cancelRecording()

    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(
        .playAndRecord,
        mode: .default,
        options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP]
      )
      try session.setActive(true, options: .notifyOthersOnDeactivation)
    } catch {
      result(FlutterError(code: "AUDIO_SESSION_ERROR", message: "无法启动麦克风音频会话：\(error.localizedDescription)", details: nil))
      return
    }

    let engine = AVAudioEngine()
    let inputNode = engine.inputNode
    let hwFormat = inputNode.inputFormat(forBus: 0)
    guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
      result(FlutterError(code: "NO_AUDIO_INPUT", message: "未检测到可用麦克风输入", details: nil))
      return
    }

    let fileUrl = FileManager.default.temporaryDirectory
      .appendingPathComponent("psyber_voice_\(UUID().uuidString).m4a")

    stateLock.lock()
    audioEngine = engine
    audioFile = nil
    tempAudioUrl = fileUrl
    isRecording = true
    recordingStartedAt = Date()
    lastUpdateEmitAt = 0
    committedTranscript = ""
    currentSegmentTranscript = ""
    activeLocaleId = localeIdentifier
    pendingStopFinalCallback = nil
    stateLock.unlock()

    if SFSpeechRecognizer.authorizationStatus() == .authorized {
      startSpeechRecognitionSegment(localeIdentifier: localeIdentifier)
    }

    inputNode.removeTap(onBus: 0)
    inputNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in
      self?.handleAudioBuffer(buffer)
    }

    engine.prepare()
    do {
      try engine.start()
      result(true)
    } catch {
      cancelRecording()
      result(FlutterError(code: "ENGINE_ERROR", message: "无法启动录音引擎：\(error.localizedDescription)", details: nil))
    }
  }

  private func switchLocale(localeIdentifier: String?) {
    guard SFSpeechRecognizer.authorizationStatus() == .authorized else { return }
    stateLock.lock()
    guard isRecording else {
      stateLock.unlock()
      return
    }
    let seg = currentSegmentTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
    if !seg.isEmpty {
      committedTranscript = committedTranscript.isEmpty ? seg : (committedTranscript + " " + seg)
    }
    currentSegmentTranscript = ""
    activeLocaleId = localeIdentifier
    recognitionGeneration += 1
    let oldReq = recognitionRequest
    let oldTask = recognitionTask
    recognitionRequest = nil
    recognitionTask = nil
    stateLock.unlock()

    oldReq?.endAudio()
    oldTask?.cancel()
    startSpeechRecognitionSegment(localeIdentifier: localeIdentifier)
  }

  private func startSpeechRecognitionSegment(localeIdentifier: String?) {
    let preferredLocale: Locale
    if let id = localeIdentifier, !id.isEmpty {
      preferredLocale = Locale(identifier: id)
    } else {
      preferredLocale = Locale(identifier: "zh-CN")
    }
    var recognizer = SFSpeechRecognizer(locale: preferredLocale)
    if recognizer == nil || !(recognizer?.isAvailable ?? false) {
      recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
    }
    if recognizer == nil || !(recognizer?.isAvailable ?? false) {
      recognizer = SFSpeechRecognizer(locale: Locale.current)
    }
    guard let activeRecognizer = recognizer, activeRecognizer.isAvailable else { return }

    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    if #available(iOS 16.0, *) {
      req.addsPunctuation = true
    }

    stateLock.lock()
    recognitionGeneration += 1
    let gen = recognitionGeneration
    speechRecognizer = activeRecognizer
    recognitionRequest = req
    stateLock.unlock()

    let task = activeRecognizer.recognitionTask(with: req) { [weak self] speechResult, error in
      guard let self = self else { return }
      var shouldRestart = false
      var stopCallback: (() -> Void)?
      var transcriptToEmit: String?
      var durationSec: Double = 0

      self.stateLock.lock()
      guard self.recognitionGeneration == gen else {
        self.stateLock.unlock()
        return
      }
      if let sr = speechResult {
        self.currentSegmentTranscript = sr.bestTranscription.formattedString
        transcriptToEmit = self.buildFullTranscriptLocked()
        if let started = self.recordingStartedAt {
          durationSec = Date().timeIntervalSince(started)
        }
        if sr.isFinal {
          if self.isRecording {
            // 长停顿或达到单次识别上限时无缝续接，避免打断用户口语思考
            let seg = self.currentSegmentTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
            if !seg.isEmpty {
              self.committedTranscript = self.committedTranscript.isEmpty
                ? seg
                : (self.committedTranscript + " " + seg)
            }
            self.currentSegmentTranscript = ""
            shouldRestart = true
          } else {
            stopCallback = self.pendingStopFinalCallback
            self.pendingStopFinalCallback = nil
          }
        }
      } else if error != nil {
        if !self.isRecording {
          stopCallback = self.pendingStopFinalCallback
          self.pendingStopFinalCallback = nil
        }
      }
      let localeId = self.activeLocaleId
      self.stateLock.unlock()

      if let t = transcriptToEmit {
        DispatchQueue.main.async {
          self.channel.invokeMethod("onVoiceUpdate", arguments: [
            "transcript": t,
            "durationSec": durationSec,
          ])
        }
      }
      if let cb = stopCallback {
        DispatchQueue.main.async { cb() }
      } else if shouldRestart {
        DispatchQueue.main.async {
          self.startSpeechRecognitionSegment(localeIdentifier: localeId)
        }
      }
    }

    stateLock.lock()
    recognitionTask = task
    stateLock.unlock()
  }

  private func handleAudioBuffer(_ buffer: AVAudioPCMBuffer) {
    stateLock.lock()
    let recording = isRecording
    let req = recognitionRequest
    var file = audioFile
    let fileUrl = tempAudioUrl
    let started = recordingStartedAt
    let prevEmit = lastUpdateEmitAt
    let now = Date().timeIntervalSinceReferenceDate
    let shouldEmit = (now - prevEmit) >= 0.06
    if shouldEmit { lastUpdateEmitAt = now }
    let transcript = shouldEmit ? buildFullTranscriptLocked() : nil
    if recording, file == nil, let url = fileUrl {
      let fmt = buffer.format
      if fmt.sampleRate > 0, fmt.channelCount > 0 {
        let aacSettings: [String: Any] = [
          AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
          AVSampleRateKey: fmt.sampleRate,
          AVNumberOfChannelsKey: Int(min(max(1, fmt.channelCount), 2)),
          AVEncoderBitRateKey: 64_000,
        ]
        if let created = try? AVAudioFile(
          forWriting: url,
          settings: aacSettings,
          commonFormat: fmt.commonFormat,
          interleaved: fmt.isInterleaved
        ) {
          audioFile = created
          file = created
        }
      }
    }
    stateLock.unlock()

    guard recording else { return }
    req?.append(buffer)
    if let outFile = file {
      try? outFile.write(from: buffer)
    }
    if shouldEmit, let t = transcript {
      let level = computeNormalizedLevel(buffer)
      let durationSec = started != nil ? Date().timeIntervalSince(started!) : 0.0
      DispatchQueue.main.async {
        self.channel.invokeMethod("onVoiceUpdate", arguments: [
          "transcript": t,
          "level": level,
          "durationSec": durationSec,
        ])
      }
    }
  }

  private func computeNormalizedLevel(_ buffer: AVAudioPCMBuffer) -> Double {
    guard let channelData = buffer.floatChannelData?[0] else { return 0.0 }
    let count = Int(buffer.frameLength)
    if count <= 0 { return 0.0 }
    var sum: Float = 0
    for i in 0..<count {
      let sample = channelData[i]
      sum += sample * sample
    }
    let rms = sqrt(sum / Float(count))
    let db = 20 * log10(max(rms, 0.00001))
    let normalized = (db + 52.0) / 46.0
    return Double(min(max(normalized, 0.0), 1.0))
  }

  private func stopRecording(result: @escaping FlutterResult) {
    stateLock.lock()
    guard isRecording else {
      stateLock.unlock()
      result(nil)
      return
    }
    isRecording = false
    let started = recordingStartedAt
    let fileUrl = tempAudioUrl
    let req = recognitionRequest
    let hasSpeechTask = recognitionTask != nil
    let engine = audioEngine
    audioEngine = nil
    // 关闭 AVAudioFile 句柄确保 AAC moov 头完整落盘
    audioFile = nil
    stateLock.unlock()

    if let eng = engine {
      eng.inputNode.removeTap(onBus: 0)
      if eng.isRunning {
        eng.stop()
      }
      eng.reset()
    }
    req?.endAudio()

    let durationSec = started != nil ? max(0.1, Date().timeIntervalSince(started!)) : 0.0
    var finalized = false
    let finishStop: () -> Void = { [weak self] in
      guard let self = self, !finalized else { return }
      finalized = true
      self.stateLock.lock()
      let transcript = self.buildFullTranscriptLocked()
      self.recognitionTask?.cancel()
      self.recognitionTask = nil
      self.recognitionRequest = nil
      self.pendingStopFinalCallback = nil
      self.tempAudioUrl = nil
      self.stateLock.unlock()

      var audioBytes = Data()
      if let url = fileUrl {
        audioBytes = (try? Data(contentsOf: url)) ?? Data()
        try? FileManager.default.removeItem(at: url)
      }
      result([
        "bytes": FlutterStandardTypedData(bytes: audioBytes),
        "durationSec": durationSec,
        "transcript": transcript,
        "mimeType": "audio/mp4",
      ])
    }

    if hasSpeechTask {
      stateLock.lock()
      pendingStopFinalCallback = finishStop
      stateLock.unlock()
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) {
        finishStop()
      }
    } else {
      finishStop()
    }
  }

  private func cancelRecording() {
    stateLock.lock()
    isRecording = false
    let fileUrl = tempAudioUrl
    let engine = audioEngine
    audioEngine = nil
    audioFile = nil
    tempAudioUrl = nil
    recognitionGeneration += 1
    recognitionRequest?.endAudio()
    recognitionTask?.cancel()
    recognitionTask = nil
    recognitionRequest = nil
    pendingStopFinalCallback = nil
    committedTranscript = ""
    currentSegmentTranscript = ""
    stateLock.unlock()

    if let eng = engine {
      eng.inputNode.removeTap(onBus: 0)
      if eng.isRunning {
        eng.stop()
      }
      eng.reset()
    }
    if let url = fileUrl {
      try? FileManager.default.removeItem(at: url)
    }
  }

  private func playAudio(
    id: String,
    urlString: String,
    token: String,
    fileExtension: String,
    bypassCache: Bool,
    result: @escaping FlutterResult
  ) {
    onAudioTakeover?()
    stopPlayback(notify: true)
    playbackGeneration &+= 1
    let gen = playbackGeneration
    let cacheDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
      .appendingPathComponent("psyber_voice", isDirectory: true)
    try? FileManager.default.createDirectory(at: cacheDir, withIntermediateDirectories: true)
    let rawExt = fileExtension.trimmingCharacters(in: .whitespacesAndNewlines)
      .trimmingCharacters(in: CharacterSet(charactersIn: "."))
      .lowercased()
    let safeExt = (!rawExt.isEmpty && rawExt.count <= 8 && rawExt.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) })
      ? rawExt
      : "m4a"
    let localFile = cacheDir.appendingPathComponent("\(psyberStableCacheHash(id)).\(safeExt)")

    if !bypassCache && FileManager.default.fileExists(atPath: localFile.path) {
      startAudioPlayer(id: id, fileUrl: localFile, result: result)
      return
    }

    guard let remoteUrl = URL(string: urlString), psyberIsAllowedHttpUrl(remoteUrl) else {
      result(FlutterError(code: "INVALID_URL", message: "音频地址无效", details: nil))
      return
    }
    pendingAudioResult = result
    var request = URLRequest(url: remoteUrl)
    if !token.isEmpty {
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    let tempFile = cacheDir.appendingPathComponent("tmp_\(UUID().uuidString).\(safeExt)")
    let maxBytes: Int64 = 50 * 1024 * 1024
    let task = audioUrlSession.downloadTask(with: request) { [weak self] tempUrl, response, error in
      if let error = error {
        DispatchQueue.main.async {
          guard let self = self, self.playbackGeneration == gen else { return }
          self.downloadTask = nil
          self.resolvePendingAudioResult(FlutterError(code: "DOWNLOAD_ERROR", message: error.localizedDescription, details: nil))
        }
        return
      }
      if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
        DispatchQueue.main.async {
          guard let self = self, self.playbackGeneration == gen else { return }
          self.downloadTask = nil
          self.resolvePendingAudioResult(FlutterError(code: "HTTP_ERROR", message: "音频下载失败（HTTP \(http.statusCode)）", details: nil))
        }
        return
      }
      if let response = response, response.expectedContentLength > maxBytes {
        DispatchQueue.main.async {
          guard let self = self, self.playbackGeneration == gen else { return }
          self.downloadTask = nil
          self.resolvePendingAudioResult(FlutterError(code: "FILE_TOO_LARGE", message: "音频文件过大", details: nil))
        }
        return
      }
      guard let tempUrl = tempUrl else {
        DispatchQueue.main.async {
          guard let self = self, self.playbackGeneration == gen else { return }
          self.downloadTask = nil
          self.resolvePendingAudioResult(FlutterError(code: "EMPTY_AUDIO", message: "音频内容为空", details: nil))
        }
        return
      }
      do {
        let size = Int64((try tempUrl.resourceValues(forKeys: [.fileSizeKey])).fileSize ?? 0)
        guard size > 0, size <= maxBytes else {
          DispatchQueue.main.async {
            guard let self = self, self.playbackGeneration == gen else { return }
            self.downloadTask = nil
            self.resolvePendingAudioResult(FlutterError(code: size <= 0 ? "EMPTY_AUDIO" : "FILE_TOO_LARGE", message: size <= 0 ? "音频内容为空" : "音频文件过大", details: nil))
          }
          return
        }
        try? FileManager.default.removeItem(at: tempFile)
        try FileManager.default.moveItem(at: tempUrl, to: tempFile)
      } catch {
        let msg = error.localizedDescription
        DispatchQueue.main.async {
          guard let self = self, self.playbackGeneration == gen else { return }
          self.downloadTask = nil
          self.resolvePendingAudioResult(FlutterError(code: "CACHE_ERROR", message: msg, details: nil))
        }
        return
      }
      DispatchQueue.main.async {
        guard let self = self, self.playbackGeneration == gen else {
          try? FileManager.default.removeItem(at: tempFile)
          return
        }
        do {
          try? FileManager.default.removeItem(at: localFile)
          try FileManager.default.moveItem(at: tempFile, to: localFile)
          self.downloadTask = nil
          self.startAudioPlayer(id: id, fileUrl: localFile) { value in
            self.resolvePendingAudioResult(value)
          }
        } catch {
          try? FileManager.default.removeItem(at: tempFile)
          self.downloadTask = nil
          self.resolvePendingAudioResult(FlutterError(code: "CACHE_ERROR", message: error.localizedDescription, details: nil))
        }
      }
    }
    downloadTask = task
    task.resume()
  }

  private func resolvePendingAudioResult(_ value: Any?) {
    guard let cb = pendingAudioResult else { return }
    pendingAudioResult = nil
    cb(value)
  }

  private func startAudioPlayer(id: String, fileUrl: URL, result: @escaping FlutterResult) {
    do {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.playback, mode: .default, options: [])
      try session.setActive(true)
      let player = try AVAudioPlayer(contentsOf: fileUrl)
      player.delegate = self
      player.prepareToPlay()
      player.play()
      audioPlayer = player
      playingAudioId = id
      emitPlaybackState(id: id, playing: true, position: 0, duration: player.duration)
      playbackTimer?.invalidate()
      playbackTimer = Timer.scheduledTimer(withTimeInterval: 0.15, repeats: true) { [weak self] _ in
        guard let self = self, let p = self.audioPlayer, let pid = self.playingAudioId else { return }
        self.emitPlaybackState(id: pid, playing: p.isPlaying, position: p.currentTime, duration: p.duration)
      }
      result(true)
    } catch {
      result(FlutterError(code: "PLAYBACK_ERROR", message: error.localizedDescription, details: nil))
    }
  }

  private func stopPlayback(notify: Bool) {
    playbackGeneration &+= 1
    downloadTask?.cancel()
    downloadTask = nil
    resolvePendingAudioResult(false)
    playbackTimer?.invalidate()
    playbackTimer = nil
    let prevId = playingAudioId
    let prevDuration = audioPlayer?.duration ?? 0
    audioPlayer?.stop()
    audioPlayer = nil
    playingAudioId = nil
    if notify, let pid = prevId {
      emitPlaybackState(id: pid, playing: false, position: 0, duration: prevDuration)
    }
  }

  private func emitPlaybackState(id: String, playing: Bool, position: Double, duration: Double) {
    channel.invokeMethod("onPlaybackState", arguments: [
      "id": id,
      "playing": playing,
      "positionSec": position,
      "durationSec": duration,
    ])
  }

  func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
    DispatchQueue.main.async { [weak self] in
      self?.stopPlayback(notify: true)
    }
  }
}

// MARK: - Spec 08 Slice 3: iOS 本地语义地理围栏、原生安全凭据桥与 AppIntent 快捷指令动作

private struct PsyberLocalGeofence: Codable {
  let id: String
  let value: String
  let label: String
  let latitude: Double
  let longitude: Double
  let radiusMeters: Double
}

private enum PsyberPerceptionKeychain {
  private static let service = "com.psyber.app.perception"
  private static let account = "bearer_token"

  static func saveToken(_ token: String?) {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
    SecItemDelete(query as CFDictionary)
    guard let token, !token.isEmpty, let data = token.data(using: .utf8) else { return }
    var attrs = query
    attrs[kSecValueData as String] = data
    attrs[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    SecItemAdd(attrs as CFDictionary, nil)
  }

  static func loadToken() -> String? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    guard status == errSecSuccess, let data = item as? Data else { return nil }
    return String(data: data, encoding: .utf8)
  }
}

/// iOS 伴生余光原生管理器（CoreLocation 语义围栏 + 后台静默上报 + 时区同步）：
/// - 经纬度永远仅存于本机 UserDefaults 与 CoreLocation，绝不上传至远程服务端；
/// - 进出围栏时由系统唤醒并在后台仅上报纯语义标签（home / work / out 等）。
private final class PsyberIosPerceptionManager: NSObject, CLLocationManagerDelegate {
  static let shared = PsyberIosPerceptionManager()

  private let defaults = UserDefaults.standard
  private let kBaseUrl = "psyber.perception.baseUrl"
  private let kBackupUrls = "psyber.perception.backupUrls"
  private let kPlaceEnabled = "psyber.perception.placeEnabled"
  private let kAmbientEnabled = "psyber.perception.ambientEnabled"
  private let kGeofences = "psyber.perception.geofences"
  private let kLastTimezone = "psyber.perception.lastTimezone"
  private let kLastLocationTimezone = "psyber.perception.lastLocationTimezone"

  // 局域网 / Tailscale 等私网直连专用会话：绕开系统 HTTP 代理，避免开启代理软件时返回 502
  private lazy var directLocalSession: URLSession = {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.connectionProxyDictionary = [:]
    cfg.waitsForConnectivity = false
    return URLSession(configuration: cfg)
  }()

  private lazy var locationManager: CLLocationManager = {
    let mgr = CLLocationManager()
    mgr.delegate = self
    mgr.desiredAccuracy = kCLLocationAccuracyHundredMeters
    return mgr
  }()
  private let geocoder = CLGeocoder()
  private var lastGeocodeAt: Date?
  private var lastGeocodedLocation: CLLocation?
  private var isGeocodingTimezone = false
  private var pendingTimezoneCallbacks: [(String?) -> Void] = []

  private let maxGeofenceCount = 8

  private var pendingMarkRequest: (
    value: String,
    label: String,
    radiusMeters: Double,
    result: FlutterResult
  )?
  private var pendingAuthContinuation: (() -> Void)?
  private var pendingMarkTimeoutWork: DispatchWorkItem?

  private override init() {
    super.init()
  }

  func bootstrapOnLaunch() {
    // 访问懒加载 locationManager，立即绑定 delegate 以承接系统后台围栏事件
    _ = locationManager
    reconcileMonitoredRegions()
  }

  func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "getTimeZone":
      // 仅按当前实际地理位置反解 IANA 时区，不再读取系统手动设置的时区
      resolveLocationTimeZone(forceRefresh: false) { tz in
        result(tz)
      }

    case "syncConnectionConfig":
      guard let args = call.arguments as? [String: Any] else {
        result(nil)
        return
      }
      let baseUrl = normalizeBaseUrl(args["baseUrl"] as? String ?? "")
      let rawBackups = args["backupUrls"] as? [String] ?? []
      let token = (args["token"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
      let placeEnabled = args["placeEnabled"] as? Bool ?? false
      let ambientEnabled = args["ambientEnabled"] as? Bool ?? false

      if let baseUrl, let token, !token.isEmpty {
        let dedupedBackups = deduplicateUrls(rawBackups, excluding: baseUrl)
        defaults.set(baseUrl, forKey: kBaseUrl)
        defaults.set(dedupedBackups, forKey: kBackupUrls)
        PsyberPerceptionKeychain.saveToken(token)
        defaults.set(placeEnabled, forKey: kPlaceEnabled)
        defaults.set(ambientEnabled, forKey: kAmbientEnabled)
      } else {
        defaults.removeObject(forKey: kBaseUrl)
        defaults.removeObject(forKey: kBackupUrls)
        PsyberPerceptionKeychain.saveToken(nil)
        defaults.set(false, forKey: kPlaceEnabled)
        defaults.set(false, forKey: kAmbientEnabled)
      }
      reconcileMonitoredRegions()
      result(true)

    case "getGeofenceState":
      result(buildGeofenceStatePayload())

    case "markCurrentPlaceAsGeofence":
      guard let args = call.arguments as? [String: Any] else {
        result(["ok": false, "error": "参数无效"])
        return
      }
      let value = (args["value"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      let label = (args["label"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      let radiusRaw = (args["radiusMeters"] as? NSNumber)?.doubleValue ?? 150.0
      let radius = max(80.0, min(500.0, radiusRaw))
      guard !value.isEmpty else {
        result(["ok": false, "error": "缺少地点语义标识"])
        return
      }
      markCurrentPlace(value: value, label: label.isEmpty ? value : label, radiusMeters: radius, result: result)

    case "removeGeofence":
      let id = (call.arguments as? [String: Any])?["id"] as? String ?? ""
      removeGeofence(id: id)
      result(buildGeofenceStatePayload())

    case "clearGeofences":
      saveGeofences([])
      reconcileMonitoredRegions()
      result(buildGeofenceStatePayload())

    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private func normalizeBaseUrl(_ raw: String) -> String? {
    var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    while trimmed.hasSuffix("/") {
      trimmed.removeLast()
    }
    guard let parsed = URL(string: trimmed),
          let scheme = parsed.scheme?.lowercased(),
          scheme == "http" || scheme == "https",
          let host = parsed.host,
          !host.isEmpty else {
      return nil
    }
    return trimmed
  }

  private func deduplicateUrls(_ rawList: [String], excluding primary: String? = nil, limit: Int = 8) -> [String] {
    var seen = Set<String>()
    if let primary {
      seen.insert(primary)
    }
    var out: [String] = []
    for raw in rawList {
      guard let clean = normalizeBaseUrl(raw), !seen.contains(clean) else { continue }
      seen.insert(clean)
      out.append(clean)
      if out.count >= limit { break }
    }
    return out
  }

  /// 与 Flutter 端 `isDirectLocalOrLanHost` 保持同口径：局域网 / 回环 / Tailscale(100.64.0.0/10) 直连绕代理。
  private func isDirectLocalOrLanHost(_ rawHost: String) -> Bool {
    let host = rawHost
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
      .replacingOccurrences(of: "[", with: "")
      .replacingOccurrences(of: "]", with: "")
    guard !host.isEmpty else { return false }
    if host == "localhost" || host == "::1" || host.hasSuffix(".local") {
      return true
    }
    let parts = host.split(separator: ".", omittingEmptySubsequences: false)
    if parts.count == 4,
       let a = Int(parts[0]), let b = Int(parts[1]), let c = Int(parts[2]), let d = Int(parts[3]),
       (0...255).contains(a), (0...255).contains(b), (0...255).contains(c), (0...255).contains(d) {
      if a == 127 { return true } // 127.0.0.0/8 loopback
      if a == 10 { return true } // 10.0.0.0/8 RFC1918
      if a == 192 && b == 168 { return true } // 192.168.0.0/16 RFC1918
      if a == 172 && (16...31).contains(b) { return true } // 172.16.0.0/12 RFC1918
      if a == 169 && b == 254 { return true } // 169.254.0.0/16 link-local
      if a == 100 && (64...127).contains(b) { return true } // 100.64.0.0/10 Tailscale / CGNAT
    }
    if host.hasPrefix("fe80:") { return true }
    if host.count >= 5,
       host.hasPrefix("fc") || host.hasPrefix("fd") {
      let idx4 = host.index(host.startIndex, offsetBy: 4)
      if host[idx4] == ":" {
        let hexPrefix = host[host.startIndex..<idx4]
        if hexPrefix.allSatisfy({ $0.isHexDigit }) {
          return true
        }
      }
    }
    return false
  }

  private func promoteWorkingBaseUrl(_ workingUrl: String) {
    guard let cleanWorking = normalizeBaseUrl(workingUrl) else { return }
    let currentPrimary = normalizeBaseUrl(defaults.string(forKey: kBaseUrl) ?? "")
    if currentPrimary == cleanWorking { return }
    var nextBackups: [String] = []
    if let currentPrimary {
      nextBackups.append(currentPrimary)
    }
    nextBackups.append(contentsOf: defaults.stringArray(forKey: kBackupUrls) ?? [])
    defaults.set(cleanWorking, forKey: kBaseUrl)
    defaults.set(deduplicateUrls(nextBackups, excluding: cleanWorking), forKey: kBackupUrls)
  }

  func currentConnection() -> (urls: [String], token: String)? {
    guard let token = PsyberPerceptionKeychain.loadToken(),
          !token.isEmpty else {
      return nil
    }
    var rawCandidates: [String] = []
    if let primary = defaults.string(forKey: kBaseUrl) {
      rawCandidates.append(primary)
    }
    rawCandidates.append(contentsOf: defaults.stringArray(forKey: kBackupUrls) ?? [])
    let urls = deduplicateUrls(rawCandidates, excluding: nil, limit: 9)
    guard !urls.isEmpty else { return nil }
    return (urls, token)
  }

  private func authorizationStatusString() -> String {
    let st = locationManager.authorizationStatus
    switch st {
    case .authorizedAlways:
      return "always"
    case .authorizedWhenInUse:
      return "whenInUse"
    case .denied, .restricted:
      return "denied"
    case .notDetermined:
      return "notDetermined"
    @unknown default:
      return "notDetermined"
    }
  }

  private func loadGeofences() -> [PsyberLocalGeofence] {
    guard let data = defaults.data(forKey: kGeofences),
          let list = try? JSONDecoder().decode([PsyberLocalGeofence].self, from: data) else {
      return []
    }
    return list
  }

  private func saveGeofences(_ list: [PsyberLocalGeofence]) {
    if let data = try? JSONEncoder().encode(list) {
      defaults.set(data, forKey: kGeofences)
    }
  }

  /// 返回给 Flutter UI 的围栏状态：绝不暴露裸经纬度，仅展示语义标签与半径。
  private func buildGeofenceStatePayload() -> [String: Any] {
    let fences = loadGeofences().map { f -> [String: Any] in
      [
        "id": f.id,
        "value": f.value,
        "label": f.label,
        "radiusMeters": Int(f.radiusMeters.rounded()),
      ]
    }
    return [
      "authorization": authorizationStatusString(),
      "monitoringSupported": CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self),
      "geofences": fences,
    ]
  }

  /// 增量同步系统地理围栏与低功耗跨城定位监听：只拆装变更或已删围栏，避免每次保存设置反复注销重建。
  private func reconcileMonitoredRegions() {
    let placeEnabled = defaults.bool(forKey: kPlaceEnabled)
    let ambientEnabled = defaults.bool(forKey: kAmbientEnabled)
    let hasConn = currentConnection() != nil
    let auth = locationManager.authorizationStatus
    let hasLocationAuth = auth == .authorizedAlways || auth == .authorizedWhenInUse

    // 开启环境感知且已授权定位时，启用低功耗 SignificantLocationChanges 监听跨城/出差换时区
    if CLLocationManager.significantLocationChangeMonitoringAvailable() {
      if ambientEnabled && hasConn && hasLocationAuth {
        locationManager.startMonitoringSignificantLocationChanges()
      } else {
        locationManager.stopMonitoringSignificantLocationChanges()
      }
    }

    guard CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self) else { return }
    let canMonitor = placeEnabled && hasConn && hasLocationAuth

    var desiredById: [String: PsyberLocalGeofence] = [:]
    if canMonitor {
      // iOS 单 App 最多托管 20 个区域，限制最多 8 个语义地点避免越界
      for fence in loadGeofences().prefix(maxGeofenceCount) {
        desiredById[fence.id] = fence
      }
    }

    var unchangedIds = Set<String>()
    for region in locationManager.monitoredRegions where region.identifier.hasPrefix("psyber.place.") {
      if let desired = desiredById[region.identifier],
         let circular = region as? CLCircularRegion {
        let clampedRadius = min(max(80.0, desired.radiusMeters), locationManager.maximumRegionMonitoringDistance)
        let sameCenter = abs(circular.center.latitude - desired.latitude) < 1e-6
          && abs(circular.center.longitude - desired.longitude) < 1e-6
        let sameRadius = abs(circular.radius - clampedRadius) < 0.5
        if sameCenter && sameRadius {
          unchangedIds.insert(region.identifier)
          continue
        }
      }
      locationManager.stopMonitoring(for: region)
    }

    for (id, fence) in desiredById where !unchangedIds.contains(id) {
      let center = CLLocationCoordinate2D(latitude: fence.latitude, longitude: fence.longitude)
      let clampedRadius = min(max(80.0, fence.radiusMeters), locationManager.maximumRegionMonitoringDistance)
      let region = CLCircularRegion(center: center, radius: clampedRadius, identifier: fence.id)
      region.notifyOnEntry = true
      region.notifyOnExit = true
      locationManager.startMonitoring(for: region)
    }
  }

  private func completePendingMark(_ payload: [String: Any]) {
    pendingMarkTimeoutWork?.cancel()
    pendingMarkTimeoutWork = nil
    pendingAuthContinuation = nil
    guard let pending = pendingMarkRequest else { return }
    pendingMarkRequest = nil
    pending.result(payload)
  }

  private func markCurrentPlace(
    value: String,
    label: String,
    radiusMeters: Double,
    result: @escaping FlutterResult
  ) {
    guard CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self) else {
      result(["ok": false, "error": "当前设备不支持系统地理围栏"])
      return
    }
    let normalizedVal = value.lowercased().replacingOccurrences(of: " ", with: "_")
    let regionId = "psyber.place.\(normalizedVal)"
    let existing = loadGeofences()
    if !existing.contains(where: { $0.id == regionId }) && existing.count >= maxGeofenceCount {
      result([
        "ok": false,
        "error": "最多支持 \(maxGeofenceCount) 个本地地理围栏，请先删除不常用的地点",
        "state": buildGeofenceStatePayload(),
      ])
      return
    }

    let auth = locationManager.authorizationStatus
    if auth == .denied || auth == .restricted {
      result([
        "ok": false,
        "error": "定位权限已被关闭，请在 iPhone「设置 → 隐私与安全性 → 定位服务 → Psyber」中允许定位",
        "state": buildGeofenceStatePayload(),
      ])
      return
    }
    if pendingMarkRequest != nil {
      result(["ok": false, "error": "正在获取当前位置，请稍候"])
      return
    }
    pendingMarkRequest = (value: value, label: label, radiusMeters: radiusMeters, result: result)

    // 15 秒超时兜底，防止室内/弱 GPS 或权限弹窗异常时按钮永久卡死
    let timeoutWork = DispatchWorkItem { [weak self] in
      guard let self, self.pendingMarkRequest != nil else { return }
      self.completePendingMark([
        "ok": false,
        "error": "获取当前位置超时，请确认已允许定位或在信号较好处重试",
        "state": self.buildGeofenceStatePayload(),
      ])
    }
    pendingMarkTimeoutWork = timeoutWork
    DispatchQueue.main.asyncAfter(deadline: .now() + 15.0, execute: timeoutWork)

    if auth == .notDetermined {
      pendingAuthContinuation = { [weak self] in
        self?.locationManager.requestLocation()
      }
      locationManager.requestAlwaysAuthorization()
      return
    }
    if auth == .authorizedWhenInUse {
      // 温和升级到始终允许，以便关闭 App 后仍能收到系统围栏唤醒
      locationManager.requestAlwaysAuthorization()
    }
    locationManager.requestLocation()
  }

  private func removeGeofence(id: String) {
    guard !id.isEmpty else { return }
    let next = loadGeofences().filter { $0.id != id }
    saveGeofences(next)
    reconcileMonitoredRegions()
  }

  // MARK: CLLocationManagerDelegate

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    let auth = manager.authorizationStatus
    if auth == .authorizedAlways || auth == .authorizedWhenInUse {
      reconcileMonitoredRegions()
      if let cont = pendingAuthContinuation {
        pendingAuthContinuation = nil
        cont()
      }
    } else if auth == .denied || auth == .restricted {
      completePendingMark([
        "ok": false,
        "error": "未获得定位权限，无法标记本地地理围栏",
        "state": buildGeofenceStatePayload(),
      ])
    }
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard let loc = locations.last else {
      if pendingMarkRequest != nil {
        completePendingMark(["ok": false, "error": "暂未能获取当前位置，请稍后再试"])
      }
      return
    }

    // 无论来自跨城 SignificantLocationChanges 还是前台刷新，都在本地反解地理时区（经纬度绝不离机）
    if defaults.bool(forKey: kAmbientEnabled) {
      reverseGeocodeAndMaybeReportTimeZone(location: loc, force: false)
    } else if !pendingTimezoneCallbacks.isEmpty {
      reverseGeocodeTimeZone(location: loc, completion: nil)
    }

    guard let pending = pendingMarkRequest else { return }
    let normalizedVal = pending.value.lowercased().replacingOccurrences(of: " ", with: "_")
    let regionId = "psyber.place.\(normalizedVal)"
    var list = loadGeofences().filter { $0.id != regionId }
    if list.count >= maxGeofenceCount {
      completePendingMark([
        "ok": false,
        "error": "最多支持 \(maxGeofenceCount) 个本地地理围栏，请先删除不常用的地点",
        "state": buildGeofenceStatePayload(),
      ])
      return
    }
    list.append(
      PsyberLocalGeofence(
        id: regionId,
        value: normalizedVal,
        label: pending.label,
        latitude: loc.coordinate.latitude,
        longitude: loc.coordinate.longitude,
        radiusMeters: pending.radiusMeters
      )
    )
    saveGeofences(list)
    reconcileMonitoredRegions()

    // 标记成功后顺手用纯语义标签上报一次到达（绝不发送经纬度）
    if defaults.bool(forKey: kPlaceEnabled) {
      sendNativeReport(payload: [
        "sensor": "place",
        "value": normalizedVal,
        "label": pending.label,
        "source": "ios_geofence",
      ])
    }

    completePendingMark([
      "ok": true,
      "state": buildGeofenceStatePayload(),
    ])
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    flushPendingTimezoneCallbacks(defaults.string(forKey: kLastLocationTimezone))
    guard pendingMarkRequest != nil else { return }
    completePendingMark([
      "ok": false,
      "error": "定位失败：\(error.localizedDescription)",
      "state": buildGeofenceStatePayload(),
    ])
  }

  func locationManager(_ manager: CLLocationManager, didEnterRegion region: CLRegion) {
    guard defaults.bool(forKey: kPlaceEnabled),
          let fence = loadGeofences().first(where: { $0.id == region.identifier }) else {
      return
    }
    sendNativeReport(payload: [
      "sensor": "place",
      "value": fence.value,
      "label": fence.label,
      "source": "ios_geofence",
    ])
    maybeReportTimezoneOnWake()
  }

  func locationManager(_ manager: CLLocationManager, didExitRegion region: CLRegion) {
    guard defaults.bool(forKey: kPlaceEnabled),
          loadGeofences().contains(where: { $0.id == region.identifier }) else {
      return
    }
    sendNativeReport(payload: [
      "sensor": "place",
      "value": "out",
      "label": "外出",
      "source": "ios_geofence",
    ])
    maybeReportTimezoneOnWake()
  }

  /// 在本机通过 CoreLocation + CLGeocoder 反解当前物理位置的 IANA 时区（不读系统手动时区，坐标不离机）。
  private func resolveLocationTimeZone(forceRefresh: Bool, completion: @escaping (String?) -> Void) {
    let auth = locationManager.authorizationStatus
    guard auth == .authorizedAlways || auth == .authorizedWhenInUse else {
      completion(nil)
      return
    }
    let cached = defaults.string(forKey: kLastLocationTimezone)
    if !forceRefresh,
       let cached, !cached.isEmpty,
       let lastAt = lastGeocodeAt,
       Date().timeIntervalSince(lastAt) < 1800 {
      completion(cached)
      return
    }
    if let loc = locationManager.location,
       abs(loc.timestamp.timeIntervalSinceNow) < 1800 {
      reverseGeocodeTimeZone(location: loc, completion: completion)
      return
    }
    pendingTimezoneCallbacks.append(completion)
    if pendingTimezoneCallbacks.count == 1 {
      locationManager.requestLocation()
      DispatchQueue.main.asyncAfter(deadline: .now() + 8.0) { [weak self] in
        guard let self else { return }
        self.flushPendingTimezoneCallbacks(self.defaults.string(forKey: self.kLastLocationTimezone))
      }
    }
  }

  private func flushPendingTimezoneCallbacks(_ tz: String?) {
    guard !pendingTimezoneCallbacks.isEmpty else { return }
    let cbs = pendingTimezoneCallbacks
    pendingTimezoneCallbacks.removeAll()
    cbs.forEach { $0(tz) }
  }

  private func reverseGeocodeTimeZone(location: CLLocation, completion: ((String?) -> Void)?) {
    if isGeocodingTimezone {
      if let completion { pendingTimezoneCallbacks.append(completion) }
      return
    }
    if let lastLoc = lastGeocodedLocation,
       let lastAt = lastGeocodeAt,
       let cached = defaults.string(forKey: kLastLocationTimezone),
       !cached.isEmpty,
       location.distance(from: lastLoc) < 20_000,
       Date().timeIntervalSince(lastAt) < 1800 {
      completion?(cached)
      flushPendingTimezoneCallbacks(cached)
      return
    }
    isGeocodingTimezone = true
    if let completion { pendingTimezoneCallbacks.append(completion) }
    geocoder.reverseGeocodeLocation(location) { [weak self] placemarks, _ in
      DispatchQueue.main.async {
        guard let self else { return }
        self.isGeocodingTimezone = false
        let resolvedTz = placemarks?.first?.timeZone?.identifier
        if let resolvedTz, !resolvedTz.isEmpty {
          self.lastGeocodeAt = Date()
          self.lastGeocodedLocation = location
          self.defaults.set(resolvedTz, forKey: self.kLastLocationTimezone)
        }
        let finalTz = (resolvedTz?.isEmpty == false) ? resolvedTz : self.defaults.string(forKey: self.kLastLocationTimezone)
        self.flushPendingTimezoneCallbacks(finalTz)
      }
    }
  }

  private func reverseGeocodeAndMaybeReportTimeZone(location: CLLocation, force: Bool) {
    if !force,
       let lastLoc = lastGeocodedLocation,
       let lastAt = lastGeocodeAt,
       location.distance(from: lastLoc) < 20_000,
       Date().timeIntervalSince(lastAt) < 1800 {
      flushPendingTimezoneCallbacks(defaults.string(forKey: kLastLocationTimezone))
      return
    }
    reverseGeocodeTimeZone(location: location) { [weak self] tz in
      guard let self, let tz, !tz.isEmpty else { return }
      if self.defaults.string(forKey: self.kLastTimezone) == tz { return }
      self.sendNativeReport(payload: [
        "sensor": "timezone",
        "value": tz,
        "source": "ios_location",
      ]) { [weak self] ok, _ in
        guard ok, let self else { return }
        self.defaults.set(tz, forKey: self.kLastTimezone)
      }
    }
  }

  private func maybeReportTimezoneOnWake() {
    guard defaults.bool(forKey: kAmbientEnabled) else { return }
    resolveLocationTimeZone(forceRefresh: false) { [weak self] tz in
      guard let self, let tz, !tz.isEmpty else { return }
      if self.defaults.string(forKey: self.kLastTimezone) == tz { return }
      self.sendNativeReport(payload: [
        "sensor": "timezone",
        "value": tz,
        "source": "ios_location",
      ]) { [weak self] ok, _ in
        guard ok, let self else { return }
        self.defaults.set(tz, forKey: self.kLastTimezone)
      }
    }
  }

  func sendNativeReport(
    payload: [String: Any],
    useBackgroundTask: Bool = true,
    completion: ((Bool, String?) -> Void)? = nil
  ) {
    guard let conn = currentConnection() else {
      completion?(false, "请先打开 Psyber 完成设备配对")
      return
    }
    guard let body = try? JSONSerialization.data(withJSONObject: payload) else {
      completion?(false, "上报数据编码失败")
      return
    }

    let startRequest: (@escaping () -> Void) -> Void = { [weak self] onFinish in
      guard let self else {
        onFinish()
        completion?(false, "原生服务不可用")
        return
      }
      self.attemptNativeReport(
        urls: conn.urls,
        index: 0,
        token: conn.token,
        body: body,
        lastError: nil,
        onFinish: onFinish,
        completion: completion
      )
    }

    guard useBackgroundTask else {
      startRequest {}
      return
    }

    // UIApplication.beginBackgroundTask / endBackgroundTask 统一在主线程单次收口，避免跨线程数据竞争
    let taskLock = NSLock()
    var bgTask: UIBackgroundTaskIdentifier = .invalid
    let endBgTaskOnce: () -> Void = {
      taskLock.lock()
      let id = bgTask
      bgTask = .invalid
      taskLock.unlock()
      guard id != .invalid else { return }
      DispatchQueue.main.async {
        UIApplication.shared.endBackgroundTask(id)
      }
    }

    let beginAndRun = {
      let id = UIApplication.shared.beginBackgroundTask(withName: "psyber.perception.report") {
        endBgTaskOnce()
      }
      taskLock.lock()
      bgTask = id
      taskLock.unlock()
      startRequest(endBgTaskOnce)
    }

    if Thread.isMainThread {
      beginAndRun()
    } else {
      DispatchQueue.main.async(execute: beginAndRun)
    }
  }

  /// 按序尝试主地址与备选地址（如在家局域网 IP ↔ 出门 Tailscale 100.x）：
  /// - 串行尝试防双发重复上报；
  /// - 仅在网络不可达/超时/代理 502-504 时回退下一地址，服务端明确业务 4xx 立刻透出人话错误；
  /// - 备选地址成功时将其提为首选，下次同网络环境可毫秒级直达。
  private func attemptNativeReport(
    urls: [String],
    index: Int,
    token: String,
    body: Data,
    lastError: String?,
    onFinish: @escaping () -> Void,
    completion: ((Bool, String?) -> Void)?
  ) {
    guard index < urls.count else {
      onFinish()
      completion?(false, lastError ?? "无法连接 Psyber 服务端，请检查网络")
      return
    }
    let candidate = urls[index]
    guard let url = URL(string: "\(candidate)/api/v1/perception/report") else {
      attemptNativeReport(
        urls: urls,
        index: index + 1,
        token: token,
        body: body,
        lastError: lastError ?? "服务端地址无效",
        onFinish: onFinish,
        completion: completion
      )
      return
    }

    var req = URLRequest(url: url)
    req.httpMethod = "POST"
    req.timeoutInterval = urls.count > 1 ? 3.5 : 8.0
    req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = body

    let session = isDirectLocalOrLanHost(url.host ?? "") ? directLocalSession : URLSession.shared
    session.dataTask(with: req) { [weak self] data, response, error in
      guard let self else {
        onFinish()
        completion?(false, error?.localizedDescription ?? "请求中断")
        return
      }
      if let error {
        let msg = error.localizedDescription
        if index + 1 < urls.count {
          self.attemptNativeReport(
            urls: urls,
            index: index + 1,
            token: token,
            body: body,
            lastError: msg,
            onFinish: onFinish,
            completion: completion
          )
          return
        }
        onFinish()
        completion?(false, msg)
        return
      }

      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      if (200..<300).contains(code) {
        if index > 0 {
          self.promoteWorkingBaseUrl(candidate)
        }
        onFinish()
        completion?(true, nil)
        return
      }

      // 优先透出服务端返回的人话错误原因（如“手机专注态感知未开启”），说明已直达服务端，不再白试备选地址
      if let data,
         let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let errObj = obj["error"] as? [String: Any],
         let msg = errObj["message"] as? String,
         !msg.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        onFinish()
        completion?(false, msg)
        return
      }

      let statusMsg = "服务端返回状态码 \(code)"
      if (code == 502 || code == 503 || code == 504) && index + 1 < urls.count {
        self.attemptNativeReport(
          urls: urls,
          index: index + 1,
          token: token,
          body: body,
          lastError: statusMsg,
          onFinish: onFinish,
          completion: completion
        )
        return
      }
      onFinish()
      completion?(false, statusMsg)
    }.resume()
  }
}

#if canImport(AppIntents)
@available(iOS 16.0, *)
enum PsyberQuickStatusEnum: String, AppEnum {
  case focusWork
  case focusDriving
  case focusSleep
  case focusPersonal
  case focusDnd
  case focusOff
  case wokeUp
  case bedtimeReady
  case lowBattery
  case placeHome
  case placeWork
  case placeOut

  static var typeDisplayRepresentation: TypeDisplayRepresentation {
    TypeDisplayRepresentation(name: "Psyber 状态")
  }

  static var caseDisplayRepresentations: [PsyberQuickStatusEnum: DisplayRepresentation] {
    [
      .focusWork: DisplayRepresentation(title: "开启工作专注"),
      .focusDriving: DisplayRepresentation(title: "开启驾驶专注"),
      .focusSleep: DisplayRepresentation(title: "开启睡眠专注"),
      .focusPersonal: DisplayRepresentation(title: "开启个人专注"),
      .focusDnd: DisplayRepresentation(title: "开启勿扰"),
      .focusOff: DisplayRepresentation(title: "结束专注模式"),
      .wokeUp: DisplayRepresentation(title: "刚起床（闹钟停）"),
      .bedtimeReady: DisplayRepresentation(title: "准备休息（睡前插电）"),
      .lowBattery: DisplayRepresentation(title: "手机电量偏低"),
      .placeHome: DisplayRepresentation(title: "到家了"),
      .placeWork: DisplayRepresentation(title: "到公司了"),
      .placeOut: DisplayRepresentation(title: "外出了"),
    ]
  }

  func toReportPayload(customLabel: String?) -> [String: Any] {
    let trimmed = customLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
    let optLabel = (trimmed?.isEmpty == false) ? trimmed : nil
    switch self {
    case .focusWork:
      return ["sensor": "phone", "value": "work", "source": "app_intent"]
    case .focusDriving:
      return ["sensor": "phone", "value": "driving", "source": "app_intent"]
    case .focusSleep:
      return ["sensor": "phone", "value": "sleep", "source": "app_intent"]
    case .focusPersonal:
      return ["sensor": "phone", "value": "personal", "source": "app_intent"]
    case .focusDnd:
      return ["sensor": "phone", "value": "dnd", "source": "app_intent"]
    case .focusOff:
      return ["sensor": "phone", "value": "off", "source": "app_intent"]
    case .wokeUp:
      return ["sensor": "routine", "value": "woke_up", "source": "app_intent"]
    case .bedtimeReady:
      return ["sensor": "routine", "value": "bedtime_ready", "source": "app_intent"]
    case .lowBattery:
      return ["sensor": "routine", "value": "low_battery", "source": "app_intent"]
    case .placeHome:
      var d: [String: Any] = ["sensor": "place", "value": "home", "source": "app_intent"]
      if let optLabel { d["label"] = optLabel }
      return d
    case .placeWork:
      var d: [String: Any] = ["sensor": "place", "value": "work", "source": "app_intent"]
      if let optLabel { d["label"] = optLabel }
      return d
    case .placeOut:
      var d: [String: Any] = ["sensor": "place", "value": "out", "source": "app_intent"]
      if let optLabel { d["label"] = optLabel }
      return d
    }
  }
}

/// iOS 16+ 原生快捷指令动作：直接复用已配对凭据静默上报状态，无需手写 URL、Header 或 JSON。
@available(iOS 16.0, *)
struct ReportPsyberStatusIntent: AppIntent {
  static var title: LocalizedStringResource = "向 Psyber 汇报状态"
  static var description = IntentDescription("复用 Psyber 已配对连接，静默上报专注模式、起床/睡前节律或语义地点。")
  static var openAppWhenRun: Bool = false

  @Parameter(title: "状态")
  var status: PsyberQuickStatusEnum

  @Parameter(title: "自定义地点标签（可选）")
  var customLabel: String?

  func perform() async throws -> some IntentResult & ProvidesDialog {
    let payload = status.toReportPayload(customLabel: customLabel)
    let outcome: (Bool, String?) = await withCheckedContinuation { continuation in
      PsyberIosPerceptionManager.shared.sendNativeReport(
        payload: payload,
        useBackgroundTask: false
      ) { ok, err in
        continuation.resume(returning: (ok, err))
      }
    }
    if outcome.0 {
      return .result(dialog: "已向 Psyber 汇报状态")
    }
    return .result(dialog: "汇报未成功：\(outcome.1 ?? "请检查网络连接与感知开关")")
  }
}

@available(iOS 16.0, *)
struct PsyberShortcutsProvider: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: ReportPsyberStatusIntent(),
      phrases: [
        "向 \(.applicationName) 汇报状态",
        "告诉 \(.applicationName) 我现在的状态",
      ],
      shortTitle: "汇报状态",
      systemImageName: "sparkles"
    )
  }
}
#endif

final class PsyberMusicPlayerController {
  private let channel: FlutterMethodChannel
  private var player: AVPlayer?
  private var timeObserver: Any?
  private var endObserver: NSObjectProtocol?
  private var failObserver: NSObjectProtocol?
  private var interruptionObserver: NSObjectProtocol?
  private var routeChangeObserver: NSObjectProtocol?
  private var itemStatusObservation: NSKeyValueObservation?

  private var noiseEngine: AVAudioEngine?
  private var noiseNode: AVAudioSourceNode?
  private var currentNoiseTrack: String?
  private var remoteConfigured = false
  private var remoteTargetTokens: [(MPRemoteCommand, Any)] = []
  private var lastMeta: [String: Any] = [:]
  private var lastPublishedDuration: Double = 0
  private var playGeneration: Int = 0
  private var isPlaybackActive = false
  private var preferredRate: Float = 1.0
  private var preferredVolume: Float = 1.0
  private var artworkCache: [String: UIImage] = [:]
  private var artworkCacheOrder: [String] = []
  private var currentArtworkUrl: String?
  private var artworkTask: URLSessionDataTask?
  private let maxArtworkCacheEntries = 24
  private let maxArtworkBytes = 5 * 1024 * 1024

  init(channel: FlutterMethodChannel) {
    self.channel = channel
    registerAudioSessionObservers()
  }

  deinit {
    artworkTask?.cancel()
    artworkTask = nil
    teardownPlayer()
    stopNoiseEngine()
    if let obs = interruptionObserver {
      NotificationCenter.default.removeObserver(obs)
    }
    if let obs = routeChangeObserver {
      NotificationCenter.default.removeObserver(obs)
    }
    for (cmd, token) in remoteTargetTokens {
      cmd.removeTarget(token)
    }
    remoteTargetTokens.removeAll()
  }

  func pauseForExternalAudio() {
    guard isPlaybackActive else { return }
    pausePlayback()
  }

  private func registerAudioSessionObservers() {
    let nc = NotificationCenter.default
    interruptionObserver = nc.addObserver(
      forName: AVAudioSession.interruptionNotification,
      object: AVAudioSession.sharedInstance(),
      queue: .main
    ) { [weak self] note in
      guard let self,
            let rawType = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
            let type = AVAudioSession.InterruptionType(rawValue: rawType) else {
        return
      }
      switch type {
      case .began:
        if self.isPlaybackActive {
          self.pausePlayback()
        }
      case .ended:
        let rawOpts = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
        if AVAudioSession.InterruptionOptions(rawValue: rawOpts).contains(.shouldResume),
           self.player != nil || self.currentNoiseTrack != nil {
          self.resumePlayback()
        }
      @unknown default:
        break
      }
    }
    routeChangeObserver = nc.addObserver(
      forName: AVAudioSession.routeChangeNotification,
      object: AVAudioSession.sharedInstance(),
      queue: .main
    ) { [weak self] note in
      guard let self,
            let rawReason = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
            let reason = AVAudioSession.RouteChangeReason(rawValue: rawReason) else {
        return
      }
      if reason == .oldDeviceUnavailable && self.isPlaybackActive {
        self.pausePlayback()
      }
    }
  }

  func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    let args = call.arguments as? [String: Any] ?? [:]
    switch call.method {
    case "playTrack":
      guard let urlString = args["url"] as? String,
            let url = URL(string: urlString) else {
        result(FlutterError(code: "INVALID_ARGS", message: "missing track url", details: nil))
        return
      }
      let token = (args["token"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
      let title = (args["title"] as? String) ?? "未知曲目"
      let artist = (args["artist"] as? String) ?? "未知音乐人"
      let album = args["album"] as? String
      let coverUrl = (args["coverUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
      let positionSec = (args["positionSec"] as? NSNumber)?.doubleValue ?? 0
      let durationSec = (args["durationSec"] as? NSNumber)?.doubleValue ?? 0
      let isPodcast = (args["isPodcast"] as? Bool) ?? false
      let canLike = (args["canLike"] as? Bool) ?? false
      let isLiked = (args["isLiked"] as? Bool) ?? false
      playTrack(
        url: url,
        token: (token?.isEmpty == false) ? token : nil,
        title: title,
        artist: artist,
        album: album,
        coverUrl: (coverUrl?.isEmpty == false) ? coverUrl : nil,
        positionSec: positionSec,
        durationSec: durationSec,
        isPodcast: isPodcast,
        canLike: canLike,
        isLiked: isLiked
      )
      result(true)
    case "startNoise":
      let track = (args["track"] as? String) ?? "rain"
      startNoise(track: track)
      result(true)
    case "pause":
      pausePlayback()
      result(true)
    case "resume":
      resumePlayback()
      result(true)
    case "seek":
      let pos = (args["positionSec"] as? NSNumber)?.doubleValue ?? 0
      seekTo(positionSec: pos)
      result(true)
    case "setPlaybackRate":
      let rate = (args["rate"] as? NSNumber)?.doubleValue ?? 1.0
      setPlaybackRate(rate)
      result(true)
    case "setVolume":
      let vol = (args["volume"] as? NSNumber)?.doubleValue ?? 1.0
      setVolume(vol)
      result(true)
    case "seekBy":
      let delta = (args["deltaSec"] as? NSNumber)?.doubleValue ?? 0
      seekBy(deltaSec: delta)
      result(true)
    case "stop":
      stopAll()
      result(true)
    case "updateMetadata":
      let coverUrl = (args["coverUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
      updateNowPlaying(
        title: (args["title"] as? String) ?? (lastMeta[MPMediaItemPropertyTitle] as? String ?? "Psyber 唱片"),
        artist: (args["artist"] as? String) ?? (lastMeta[MPMediaItemPropertyArtist] as? String ?? ""),
        album: args["album"] as? String,
        coverUrl: (coverUrl?.isEmpty == false) ? coverUrl : nil,
        positionSec: (args["positionSec"] as? NSNumber)?.doubleValue ?? 0,
        durationSec: (args["durationSec"] as? NSNumber)?.doubleValue ?? 0,
        isPlaying: (args["isPlaying"] as? Bool) ?? false
      )
      result(true)
    case "updateLikeState":
      let canLike = (args["canLike"] as? Bool) ?? false
      let isLiked = (args["isLiked"] as? Bool) ?? false
      updateLikeCommandState(canLike: canLike, isLiked: isLiked)
      result(true)
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private func activatePlaybackSession() {
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playback, mode: .default)
    try? session.setActive(true)
    configureRemoteCommandsIfNeeded()
  }

  private func playTrack(
    url: URL,
    token: String?,
    title: String,
    artist: String,
    album: String?,
    coverUrl: String?,
    positionSec: Double,
    durationSec: Double,
    isPodcast: Bool = false,
    canLike: Bool = false,
    isLiked: Bool = false
  ) {
    activatePlaybackSession()
    updateRemoteCommandModes(
      isPodcast: isPodcast,
      isNoise: false,
      canLike: canLike,
      isLiked: isLiked
    )
    stopNoiseEngine()
    teardownPlayer()
    playGeneration += 1
    let gen = playGeneration
    isPlaybackActive = true
    lastPublishedDuration = durationSec

    let item: AVPlayerItem
    if let token {
      let asset = AVURLAsset(
        url: url,
        options: [
          "AVURLAssetHTTPHeaderFieldsKey": ["Authorization": "Bearer \(token)"]
        ]
      )
      item = AVPlayerItem(asset: asset)
    } else {
      item = AVPlayerItem(url: url)
    }

    let player = AVPlayer(playerItem: item)
    player.automaticallyWaitsToMinimizeStalling = true
    player.volume = preferredVolume
    self.player = player

    itemStatusObservation = item.observe(\.status, options: [.new]) { [weak self] observed, _ in
      guard observed.status == .failed else { return }
      let msg = observed.error?.localizedDescription ?? "音频加载失败"
      DispatchQueue.main.async { [weak self] in
        guard let self, self.playGeneration == gen else { return }
        self.isPlaybackActive = false
        self.emitEvent(["type": "error", "message": msg])
      }
    }

    endObserver = NotificationCenter.default.addObserver(
      forName: .AVPlayerItemDidPlayToEndTime,
      object: item,
      queue: .main
    ) { [weak self] _ in
      guard let self, self.playGeneration == gen else { return }
      self.emitEvent(["type": "ended"])
    }

    failObserver = NotificationCenter.default.addObserver(
      forName: .AVPlayerItemFailedToPlayToEndTime,
      object: item,
      queue: .main
    ) { [weak self] note in
      guard let self, self.playGeneration == gen else { return }
      self.isPlaybackActive = false
      let err = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? NSError
      self.emitEvent(["type": "error", "message": err?.localizedDescription ?? "音频播放中断"])
    }

    let interval = CMTime(seconds: 0.5, preferredTimescale: CMTimeScale(NSEC_PER_SEC))
    timeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self, weak player] time in
      guard let self, let player, let currentItem = player.currentItem else { return }
      let pos = max(0, CMTimeGetSeconds(time))
      let rawDur = CMTimeGetSeconds(currentItem.duration)
      let dur = rawDur.isFinite && rawDur > 0 ? rawDur : durationSec
      guard pos.isFinite else { return }
      self.emitEvent([
        "type": "progress",
        "positionSec": pos,
        "durationSec": dur.isFinite ? dur : 0,
      ])
      if dur.isFinite && dur > 0 && abs(dur - self.lastPublishedDuration) > 0.5 {
        self.lastPublishedDuration = dur
        self.refreshNowPlayingElapsed(positionSec: pos, durationSec: dur, isPlaying: player.rate > 0)
      }
    }

    if positionSec > 0.5 {
      let target = CMTime(seconds: positionSec, preferredTimescale: CMTimeScale(NSEC_PER_SEC))
      player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self, weak player] _ in
        DispatchQueue.main.async {
          guard let self, self.playGeneration == gen, self.isPlaybackActive else { return }
          player?.play()
          if self.preferredRate != 1.0 {
            player?.rate = self.preferredRate
          }
        }
      }
    } else {
      player.play()
      if preferredRate != 1.0 {
        player.rate = preferredRate
      }
    }

    updateNowPlaying(
      title: title,
      artist: artist,
      album: album,
      coverUrl: coverUrl,
      positionSec: positionSec,
      durationSec: durationSec,
      isPlaying: true
    )
    emitEvent(["type": "state", "isPlaying": true])
  }

  private func startNoise(track: String) {
    activatePlaybackSession()
    updateRemoteCommandModes(isPodcast: false, isNoise: true, canLike: false, isLiked: false)
    teardownPlayer()
    stopNoiseEngine()
    playGeneration += 1
    isPlaybackActive = true
    currentNoiseTrack = track

    let engine = AVAudioEngine()
    let sampleRate: Double = 44100.0
    guard let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 2) else {
      return
    }

    var b0L: Float = 0, b1L: Float = 0, b2L: Float = 0
    var b0R: Float = 0, b1R: Float = 0, b2R: Float = 0
    var lpL: Float = 0, lpR: Float = 0
    var phase: Double = 0
    var dropEnv: Float = 0
    var seed: UInt64 = 0x5EED_CAFE_1234

    func nextRand() -> Float {
      seed = seed &* 6364136223846793005 &+ 1442695040888963407
      let bits = UInt32((seed >> 33) & 0x7FFF_FFFF)
      return (Float(bits) / Float(0x3FFF_FFFF)) - 1.0
    }

    let sourceNode = AVAudioSourceNode(format: format) { _, _, frameCount, audioBufferList -> OSStatus in
      let ablPointer = UnsafeMutableAudioBufferListPointer(audioBufferList)
      guard ablPointer.count >= 2,
            let leftBuf = ablPointer[0].mData?.assumingMemoryBound(to: Float.self),
            let rightBuf = ablPointer[1].mData?.assumingMemoryBound(to: Float.self) else {
        return noErr
      }

      for i in 0..<Int(frameCount) {
        let wL = nextRand()
        let wR = nextRand()

        // 三阶近似粉红噪声滤波器
        b0L = 0.99765 * b0L + wL * 0.0990460
        b1L = 0.96300 * b1L + wL * 0.2965164
        b2L = 0.57000 * b2L + wL * 1.0526913
        let pinkL = (b0L + b1L + b2L + wL * 0.1848) * 0.08

        b0R = 0.99765 * b0R + wR * 0.0990460
        b1R = 0.96300 * b1R + wR * 0.2965164
        b2R = 0.57000 * b2R + wR * 1.0526913
        let pinkR = (b0R + b1R + b2R + wR * 0.1848) * 0.08

        phase += 1.0 / sampleRate
        var outL: Float
        var outR: Float

        switch track {
        case "breeze":
          let swell = Float(0.55 + 0.45 * sin(phase * 2.0 * Double.pi * 0.11))
          lpL = lpL * 0.96 + pinkL * 0.04
          lpR = lpR * 0.96 + pinkR * 0.04
          outL = lpL * 1.6 * swell
          outR = lpR * 1.6 * swell
        case "coffee":
          lpL = lpL * 0.92 + pinkL * 0.08
          lpR = lpR * 0.92 + pinkR * 0.08
          let murmur = Float(0.85 + 0.15 * sin(phase * 2.0 * Double.pi * 0.37))
          outL = (lpL * 1.25 + pinkL * 0.22) * murmur
          outR = (lpR * 1.25 + pinkR * 0.22) * murmur
        default: // "rain"
          if dropEnv < 0.002 && nextRand() > 0.997 {
            dropEnv = 0.12
          }
          dropEnv *= 0.995
          lpL = lpL * 0.85 + pinkL * 0.15
          lpR = lpR * 0.85 + pinkR * 0.15
          outL = lpL * 0.95 + wL * dropEnv * 0.08
          outR = lpR * 0.95 + wR * dropEnv * 0.08
        }

        leftBuf[i] = max(-0.85, min(0.85, outL))
        rightBuf[i] = max(-0.85, min(0.85, outR))
      }
      return noErr
    }

    engine.attach(sourceNode)
    engine.connect(sourceNode, to: engine.mainMixerNode, format: format)
    engine.mainMixerNode.outputVolume = 0.65 * preferredVolume
    do {
      try engine.start()
      self.noiseEngine = engine
      self.noiseNode = sourceNode
      let label: String
      switch track {
      case "breeze": label = "环境白噪音 · 微风"
      case "coffee": label = "环境白噪音 · 咖啡馆"
      default: label = "环境白噪音 · 雨声"
      }
      updateNowPlaying(
        title: label,
        artist: "Psyber 伴生声景",
        album: nil,
        positionSec: 0,
        durationSec: 0,
        isPlaying: true
      )
      emitEvent(["type": "state", "isPlaying": true])
    } catch {
      emitEvent(["type": "error", "message": error.localizedDescription])
    }
  }

  private func pausePlayback() {
    isPlaybackActive = false
    player?.pause()
    noiseEngine?.pause()
    updateNowPlayingPlaying(false)
    emitEvent(["type": "state", "isPlaying": false])
  }

  private func resumePlayback() {
    activatePlaybackSession()
    if let player {
      isPlaybackActive = true
      player.play()
      if preferredRate != 1.0 {
        player.rate = preferredRate
      }
      updateNowPlayingPlaying(true)
      emitEvent(["type": "state", "isPlaying": true])
      return
    }
    if let engine = noiseEngine {
      isPlaybackActive = true
      try? engine.start()
      updateNowPlayingPlaying(true)
      emitEvent(["type": "state", "isPlaying": true])
    } else if let track = currentNoiseTrack {
      startNoise(track: track)
    }
  }

  private func seekTo(positionSec: Double) {
    guard let player else { return }
    let clamped = max(0, positionSec)
    let target = CMTime(seconds: clamped, preferredTimescale: CMTimeScale(NSEC_PER_SEC))
    player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
    refreshNowPlayingElapsed(positionSec: clamped, durationSec: lastPublishedDuration, isPlaying: isPlaybackActive)
  }

  private func setPlaybackRate(_ rate: Double) {
    let clamped = Float(min(2.5, max(0.5, rate)))
    preferredRate = clamped
    if let player, isPlaybackActive {
      player.rate = clamped
    }
    updateNowPlayingPlaying(isPlaybackActive)
  }

  private func setVolume(_ volume: Double) {
    let clamped = Float(min(1.0, max(0.0, volume)))
    preferredVolume = clamped
    player?.volume = clamped
    noiseEngine?.mainMixerNode.outputVolume = 0.65 * clamped
  }

  private func seekBy(deltaSec: Double) {
    guard let player else { return }
    let cur = CMTimeGetSeconds(player.currentTime())
    let base = cur.isFinite ? cur : 0
    let dur = CMTimeGetSeconds(player.currentItem?.duration ?? .invalid)
    var target = max(0, base + deltaSec)
    if dur.isFinite && dur > 0 {
      target = min(dur, target)
    }
    seekTo(positionSec: target)
  }

  private func stopAll() {
    playGeneration += 1
    isPlaybackActive = false
    artworkTask?.cancel()
    artworkTask = nil
    currentArtworkUrl = nil
    lastMeta = [:]
    teardownPlayer()
    stopNoiseEngine()
    currentNoiseTrack = nil
    updateRemoteCommandModes(isPodcast: false, isNoise: true, canLike: false, isLiked: false)
    MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    emitEvent(["type": "state", "isPlaying": false])
  }

  private func teardownPlayer() {
    if let obs = timeObserver, let p = player {
      p.removeTimeObserver(obs)
    }
    timeObserver = nil
    itemStatusObservation?.invalidate()
    itemStatusObservation = nil
    if let obs = endObserver {
      NotificationCenter.default.removeObserver(obs)
    }
    endObserver = nil
    if let obs = failObserver {
      NotificationCenter.default.removeObserver(obs)
    }
    failObserver = nil
    player?.pause()
    player?.replaceCurrentItem(with: nil)
    player = nil
  }

  private func stopNoiseEngine() {
    noiseEngine?.stop()
    if let node = noiseNode, let engine = noiseEngine {
      engine.detach(node)
    }
    noiseNode = nil
    noiseEngine = nil
  }

  private func configureRemoteCommandsIfNeeded() {
    guard !remoteConfigured else { return }
    remoteConfigured = true
    let center = MPRemoteCommandCenter.shared()
    center.playCommand.isEnabled = true
    remoteTargetTokens.append((center.playCommand, center.playCommand.addTarget { [weak self] _ in
      self?.emitEvent(["type": "remoteToggle", "desiredPlaying": true])
      return .success
    }))
    center.pauseCommand.isEnabled = true
    remoteTargetTokens.append((center.pauseCommand, center.pauseCommand.addTarget { [weak self] _ in
      self?.emitEvent(["type": "remoteToggle", "desiredPlaying": false])
      return .success
    }))
    center.togglePlayPauseCommand.isEnabled = true
    remoteTargetTokens.append((center.togglePlayPauseCommand, center.togglePlayPauseCommand.addTarget { [weak self] _ in
      self?.emitEvent(["type": "remoteToggle"])
      return .success
    }))
    center.nextTrackCommand.isEnabled = true
    remoteTargetTokens.append((center.nextTrackCommand, center.nextTrackCommand.addTarget { [weak self] _ in
      self?.emitEvent(["type": "remoteNext"])
      return .success
    }))
    center.previousTrackCommand.isEnabled = true
    remoteTargetTokens.append((center.previousTrackCommand, center.previousTrackCommand.addTarget { [weak self] _ in
      self?.emitEvent(["type": "remotePrev"])
      return .success
    }))
    center.changePlaybackPositionCommand.isEnabled = true
    remoteTargetTokens.append((center.changePlaybackPositionCommand, center.changePlaybackPositionCommand.addTarget { [weak self] event in
      guard let posEvent = event as? MPChangePlaybackPositionCommandEvent else {
        return .commandFailed
      }
      self?.emitEvent(["type": "remoteSeek", "positionSec": posEvent.positionTime])
      return .success
    }))
    center.skipBackwardCommand.isEnabled = false
    center.skipBackwardCommand.preferredIntervals = [15]
    remoteTargetTokens.append((center.skipBackwardCommand, center.skipBackwardCommand.addTarget { [weak self] event in
      let interval = (event as? MPSkipIntervalCommandEvent)?.interval ?? 15
      self?.emitEvent(["type": "remoteSkip", "deltaSec": -abs(interval)])
      return .success
    }))
    center.skipForwardCommand.isEnabled = false
    center.skipForwardCommand.preferredIntervals = [15]
    remoteTargetTokens.append((center.skipForwardCommand, center.skipForwardCommand.addTarget { [weak self] event in
      let interval = (event as? MPSkipIntervalCommandEvent)?.interval ?? 15
      self?.emitEvent(["type": "remoteSkip", "deltaSec": abs(interval)])
      return .success
    }))
    center.likeCommand.localizedTitle = "喜欢"
    center.likeCommand.localizedShortTitle = "喜欢"
    center.likeCommand.isEnabled = false
    center.likeCommand.isActive = false
    remoteTargetTokens.append((center.likeCommand, center.likeCommand.addTarget { [weak self] _ in
      self?.emitEvent(["type": "remoteLike"])
      return .success
    }))
  }

  private func updateRemoteCommandModes(
    isPodcast: Bool,
    isNoise: Bool,
    canLike: Bool,
    isLiked: Bool
  ) {
    let center = MPRemoteCommandCenter.shared()
    if isNoise {
      center.previousTrackCommand.isEnabled = false
      center.nextTrackCommand.isEnabled = false
      center.skipBackwardCommand.isEnabled = false
      center.skipForwardCommand.isEnabled = false
    } else if isPodcast {
      center.previousTrackCommand.isEnabled = false
      center.nextTrackCommand.isEnabled = false
      center.skipBackwardCommand.isEnabled = true
      center.skipForwardCommand.isEnabled = true
    } else {
      center.previousTrackCommand.isEnabled = true
      center.nextTrackCommand.isEnabled = true
      center.skipBackwardCommand.isEnabled = false
      center.skipForwardCommand.isEnabled = false
    }
    center.likeCommand.isEnabled = canLike
    center.likeCommand.isActive = canLike && isLiked
  }

  private func updateLikeCommandState(canLike: Bool, isLiked: Bool) {
    let center = MPRemoteCommandCenter.shared()
    center.likeCommand.isEnabled = canLike
    center.likeCommand.isActive = canLike && isLiked
  }

  private func updateNowPlaying(
    title: String,
    artist: String,
    album: String?,
    coverUrl: String? = nil,
    positionSec: Double,
    durationSec: Double,
    isPlaying: Bool
  ) {
    var info: [String: Any] = [
      MPMediaItemPropertyTitle: title,
      MPMediaItemPropertyArtist: artist,
      MPNowPlayingInfoPropertyElapsedPlaybackTime: max(0, positionSec),
      MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? Double(preferredRate) : 0.0,
    ]
    if let album, !album.isEmpty {
      info[MPMediaItemPropertyAlbumTitle] = album
    }
    if durationSec > 0 {
      info[MPMediaItemPropertyPlaybackDuration] = durationSec
    }
    if let coverUrl, let cached = artworkCache[coverUrl], cached.size.width > 0, cached.size.height > 0 {
      info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: cached.size) { _ in cached }
    }
    lastMeta = info
    MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    loadNowPlayingArtworkIfNeeded(coverUrl: coverUrl)
  }

  private func loadNowPlayingArtworkIfNeeded(coverUrl: String?) {
    let trimmed = coverUrl?.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let trimmed, !trimmed.isEmpty,
          let url = URL(string: trimmed),
          url.scheme?.lowercased() == "https" else {
      artworkTask?.cancel()
      artworkTask = nil
      currentArtworkUrl = nil
      return
    }
    if artworkCache[trimmed] != nil {
      artworkTask?.cancel()
      artworkTask = nil
      currentArtworkUrl = trimmed
      if let idx = artworkCacheOrder.firstIndex(of: trimmed) {
        artworkCacheOrder.remove(at: idx)
        artworkCacheOrder.append(trimmed)
      }
      return
    }
    if currentArtworkUrl == trimmed, artworkTask != nil {
      return
    }
    artworkTask?.cancel()
    currentArtworkUrl = trimmed
    let gen = playGeneration
    var request = URLRequest(url: url)
    request.timeoutInterval = 10
    let maxBytes = maxArtworkBytes
    let maxEntries = maxArtworkCacheEntries
    // 简化权衡：单张封面通过 10s 超时 + 状态码/光栅 MIME/5MB 校验兜底，未额外挂流式 Delegate
    let task = URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
      var decoded: UIImage?
      if error == nil,
         let http = response as? HTTPURLResponse,
         (200...299).contains(http.statusCode),
         let data, !data.isEmpty, data.count <= maxBytes {
        let contentType = (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
        let isRasterImage = contentType.isEmpty ||
          (contentType.hasPrefix("image/") && !contentType.hasPrefix("image/svg"))
        if isRasterImage,
           let image = UIImage(data: data),
           image.size.width > 0,
           image.size.height > 0 {
          decoded = image
        }
      }
      DispatchQueue.main.async { [weak self] in
        guard let self,
              self.playGeneration == gen,
              self.currentArtworkUrl == trimmed else { return }
        // 无论成功或失败都释放已完成任务句柄，避免单次失败永久阻塞后续重试
        self.artworkTask = nil
        guard let image = decoded, !self.lastMeta.isEmpty else { return }
        if self.artworkCache[trimmed] == nil {
          while self.artworkCache.count >= maxEntries, let oldest = self.artworkCacheOrder.first {
            self.artworkCacheOrder.removeFirst()
            if oldest != trimmed {
              self.artworkCache.removeValue(forKey: oldest)
            }
          }
        } else if let idx = self.artworkCacheOrder.firstIndex(of: trimmed) {
          self.artworkCacheOrder.remove(at: idx)
        }
        self.artworkCache[trimmed] = image
        self.artworkCacheOrder.append(trimmed)
        let artwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
        self.lastMeta[MPMediaItemPropertyArtwork] = artwork
        MPNowPlayingInfoCenter.default().nowPlayingInfo = self.lastMeta
      }
    }
    artworkTask = task
    task.resume()
  }

  private func refreshNowPlayingElapsed(positionSec: Double, durationSec: Double, isPlaying: Bool) {
    guard !lastMeta.isEmpty else { return }
    lastMeta[MPNowPlayingInfoPropertyElapsedPlaybackTime] = max(0, positionSec)
    if durationSec > 0 {
      lastMeta[MPMediaItemPropertyPlaybackDuration] = durationSec
    }
    lastMeta[MPNowPlayingInfoPropertyPlaybackRate] = isPlaying ? Double(preferredRate) : 0.0
    MPNowPlayingInfoCenter.default().nowPlayingInfo = lastMeta
  }

  private func updateNowPlayingPlaying(_ isPlaying: Bool) {
    guard !lastMeta.isEmpty else { return }
    if let player {
      let currentPos = CMTimeGetSeconds(player.currentTime())
      if currentPos.isFinite && currentPos >= 0 {
        lastMeta[MPNowPlayingInfoPropertyElapsedPlaybackTime] = currentPos
      }
    }
    lastMeta[MPNowPlayingInfoPropertyPlaybackRate] = isPlaying ? Double(preferredRate) : 0.0
    MPNowPlayingInfoCenter.default().nowPlayingInfo = lastMeta
  }

  private func emitEvent(_ payload: [String: Any]) {
    DispatchQueue.main.async { [weak self] in
      self?.channel.invokeMethod("onMusicEvent", arguments: payload)
    }
  }
}

// MARK: - Apple 原生离线翻译桥接（iOS 18+ Translation 框架，零第三方依赖）

private final class PsyberIosTranslationController {
  private var backendStorage: AnyObject?

  func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "isSupported":
      #if targetEnvironment(simulator)
      result(false)
      #elseif canImport(Translation)
      if #available(iOS 18.0, *) {
        result(true)
        return
      }
      result(false)
      #else
      result(false)
      #endif
    case "translate":
      guard let args = call.arguments as? [String: Any],
            let text = args["text"] as? String else {
        result(FlutterError(code: "INVALID_ARGS", message: "缺少待翻译文本", details: nil))
        return
      }
      let target = ((args["target"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines))
      let targetLocale = (target?.isEmpty == false) ? target! : "zh-Hans"
      #if targetEnvironment(simulator)
      result(FlutterError(code: "SIMULATOR_UNSUPPORTED", message: "苹果原生翻译需要在 iPhone/iPad 真机上使用", details: nil))
      #elseif canImport(Translation)
      if #available(iOS 18.0, *) {
        DispatchQueue.main.async { [weak self] in
          guard let self else {
            result(FlutterError(code: "CANCELLED", message: "翻译已取消", details: nil))
            return
          }
          let backend: PsyberIosTranslationBackend
          if let existing = self.backendStorage as? PsyberIosTranslationBackend {
            backend = existing
          } else {
            backend = PsyberIosTranslationBackend()
            self.backendStorage = backend
          }
          backend.translate(text: text, targetLocale: targetLocale, result: result)
        }
        return
      }
      result(FlutterError(code: "UNSUPPORTED_OS", message: "需要 iOS 18 及以上系统才支持苹果原生翻译", details: nil))
      #else
      result(FlutterError(code: "UNSUPPORTED_OS", message: "当前编译环境未包含 Apple Translation 框架", details: nil))
      #endif
    default:
      result(FlutterMethodNotImplemented)
    }
  }
}

#if canImport(Translation)
@available(iOS 18.0, *)
@MainActor
private final class PsyberIosTranslationCoordinator: ObservableObject {
  @Published var configuration: TranslationSession.Configuration?
  private var pendingText: String?
  private var pendingResult: FlutterResult?
  private var currentTargetId: String?

  func start(text: String, targetLocale: String, result: @escaping FlutterResult) {
    if let prev = pendingResult {
      pendingResult = nil
      pendingText = nil
      prev(FlutterError(code: "CANCELLED", message: "已发起新的翻译请求", details: nil))
    }
    pendingText = text
    pendingResult = result

    let targetLang = Locale.Language(identifier: targetLocale)
    if configuration != nil && currentTargetId == targetLocale {
      configuration?.invalidate()
    } else {
      currentTargetId = targetLocale
      configuration = TranslationSession.Configuration(source: nil, target: targetLang)
    }
  }

  func performTranslation(session: TranslationSession) async {
    guard let text = pendingText, let completion = pendingResult else { return }
    pendingText = nil
    pendingResult = nil

    let lines = text.components(separatedBy: "\n")
    var requests: [TranslationSession.Request] = []
    for (idx, line) in lines.enumerated() {
      if !line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        requests.append(TranslationSession.Request(sourceText: line, clientIdentifier: String(idx)))
      }
    }
    if requests.isEmpty {
      completion(text)
      return
    }

    do {
      let responses = try await session.translations(from: requests)
      var outputLines = lines
      for resp in responses {
        if let idStr = resp.clientIdentifier, let idx = Int(idStr), idx < outputLines.count {
          outputLines[idx] = resp.targetText
        }
      }
      completion(outputLines.joined(separator: "\n"))
    } catch is CancellationError {
      completion(FlutterError(code: "CANCELLED", message: "已取消翻译", details: nil))
    } catch {
      let nsErr = error as NSError
      let lower = nsErr.localizedDescription.lowercased()
      let code: String
      if lower.contains("cancel") {
        code = "CANCELLED"
      } else if lower.contains("same") || lower.contains("unsupported") || lower.contains("language") {
        code = "UNSUPPORTED_LANGUAGE"
      } else {
        code = "TRANSLATION_ERROR"
      }
      completion(FlutterError(code: code, message: nsErr.localizedDescription, details: nil))
    }
  }
}

@available(iOS 18.0, *)
private struct PsyberIosTranslationHostView: View {
  @ObservedObject var coordinator: PsyberIosTranslationCoordinator

  var body: some View {
    Color.clear
      .frame(width: 1, height: 1)
      .translationTask(coordinator.configuration) { session in
        await coordinator.performTranslation(session: session)
      }
  }
}

@available(iOS 18.0, *)
@MainActor
private final class PsyberIosTranslationBackend {
  private let coordinator = PsyberIosTranslationCoordinator()
  private var hostController: UIHostingController<PsyberIosTranslationHostView>?

  private func ensureMounted() {
    if let existing = hostController, existing.parent != nil, existing.view.window != nil {
      return
    }
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let keyWindow = scenes.flatMap { $0.windows }.first { $0.isKeyWindow } ?? scenes.flatMap { $0.windows }.first
    guard let rootVc = keyWindow?.rootViewController else { return }

    let hc = hostController ?? UIHostingController(rootView: PsyberIosTranslationHostView(coordinator: coordinator))
    hc.view.backgroundColor = .clear
    hc.view.isUserInteractionEnabled = false
    hc.view.frame = CGRect(x: 0, y: 0, width: 1, height: 1)
    hc.view.alpha = 0.01
    rootVc.addChild(hc)
    rootVc.view.addSubview(hc.view)
    hc.didMove(toParent: rootVc)
    hostController = hc
  }

  func translate(text: String, targetLocale: String, result: @escaping FlutterResult) {
    ensureMounted()
    coordinator.start(text: text, targetLocale: targetLocale, result: result)
  }
}
#endif

// MARK: - iOS 原生相册图片与短视频选择 + 本地视频抽帧（零第三方插件）

private final class PsyberIosMediaController: NSObject, PHPickerViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
  private let topViewControllerProvider: () -> UIViewController?
  private var pendingPickResult: FlutterResult?
  private var videoDownloadTask: URLSessionDownloadTask?
  private var videoPlayGeneration: Int = 0
  private var pendingVideoResult: FlutterResult?

  private func resolvePendingVideoResult(_ value: Any?) {
    guard let cb = pendingVideoResult else { return }
    pendingVideoResult = nil
    cb(value)
  }

  init(topViewControllerProvider: @escaping () -> UIViewController?) {
    self.topViewControllerProvider = topViewControllerProvider
    super.init()
    cleanupStaleTempVideos()
  }

  private func cleanupStaleTempVideos(olderThanSec: TimeInterval = 300) {
    DispatchQueue.global(qos: .utility).async {
      let fm = FileManager.default
      let tmpDir = fm.temporaryDirectory
      guard let urls = try? fm.contentsOfDirectory(
        at: tmpDir,
        includingPropertiesForKeys: [.contentModificationDateKey],
        options: [.skipsHiddenFiles]
      ) else { return }
      let cutoff = Date().addingTimeInterval(-olderThanSec)
      for url in urls where url.lastPathComponent.hasPrefix("psyber_video_") {
        let mtime = (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
        if mtime < cutoff {
          try? fm.removeItem(at: url)
        }
      }
    }
  }

  func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "pickMedia":
      cleanupStaleTempVideos()
      DispatchQueue.main.async { [weak self] in
        self?.presentMediaPicker(result: result)
      }
    case "extractVideoFrames":
      guard let args = call.arguments as? [String: Any],
            let path = args["path"] as? String,
            !path.isEmpty else {
        result(nil)
        return
      }
      let maxFrames = max(1, min(6, (args["maxFrames"] as? NSNumber)?.intValue ?? 4))
      let keepTempFile = (args["keepTempFile"] as? Bool) ?? false
      extractVideoFrames(path: path, maxFrames: maxFrames, keepTempFile: keepTempFile, result: result)
    case "compressVideo":
      guard let args = call.arguments as? [String: Any],
            let path = args["path"] as? String,
            !path.isEmpty else {
        result(nil)
        return
      }
      let targetMaxBytes = (args["targetMaxBytes"] as? NSNumber)?.intValue ?? (13 * 1024 * 1024)
      let maxDurationSec = (args["maxDurationSec"] as? NSNumber)?.doubleValue ?? 90.0
      compressVideo(path: path, targetMaxBytes: targetMaxBytes, maxDurationSec: maxDurationSec, result: result)
    case "playVideo":
      guard let args = call.arguments as? [String: Any],
            let urlStr = args["url"] as? String,
            let mediaHash = args["mediaHash"] as? String,
            !urlStr.isEmpty, !mediaHash.isEmpty else {
        result(false)
        return
      }
      let token = (args["token"] as? String) ?? ""
      let mimeType = (args["mimeType"] as? String) ?? "video/mp4"
      let bypassCache = (args["bypassCache"] as? Bool) ?? false
      playVideo(urlString: urlStr, token: token, mediaHash: mediaHash, mimeType: mimeType, bypassCache: bypassCache, result: result)
    case "saveMedia":
      guard let args = call.arguments as? [String: Any],
            let urlStr = args["url"] as? String,
            !urlStr.isEmpty else {
        result(["ok": false, "error": "缺少媒体地址"])
        return
      }
      let token = (args["token"] as? String) ?? ""
      let kind = (args["kind"] as? String) ?? "image"
      let filename = args["filename"] as? String
      let mimeType = args["mimeType"] as? String
      let mode = (args["mode"] as? String) ?? "auto"
      saveMedia(
        urlString: urlStr,
        token: token,
        kind: kind,
        suggestedFilename: filename,
        mimeType: mimeType,
        mode: mode,
        result: result
      )
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private func finishPick(_ value: Any?) {
    DispatchQueue.main.async { [weak self] in
      guard let self, let cb = self.pendingPickResult else { return }
      self.pendingPickResult = nil
      cb(value)
    }
  }

  private func presentMediaPicker(result: @escaping FlutterResult) {
    if pendingPickResult != nil {
      result(nil)
      return
    }
    guard let rootVc = topViewControllerProvider() else {
      result(nil)
      return
    }
    pendingPickResult = result
    var config = PHPickerConfiguration(photoLibrary: .shared())
    config.selectionLimit = 1
    config.filter = .any(of: [.images, .videos])
    config.preferredAssetRepresentationMode = .current
    let picker = PHPickerViewController(configuration: config)
    picker.delegate = self
    picker.presentationController?.delegate = self
    rootVc.present(picker, animated: true)
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finishPick(nil)
  }

  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    picker.dismiss(animated: true)
    guard let first = results.first else {
      finishPick(nil)
      return
    }
    let provider = first.itemProvider

    if provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier) {
      provider.loadFileRepresentation(forTypeIdentifier: UTType.movie.identifier) { [weak self] url, _ in
        guard let self, let srcUrl = url else {
          self?.finishPick(nil)
          return
        }
        let ext = srcUrl.pathExtension.isEmpty ? "mov" : srcUrl.pathExtension.lowercased()
        let baseName = provider.suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let filename = (baseName?.isEmpty == false) ? "\(baseName!).\(ext)" : "video.\(ext)"
        let dstUrl = FileManager.default.temporaryDirectory
          .appendingPathComponent("psyber_video_\(UUID().uuidString).\(ext)")
        do {
          if FileManager.default.fileExists(atPath: dstUrl.path) {
            try FileManager.default.removeItem(at: dstUrl)
          }
          try FileManager.default.copyItem(at: srcUrl, to: dstUrl)
          let mimeType = (ext == "mp4" || ext == "m4v") ? "video/mp4" : "video/quicktime"
          self.finishPick([
            "type": "video",
            "localPath": dstUrl.path,
            "filename": filename,
            "mimeType": mimeType,
          ])
        } catch {
          self.finishPick(nil)
        }
      }
      return
    }

    if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
      let suggestedBase = provider.suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines)
      let rawName = (suggestedBase?.isEmpty == false) ? suggestedBase! : "photo"
      provider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { [weak self] data, _ in
        guard let self else { return }
        if let data, !data.isEmpty {
          let (outData, outExt, outMime) = self.normalizeImageData(data)
          let filename = rawName.lowercased().hasSuffix(".\(outExt)") ? rawName : "\(rawName).\(outExt)"
          self.finishPick([
            "type": "image",
            "bytes": FlutterStandardTypedData(bytes: outData),
            "filename": filename,
            "mimeType": outMime,
          ])
          return
        }
        if provider.canLoadObject(ofClass: UIImage.self) {
          provider.loadObject(ofClass: UIImage.self) { [weak self] obj, _ in
            guard let self,
                  let img = obj as? UIImage,
                  let jpeg = img.jpegData(compressionQuality: 0.88) else {
              self?.finishPick(nil)
              return
            }
            self.finishPick([
              "type": "image",
              "bytes": FlutterStandardTypedData(bytes: jpeg),
              "filename": "\(rawName).jpg",
              "mimeType": "image/jpeg",
            ])
          }
        } else {
          self.finishPick(nil)
        }
      }
      return
    }

    finishPick(nil)
  }

  /// 保留常见 Web 图片格式原字节，将 HEIC/HEIF 等苹果专有格式转为 JPEG 以兼容后端与多模态模型。
  private func normalizeImageData(_ data: Data) -> (Data, String, String) {
    let bytes = [UInt8](data.prefix(12))
    if bytes.count >= 4, bytes[0] == 0x89, bytes[1] == 0x50, bytes[2] == 0x4E, bytes[3] == 0x47 {
      return (data, "png", "image/png")
    }
    if bytes.count >= 3, bytes[0] == 0xFF, bytes[1] == 0xD8, bytes[2] == 0xFF {
      return (data, "jpg", "image/jpeg")
    }
    if bytes.count >= 4, bytes[0] == 0x47, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x38 {
      return (data, "gif", "image/gif")
    }
    if bytes.count >= 12,
       bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
       bytes[8] == 0x57, bytes[9] == 0x45, bytes[10] == 0x42, bytes[11] == 0x50 {
      return (data, "webp", "image/webp")
    }
    if let img = UIImage(data: data), let jpeg = img.jpegData(compressionQuality: 0.88) {
      return (jpeg, "jpg", "image/jpeg")
    }
    return (data, "jpg", "image/jpeg")
  }

  private func extractVideoFrames(
    path: String,
    maxFrames: Int,
    keepTempFile: Bool = false,
    result: @escaping FlutterResult
  ) {
    DispatchQueue.global(qos: .userInitiated).async {
      let url = URL(fileURLWithPath: path)
      let asset = AVURLAsset(url: url)
      let durationSec = CMTimeGetSeconds(asset.duration)
      let validDuration = (durationSec.isFinite && durationSec > 0) ? durationSec : 0.0

      let generator = AVAssetImageGenerator(asset: asset)
      generator.appliesPreferredTrackTransform = true
      generator.maximumSize = CGSize(width: 960, height: 960)
      generator.requestedTimeToleranceBefore = CMTime(seconds: 0.3, preferredTimescale: 600)
      generator.requestedTimeToleranceAfter = CMTime(seconds: 0.3, preferredTimescale: 600)

      var sampleTimes: [CMTime] = []
      if validDuration <= 0.2 {
        sampleTimes = [.zero]
      } else {
        let count = max(1, min(maxFrames, Int(ceil(validDuration))))
        for i in 0..<count {
          let ratio = count == 1 ? 0.25 : Double(i) / Double(count - 1)
          let sec = max(0.0, min(validDuration - 0.05, validDuration * (0.08 + 0.84 * ratio)))
          sampleTimes.append(CMTime(seconds: sec, preferredTimescale: 600))
        }
      }

      var frames: [FlutterStandardTypedData] = []
      for t in sampleTimes {
        if let cgImage = try? generator.copyCGImage(at: t, actualTime: nil) {
          let uiImage = UIImage(cgImage: cgImage)
          if let jpeg = uiImage.jpegData(compressionQuality: 0.78) {
            frames.append(FlutterStandardTypedData(bytes: jpeg))
          }
        }
      }

      // 清理本控制器生成的临时视频副本（调用方若后续仍需读取原片可传 keepTempFile=true 自行清理）
      let tmpPrefix = FileManager.default.temporaryDirectory.path
      if !keepTempFile && path.hasPrefix(tmpPrefix) && url.lastPathComponent.hasPrefix("psyber_video_") {
        try? FileManager.default.removeItem(at: url)
      }

      DispatchQueue.main.async {
        if frames.isEmpty {
          result(nil)
        } else {
          result([
            "durationSec": validDuration,
            "frames": frames,
          ])
        }
      }
    }
  }

  private func compressVideo(
    path: String,
    targetMaxBytes: Int,
    maxDurationSec: Double,
    result: @escaping FlutterResult
  ) {
    DispatchQueue.global(qos: .userInitiated).async {
      let srcUrl = URL(fileURLWithPath: path)
      guard FileManager.default.fileExists(atPath: srcUrl.path) else {
        DispatchQueue.main.async { result(nil) }
        return
      }
      let asset = AVURLAsset(url: srcUrl)
      let durationSec = CMTimeGetSeconds(asset.duration)
      guard durationSec.isFinite, durationSec > 0 else {
        DispatchQueue.main.async { result(nil) }
        return
      }
      if durationSec > maxDurationSec {
        DispatchQueue.main.async {
          result(["tooLong": true, "durationSec": durationSec])
        }
        return
      }

      let presets = [AVAssetExportPreset1280x720, AVAssetExportPresetMediumQuality]

      func tryExport(presetIndex: Int, bestUrl: URL?, bestSize: Int) {
        if presetIndex >= presets.count {
          DispatchQueue.main.async {
            if let finalUrl = bestUrl, bestSize > 0 {
              result([
                "path": finalUrl.path,
                "mimeType": "video/mp4",
                "sizeBytes": bestSize,
                "durationSec": durationSec,
              ])
            } else {
              result(nil)
            }
          }
          return
        }

        let preset = presets[presetIndex]
        guard let session = AVAssetExportSession(asset: asset, presetName: preset),
              session.supportedFileTypes.contains(.mp4) else {
          tryExport(presetIndex: presetIndex + 1, bestUrl: bestUrl, bestSize: bestSize)
          return
        }
        let outUrl = FileManager.default.temporaryDirectory
          .appendingPathComponent("psyber_video_cmp_\(UUID().uuidString).mp4")
        try? FileManager.default.removeItem(at: outUrl)
        session.outputURL = outUrl
        session.outputFileType = .mp4
        session.shouldOptimizeForNetworkUse = true
        session.exportAsynchronously {
          guard session.status == .completed,
                let size = (try? outUrl.resourceValues(forKeys: [.fileSizeKey]).fileSize),
                size > 0 else {
            try? FileManager.default.removeItem(at: outUrl)
            tryExport(presetIndex: presetIndex + 1, bestUrl: bestUrl, bestSize: bestSize)
            return
          }
          if size <= targetMaxBytes {
            if let prev = bestUrl { try? FileManager.default.removeItem(at: prev) }
            DispatchQueue.main.async {
              result([
                "path": outUrl.path,
                "mimeType": "video/mp4",
                "sizeBytes": size,
                "durationSec": durationSec,
              ])
            }
            return
          }
          var nextBestUrl = bestUrl
          var nextBestSize = bestSize
          if nextBestUrl == nil || size < nextBestSize {
            if let prev = nextBestUrl { try? FileManager.default.removeItem(at: prev) }
            nextBestUrl = outUrl
            nextBestSize = size
          } else {
            try? FileManager.default.removeItem(at: outUrl)
          }
          tryExport(presetIndex: presetIndex + 1, bestUrl: nextBestUrl, bestSize: nextBestSize)
        }
      }

      tryExport(presetIndex: 0, bestUrl: nil, bestSize: 0)
    }
  }

  private func playVideo(
    urlString: String,
    token: String,
    mediaHash: String,
    mimeType: String,
    bypassCache: Bool = false,
    result: @escaping FlutterResult
  ) {
    videoPlayGeneration &+= 1
    let gen = videoPlayGeneration
    videoDownloadTask?.cancel()
    videoDownloadTask = nil
    resolvePendingVideoResult(false)

    let lowerMime = mimeType.lowercased()
    let ext: String
    if lowerMime.contains("quicktime") || lowerMime.contains("mov") {
      ext = "mov"
    } else if lowerMime.contains("webm") {
      ext = "webm"
    } else if lowerMime.contains("m4v") {
      ext = "m4v"
    } else {
      ext = "mp4"
    }
    let cacheDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
      .appendingPathComponent("psyber_videos", isDirectory: true)
    try? FileManager.default.createDirectory(at: cacheDir, withIntermediateDirectories: true)
    let safeHash = psyberStableCacheHash(mediaHash)
    let localFile = cacheDir.appendingPathComponent("\(safeHash).\(ext)")

    let presentFile: (URL, @escaping FlutterResult) -> Void = { [weak self] fileUrl, cb in
      DispatchQueue.main.async {
        guard let rootVc = self?.topViewControllerProvider() else {
          cb(false)
          return
        }
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback, options: [])
        try? AVAudioSession.sharedInstance().setActive(true)
        let player = AVPlayer(url: fileUrl)
        let playerVc = AVPlayerViewController()
        playerVc.player = player
        rootVc.present(playerVc, animated: true) {
          player.play()
        }
        cb(true)
      }
    }

    if !bypassCache,
       FileManager.default.fileExists(atPath: localFile.path),
       let size = (try? localFile.resourceValues(forKeys: [.fileSizeKey]).fileSize),
       size > 0 {
      presentFile(localFile, result)
      return
    }

    guard let remoteUrl = URL(string: urlString), psyberIsAllowedHttpUrl(remoteUrl) else {
      result(false)
      return
    }
    pendingVideoResult = result
    var req = URLRequest(url: remoteUrl)
    if !token.isEmpty {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    let tempFile = cacheDir.appendingPathComponent("tmp_\(UUID().uuidString).\(ext)")
    let maxBytes: Int64 = 120 * 1024 * 1024
    let task = Self.mediaSession.downloadTask(with: req) { [weak self] tempUrl, response, error in
      guard error == nil,
            let http = response as? HTTPURLResponse,
            (200..<300).contains(http.statusCode),
            (response?.expectedContentLength ?? 0) <= maxBytes,
            let tempUrl = tempUrl else {
        DispatchQueue.main.async {
          guard let self = self, self.videoPlayGeneration == gen else { return }
          self.videoDownloadTask = nil
          self.resolvePendingVideoResult(false)
        }
        return
      }
      do {
        let size = Int64((try tempUrl.resourceValues(forKeys: [.fileSizeKey])).fileSize ?? 0)
        guard size > 0, size <= maxBytes else {
          DispatchQueue.main.async {
            guard let self = self, self.videoPlayGeneration == gen else { return }
            self.videoDownloadTask = nil
            self.resolvePendingVideoResult(false)
          }
          return
        }
        try? FileManager.default.removeItem(at: tempFile)
        try FileManager.default.moveItem(at: tempUrl, to: tempFile)
      } catch {
        DispatchQueue.main.async {
          guard let self = self, self.videoPlayGeneration == gen else { return }
          self.videoDownloadTask = nil
          self.resolvePendingVideoResult(false)
        }
        return
      }
      DispatchQueue.main.async {
        guard let self = self, self.videoPlayGeneration == gen else {
          try? FileManager.default.removeItem(at: tempFile)
          return
        }
        do {
          try? FileManager.default.removeItem(at: localFile)
          try FileManager.default.moveItem(at: tempFile, to: localFile)
          self.videoDownloadTask = nil
          presentFile(localFile) { value in
            self.resolvePendingVideoResult(value)
          }
        } catch {
          try? FileManager.default.removeItem(at: tempFile)
          self.videoDownloadTask = nil
          self.resolvePendingVideoResult(false)
        }
      }
    }
    videoDownloadTask = task
    task.resume()
  }

  private static let maxDownloadBytes: Int64 = 500 * 1024 * 1024
  private static let mediaSession: URLSession = {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = 30
    cfg.timeoutIntervalForResource = 180
    return URLSession(configuration: cfg, delegate: PsyberIosMediaRedirectDelegate(), delegateQueue: nil)
  }()

  private func saveMedia(
    urlString: String,
    token: String,
    kind: String,
    suggestedFilename: String?,
    mimeType: String?,
    mode: String,
    result: @escaping FlutterResult
  ) {
    guard let remoteUrl = URL(string: urlString) else {
      result(["ok": false, "error": "媒体地址无效"])
      return
    }
    var req = URLRequest(url: remoteUrl)
    req.timeoutInterval = 30
    if !token.isEmpty {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    Self.mediaSession.downloadTask(with: req) { [weak self] downloadedUrl, response, error in
      guard let self else {
        DispatchQueue.main.async { result(["ok": false, "error": "控制器已释放"]) }
        return
      }
      if let error {
        DispatchQueue.main.async {
          result(["ok": false, "error": "下载失败：\(error.localizedDescription)"])
        }
        return
      }
      let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
      if !(200..<300).contains(statusCode) {
        DispatchQueue.main.async {
          result(["ok": false, "error": "服务端返回状态码 \(statusCode)"])
        }
        return
      }
      if let http = response as? HTTPURLResponse, http.expectedContentLength > Self.maxDownloadBytes {
        DispatchQueue.main.async {
          result(["ok": false, "error": "媒体文件过大，超出保存上限"])
        }
        return
      }
      guard let downloadedUrl else {
        DispatchQueue.main.async { result(["ok": false, "error": "媒体内容为空"]) }
        return
      }

      let fm = FileManager.default
      let fileSize = ((try? fm.attributesOfItem(atPath: downloadedUrl.path))?[.size] as? NSNumber)?.int64Value ?? 0
      guard fileSize > 0 else {
        DispatchQueue.main.async { result(["ok": false, "error": "媒体内容为空"]) }
        return
      }
      guard fileSize <= Self.maxDownloadBytes else {
        DispatchQueue.main.async {
          result(["ok": false, "error": "媒体文件过大，超出保存上限"])
        }
        return
      }

      let header = Self.readFileHeader(url: downloadedUrl, maxBytes: 12)
      let httpMime = (response as? HTTPURLResponse)?.mimeType?.trimmingCharacters(in: .whitespacesAndNewlines)
      let resolvedMime: String? = (httpMime != nil && !httpMime!.isEmpty && httpMime!.lowercased() != "application/octet-stream")
        ? httpMime
        : mimeType
      let ext = Self.inferMediaExtension(
        header: header,
        mimeType: resolvedMime,
        suggestedFilename: suggestedFilename,
        kind: kind
      )
      let baseName = Self.sanitizeMediaBaseName(suggestedFilename, kind: kind, ext: ext)
      let tempDir = fm.temporaryDirectory.appendingPathComponent(
        "psyber_export_\(UUID().uuidString)",
        isDirectory: true
      )
      let tempFile = tempDir.appendingPathComponent("\(baseName).\(ext)")
      do {
        try fm.createDirectory(at: tempDir, withIntermediateDirectories: true)
        try fm.moveItem(at: downloadedUrl, to: tempFile)
      } catch {
        try? fm.removeItem(at: tempDir)
        DispatchQueue.main.async {
          result(["ok": false, "error": "准备本地文件失败：\(error.localizedDescription)"])
        }
        return
      }

      let useShareSheet = (mode == "share") || (kind == "voice")
      if useShareSheet {
        DispatchQueue.main.async {
          guard let rootVc = self.topViewControllerProvider() else {
            try? fm.removeItem(at: tempDir)
            result(["ok": false, "error": "无法弹出系统分享面板"])
            return
          }
          let activityVc = UIActivityViewController(activityItems: [tempFile], applicationActivities: nil)
          if let popover = activityVc.popoverPresentationController {
            popover.sourceView = rootVc.view
            popover.sourceRect = CGRect(
              x: rootVc.view.bounds.midX,
              y: rootVc.view.bounds.midY,
              width: 1,
              height: 1
            )
            popover.permittedArrowDirections = []
          }
          activityVc.completionWithItemsHandler = { _, _, _, _ in
            try? fm.removeItem(at: tempDir)
          }
          rootVc.present(activityVc, animated: true)
          result([
            "ok": true,
            "destination": "share",
            "filename": tempFile.lastPathComponent,
          ])
        }
        return
      }

      PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
        guard status == .authorized || status == .limited else {
          try? fm.removeItem(at: tempDir)
          DispatchQueue.main.async {
            result([
              "ok": false,
              "denied": true,
              "error": "未获得相册写入权限，请在 iPhone「设置 → 隐私与安全性 → 照片 → Psyber」中允许“仅添加照片”",
            ])
          }
          return
        }
        PHPhotoLibrary.shared().performChanges({
          if kind == "video" {
            PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: tempFile)
          } else {
            let req = PHAssetCreationRequest.forAsset()
            req.addResource(with: .photo, fileURL: tempFile, options: nil)
          }
        }) { success, saveError in
          try? fm.removeItem(at: tempDir)
          DispatchQueue.main.async {
            if success {
              result([
                "ok": true,
                "destination": "photos",
                "filename": tempFile.lastPathComponent,
              ])
            } else {
              result([
                "ok": false,
                "error": "写入相册失败：\(saveError?.localizedDescription ?? "未知错误")",
              ])
            }
          }
        }
      }
    }.resume()
  }

  private static func readFileHeader(url: URL, maxBytes: Int) -> [UInt8] {
    guard let fh = try? FileHandle(forReadingFrom: url) else { return [] }
    defer { try? fh.close() }
    guard let chunk = try? fh.read(upToCount: maxBytes) else { return [] }
    return [UInt8](chunk)
  }

  private static func extractSafeExtension(from filename: String?) -> String? {
    guard let trimmed = filename?.trimmingCharacters(in: .whitespacesAndNewlines),
          let dot = trimmed.lastIndex(of: "."),
          dot > trimmed.startIndex else {
      return nil
    }
    let raw = String(trimmed[trimmed.index(after: dot)...]).lowercased()
    guard !raw.isEmpty,
          raw.count <= 10,
          raw.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber) }) else {
      return nil
    }
    return raw
  }

  private static func inferMediaExtension(
    header bytes: [UInt8],
    mimeType: String?,
    suggestedFilename: String?,
    kind: String
  ) -> String {
    let lower = (mimeType ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if kind == "file" {
      if let originalExt = extractSafeExtension(from: suggestedFilename) {
        return originalExt
      }
      if lower.contains("application/pdf") { return "pdf" }
      if lower.contains("application/epub+zip") { return "epub" }
      if lower.contains("text/csv") { return "csv" }
      if lower.contains("text/tab-separated-values") { return "tsv" }
      if lower.contains("text/html") { return "html" }
      if lower.contains("image/svg+xml") { return "svg" }
      if lower.contains("application/json") { return "json" }
      if lower.contains("text/markdown") { return "md" }
      if lower.contains("text/yaml") { return "yaml" }
      if lower.contains("application/toml") { return "toml" }
      if lower.contains("application/xml") || lower.contains("text/xml") { return "xml" }
      if lower.contains("text/css") { return "css" }
      if lower.contains("javascript") { return "js" }
      if lower.contains("typescript") { return "ts" }
      if lower.contains("application/sql") { return "sql" }
      if lower.contains("application/zip") { return "zip" }
      if lower.contains("application/gzip") { return "gz" }
      if lower.contains("application/x-tar") { return "tar" }
      if lower.contains("officedocument.wordprocessingml") { return "docx" }
      if lower.contains("officedocument.spreadsheetml") { return "xlsx" }
      if lower.contains("officedocument.presentationml") { return "pptx" }
      if lower.contains("application/msword") { return "doc" }
      if lower.contains("application/vnd.ms-excel") { return "xls" }
      if lower.contains("application/vnd.ms-powerpoint") { return "ppt" }
      if lower.contains("text/plain") { return "txt" }
      return "bin"
    }

    if lower.contains("png") { return "png" }
    if lower.contains("jpeg") || lower.contains("jpg") { return "jpg" }
    if lower.contains("webp") { return "webp" }
    if lower.contains("gif") { return "gif" }
    if lower.contains("quicktime") || lower.contains("mov") { return "mov" }
    if lower.contains("video/webm") { return "webm" }
    if lower.contains("video/x-m4v") { return "m4v" }
    if lower.contains("video/mp4") {
      return extractSafeExtension(from: suggestedFilename) == "m4v" ? "m4v" : "mp4"
    }
    if lower.contains("audio/flac") { return "flac" }
    if lower.contains("audio/aac") { return "aac" }
    if lower.contains("audio/mpeg") || lower.contains("mp3") { return "mp3" }
    if lower.contains("audio/wav") || lower.contains("wave") { return "wav" }
    if lower.contains("audio/ogg") { return "ogg" }
    if lower.contains("audio/mp4") || lower.contains("m4a") { return "m4a" }

    if bytes.count >= 4, bytes[0] == 0x89, bytes[1] == 0x50, bytes[2] == 0x4E, bytes[3] == 0x47 {
      return "png"
    }
    if bytes.count >= 3, bytes[0] == 0xFF, bytes[1] == 0xD8, bytes[2] == 0xFF {
      return "jpg"
    }
    if bytes.count >= 4, bytes[0] == 0x47, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x38 {
      return "gif"
    }
    if bytes.count >= 12,
       bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
       bytes[8] == 0x57, bytes[9] == 0x45, bytes[10] == 0x42, bytes[11] == 0x50 {
      return "webp"
    }
    switch kind {
    case "voice":
      return extractSafeExtension(from: suggestedFilename) ?? "m4a"
    case "video":
      return extractSafeExtension(from: suggestedFilename) ?? "mp4"
    default:
      return "png"
    }
  }

  private static func sanitizeMediaBaseName(_ raw: String?, kind: String, ext: String) -> String {
    let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let withoutExt: String
    if !trimmed.isEmpty {
      let lower = trimmed.lowercased()
      if lower.hasSuffix(".\(ext)") {
        withoutExt = String(trimmed.dropLast(ext.count + 1))
      } else if let dot = trimmed.lastIndex(of: "."),
                trimmed.distance(from: dot, to: trimmed.endIndex) <= 11 {
        withoutExt = String(trimmed[..<dot])
      } else {
        withoutExt = trimmed
      }
    } else {
      withoutExt = ""
    }
    let invalid = CharacterSet(charactersIn: "/\\:*?\"<>|\n\r\t")
    let cleaned = withoutExt
      .components(separatedBy: invalid)
      .joined(separator: "_")
      .trimmingCharacters(in: CharacterSet(charactersIn: ". "))
    if !cleaned.isEmpty {
      return String(cleaned.prefix(64))
    }
    let formatter = DateFormatter()
    formatter.dateFormat = "yyyyMMdd-HHmmss"
    let ts = formatter.string(from: Date())
    switch kind {
    case "voice": return "psyber-voice-\(ts)"
    case "video": return "psyber-video-\(ts)"
    default: return "psyber-image-\(ts)"
    }
  }
}

/// 防止媒体下载在发生跨源 HTTP 重定向时把 Bearer Token 透传给第三方域。
private final class PsyberIosMediaRedirectDelegate: NSObject, URLSessionTaskDelegate {
  private static func normalizedPort(for url: URL) -> Int? {
    if let p = url.port { return p }
    switch url.scheme?.lowercased() {
    case "http": return 80
    case "https": return 443
    default: return nil
    }
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    guard let origUrl = task.originalRequest?.url, let nextUrl = request.url else {
      completionHandler(request)
      return
    }
    let sameOrigin =
      origUrl.scheme?.lowercased() == nextUrl.scheme?.lowercased() &&
      origUrl.host?.lowercased() == nextUrl.host?.lowercased() &&
      Self.normalizedPort(for: origUrl) == Self.normalizedPort(for: nextUrl)
    if sameOrigin {
      completionHandler(request)
      return
    }
    var sanitized = request
    sanitized.setValue(nil, forHTTPHeaderField: "Authorization")
    completionHandler(sanitized)
  }
}

private final class PsyberIosFontController {
  private var pendingCallbacks: [String: [FlutterResult]] = [:]

  func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    guard call.method == "ensureSystemFont" else {
      result(FlutterMethodNotImplemented)
      return
    }
    guard
      let args = call.arguments as? [String: Any],
      let postScriptName = args["postScriptName"] as? String,
      !postScriptName.isEmpty
    else {
      result(["ok": false, "error": "missing_postscript_name"])
      return
    }
    ensureSystemFont(postScriptName: postScriptName, result: result)
  }

  private func ensureSystemFont(postScriptName: String, result: @escaping FlutterResult) {
    DispatchQueue.main.async {
      if let existing = UIFont(name: postScriptName, size: 17) {
        result([
          "ok": true,
          "family": existing.familyName,
          "downloaded": false,
        ])
        return
      }

      if self.pendingCallbacks[postScriptName] != nil {
        self.pendingCallbacks[postScriptName]?.append(result)
        return
      }
      self.pendingCallbacks[postScriptName] = [result]

      let finish: ([String: Any]) -> Void = { [weak self] payload in
        DispatchQueue.main.async {
          guard let self, let callbacks = self.pendingCallbacks.removeValue(forKey: postScriptName) else {
            return
          }
          for cb in callbacks {
            cb(payload)
          }
        }
      }

      DispatchQueue.main.asyncAfter(deadline: .now() + 30) {
        finish(["ok": false, "error": "timeout"])
      }

      let descriptor = CTFontDescriptorCreateWithNameAndSize(postScriptName as CFString, 0.0)
      var errorMessage: String?
      CTFontDescriptorMatchFontDescriptorsWithProgressHandler(
        [descriptor] as CFArray,
        nil
      ) { state, progressParameter in
        switch state {
        case .didFailWithError:
          if let dict = progressParameter as? [CFString: Any],
            let err = dict[kCTFontDescriptorMatchingError] as? NSError
          {
            errorMessage = err.localizedDescription
          } else {
            errorMessage = "download_failed"
          }
          finish(["ok": false, "error": errorMessage ?? "download_failed"])
          return false
        case .didMatch:
          DispatchQueue.main.async {
            if let matched = UIFont(name: postScriptName, size: 17) {
              finish([
                "ok": true,
                "family": matched.familyName,
                "downloaded": true,
              ])
            }
          }
        case .didFinish:
          DispatchQueue.main.async {
            if let matched = UIFont(name: postScriptName, size: 17) {
              finish([
                "ok": true,
                "family": matched.familyName,
                "downloaded": true,
              ])
            } else {
              finish(["ok": false, "error": errorMessage ?? "font_not_matched"])
            }
          }
        default:
          break
        }
        return true
      }
    }
  }
}

// MARK: - iOS 原生受控沙盒文件预览（HTML / SVG / PDF / QuickLook，零第三方插件）

private func psyberStableCacheHash(_ raw: String) -> String {
  var hash: UInt64 = 0xcbf29ce484222325
  for byte in raw.utf8 {
    hash ^= UInt64(byte)
    hash &*= 0x100000001b3
  }
  return String(format: "%016llx", hash)
}

private func psyberSanitizePreviewFilename(_ raw: String) -> String {
  let cleaned = raw
    .replacingOccurrences(of: "/", with: "_")
    .replacingOccurrences(of: "\\", with: "_")
    .replacingOccurrences(of: ":", with: "_")
    .replacingOccurrences(of: "\0", with: "")
    .trimmingCharacters(in: .whitespacesAndNewlines)
  if cleaned.isEmpty || cleaned == "." || cleaned == ".." {
    return "file"
  }
  return cleaned
}

private func psyberInjectCspIntoHtml(_ content: String, cspMeta: String, bg: String, fg: String, viewportMeta: String) -> String {
  let utf16 = content as NSString
  let len = utf16.length
  var idx = 0
  var htmlOpenEnd: Int?

  func skipWhitespaceAndBom() {
    while idx < len {
      let ch = utf16.character(at: idx)
      if ch == 0x20 || ch == 0x09 || ch == 0x0A || ch == 0x0D || ch == 0x0C || ch == 0xFEFF {
        idx += 1
      } else {
        break
      }
    }
  }

  enum AttrState {
    case beforeName
    case inName
    case afterName
    case beforeValue
    case inUnquotedValue
    case inQuoted(unichar)
  }

  func isAttrWhitespace(_ ch: unichar) -> Bool {
    return ch == 0x20 || ch == 0x09 || ch == 0x0A || ch == 0x0D || ch == 0x0C
  }

  func matchTagEnd(from start: Int) -> Int? {
    var i = start
    var state: AttrState = .beforeName
    while i < len {
      let ch = utf16.character(at: i)
      switch state {
      case .inQuoted(let q):
        if ch == q { state = .beforeName }
      case .beforeName:
        if ch == 0x3E { return i + 1 }
        if !isAttrWhitespace(ch) && ch != 0x2F { state = .inName }
      case .inName:
        if ch == 0x3E { return i + 1 }
        if ch == 0x3D { state = .beforeValue }
        else if isAttrWhitespace(ch) { state = .afterName }
      case .afterName:
        if ch == 0x3E { return i + 1 }
        if ch == 0x3D { state = .beforeValue }
        else if !isAttrWhitespace(ch) && ch != 0x2F { state = .inName }
      case .beforeValue:
        if ch == 0x3E { return i + 1 }
        if ch == 0x22 || ch == 0x27 { state = .inQuoted(ch) }
        else if !isAttrWhitespace(ch) { state = .inUnquotedValue }
      case .inUnquotedValue:
        if ch == 0x3E { return i + 1 }
        if isAttrWhitespace(ch) { state = .beforeName }
      }
      i += 1
    }
    return nil
  }

  func readAsciiTagPrefix(from start: Int) -> String {
    var out = ""
    var i = start
    while i < len && out.utf8.count < 16 {
      let ch = utf16.character(at: i)
      if ch >= 0x41 && ch <= 0x5A {
        out.append(Character(UnicodeScalar(ch + 32)!))
      } else if (ch >= 0x61 && ch <= 0x7A) || ch == 0x21 {
        out.append(Character(UnicodeScalar(ch)!))
      } else {
        break
      }
      i += 1
    }
    return out
  }

  func isTagBoundary(_ pos: Int) -> Bool {
    guard pos < len else { return true }
    let ch = utf16.character(at: pos)
    return ch == 0x3E || ch == 0x2F || ch == 0x20 || ch == 0x09 || ch == 0x0A || ch == 0x0D || ch == 0x0C
  }

  while idx < len {
    skipWhitespaceAndBom()
    guard idx < len, utf16.character(at: idx) == 0x3C else {
      break
    }
    if idx + 3 < len && utf16.substring(with: NSRange(location: idx, length: 4)) == "<!--" {
      let searchRange = NSRange(location: idx + 4, length: len - (idx + 4))
      let endRange = utf16.range(of: "-->", options: [], range: searchRange)
      idx = endRange.location == NSNotFound ? len : endRange.location + endRange.length
      continue
    }
    let tagName = readAsciiTagPrefix(from: idx + 1)
    let nameEnd = idx + 1 + tagName.utf16.count
    if tagName == "!doctype" && isTagBoundary(nameEnd) {
      guard let tagEnd = matchTagEnd(from: nameEnd) else { break }
      idx = tagEnd
      continue
    }
    if tagName == "html" && isTagBoundary(nameEnd) {
      guard let tagEnd = matchTagEnd(from: nameEnd) else { break }
      htmlOpenEnd = tagEnd
      idx = tagEnd
      continue
    }
    if tagName == "head" && isTagBoundary(nameEnd) {
      guard let tagEnd = matchTagEnd(from: nameEnd) else { break }
      let headPrefix = utf16.substring(to: tagEnd)
      let headSuffix = utf16.substring(from: tagEnd)
      return "\(headPrefix)\n\(cspMeta)\n\(headSuffix)"
    }
    break
  }

  if let pos = htmlOpenEnd {
    let prefix = utf16.substring(to: pos)
    let suffix = utf16.substring(from: pos)
    return "\(prefix)\n<head>\n\(cspMeta)\n</head>\n\(suffix)"
  }
  return """
  <!doctype html>
  <html>
  <head>
    <meta charset="utf-8">
    \(viewportMeta)\(cspMeta)
    <style>
      html, body { background: \(bg); color: \(fg); font-family: -apple-system, sans-serif; }
    </style>
  </head>
  <body>\(content)</body>
  </html>
  """
}

private func psyberIsAllowedHttpUrl(_ url: URL) -> Bool {
  let scheme = (url.scheme ?? "").lowercased()
  return scheme == "http" || scheme == "https"
}

private let psyberUnsafeSystemOpenExts: Set<String> = [
  ".sh", ".bash", ".zsh", ".command", ".tool", ".app",
  ".bat", ".cmd", ".ps1", ".pkg", ".mpkg", ".dmg", ".exe",
  ".vbs", ".scr", ".jar", ".terminal", ".webloc", ".inetloc",
  ".applescript", ".scpt", ".workflow",
  ".html", ".htm", ".xhtml", ".shtml", ".mhtml",
  ".svg", ".svgz", ".xml",
]

private func psyberIsUnsafeSystemOpenFilename(_ filename: String) -> Bool {
  let lower = filename.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  guard let dot = lower.lastIndex(of: ".") else { return false }
  return psyberUnsafeSystemOpenExts.contains(String(lower[dot...]))
}

private let psyberOfflineContentRuleJson = """
[
  { "trigger": { "url-filter": ".*" }, "action": { "type": "block" } },
  { "trigger": { "url-filter": "^about:" }, "action": { "type": "ignore-previous-rules" } },
  { "trigger": { "url-filter": "^data:" }, "action": { "type": "ignore-previous-rules" } },
  { "trigger": { "url-filter": "^blob:" }, "action": { "type": "ignore-previous-rules" } }
]
"""

private func psyberAttachOfflineRuleList(to webView: WKWebView, completion: @escaping () -> Void) {
  WKContentRuleListStore.default().compileContentRuleList(
    forIdentifier: "psyber-offline-sandbox-v2",
    encodedContentRuleList: psyberOfflineContentRuleJson
  ) { ruleList, _ in
    DispatchQueue.main.async {
      if let ruleList = ruleList {
        webView.configuration.userContentController.add(ruleList)
      }
      completion()
    }
  }
}

private final class PsyberIosFilePreviewController: NSObject, QLPreviewControllerDataSource {
  private let topViewControllerProvider: () -> UIViewController?
  private var quickLookItemUrl: URL?
  private var snapshotJob: PsyberIosWebSnapshotJob?
  private var previewOpenGeneration: UInt64 = 0
  private let redirectDelegate = PsyberIosMediaRedirectDelegate()
  private lazy var previewUrlSession: URLSession = {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = 25
    return URLSession(configuration: cfg, delegate: redirectDelegate, delegateQueue: nil)
  }()

  init(topViewControllerProvider: @escaping () -> UIViewController?) {
    self.topViewControllerProvider = topViewControllerProvider
    super.init()
  }

  func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    let args = call.arguments as? [String: Any] ?? [:]
    switch call.method {
    case "renderWebSnapshot":
      let content = args["content"] as? String ?? ""
      let kind = args["kind"] as? String ?? "html"
      let isDark = args["isDark"] as? Bool ?? false
      let width = (args["width"] as? NSNumber)?.doubleValue ?? 640
      let height = (args["height"] as? NSNumber)?.doubleValue ?? 460
      renderWebSnapshot(
        content: content,
        kind: kind,
        isDark: isDark,
        size: CGSize(width: max(240, min(1000, width)), height: max(180, min(800, height))),
        result: result
      )
    case "openInteractiveWebPreview":
      let title = args["title"] as? String ?? "预览"
      let content = args["content"] as? String ?? ""
      let kind = args["kind"] as? String ?? "html"
      let isDark = args["isDark"] as? Bool ?? false
      openInteractiveWebPreview(title: title, content: content, kind: kind, isDark: isDark, result: result)
    case "renderPdfThumbnail":
      guard let urlStr = args["url"] as? String else {
        result(nil)
        return
      }
      let token = args["token"] as? String ?? ""
      let cacheKey = args["cacheKey"] as? String ?? "doc"
      let width = (args["width"] as? NSNumber)?.doubleValue ?? 640
      renderPdfThumbnail(urlString: urlStr, token: token, cacheKey: cacheKey, width: width, result: result)
    case "openPdfPreview":
      guard let urlStr = args["url"] as? String else {
        result(false)
        return
      }
      let title = args["title"] as? String ?? "PDF 文档"
      let token = args["token"] as? String ?? ""
      let cacheKey = args["cacheKey"] as? String ?? "doc"
      openPdfPreview(title: title, urlString: urlStr, token: token, cacheKey: cacheKey, result: result)
    case "openQuickLookOrSystem":
      guard let urlStr = args["url"] as? String else {
        result(false)
        return
      }
      let token = args["token"] as? String ?? ""
      let filename = args["filename"] as? String ?? "file"
      openQuickLook(urlString: urlStr, token: token, filename: filename, result: result)
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  static func buildSandboxedHtml(content: String, kind: String, isDark: Bool) -> String {
    let bg = isDark ? "#292927" : "#FFFFFF"
    let fg = isDark ? "#F1F1ED" : "#222220"
    if kind == "svg" {
      let svgCspMeta = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';\">"
      return """
      <!doctype html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        \(svgCspMeta)
        <style>
          html, body {
            margin: 0; padding: 16px; width: 100%; height: 100%; box-sizing: border-box;
            background: \(bg); color: \(fg);
            display: flex; align-items: center; justify-content: center; overflow: hidden;
          }
          svg { max-width: 100%; max-height: 100%; width: auto; height: auto; display: block; }
        </style>
      </head>
      <body>\(content)</body>
      </html>
      """
    }
    let cspMeta = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';\">"
    return psyberInjectCspIntoHtml(
      content,
      cspMeta: cspMeta,
      bg: bg,
      fg: fg,
      viewportMeta: "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">\n  "
    )
  }

  private func renderWebSnapshot(
    content: String,
    kind: String,
    isDark: Bool,
    size: CGSize,
    result: @escaping FlutterResult
  ) {
    DispatchQueue.main.async {
      self.snapshotJob?.cancel()
      let html = Self.buildSandboxedHtml(content: content, kind: kind, isDark: isDark)
      let job = PsyberIosWebSnapshotJob(
        html: html,
        size: size,
        allowJavaScript: kind != "svg",
        hostViewProvider: { [weak self] in self?.topViewControllerProvider()?.view }
      ) { [weak self] pngData in
        self?.snapshotJob = nil
        if let data = pngData, !data.isEmpty {
          result(FlutterStandardTypedData(bytes: data))
        } else {
          result(nil)
        }
      }
      self.snapshotJob = job
      job.start()
    }
  }

  private func openInteractiveWebPreview(
    title: String,
    content: String,
    kind: String,
    isDark: Bool,
    result: @escaping FlutterResult
  ) {
    DispatchQueue.main.async {
      guard let topVc = self.topViewControllerProvider() else {
        result(false)
        return
      }
      let html = Self.buildSandboxedHtml(content: content, kind: kind, isDark: isDark)
      let vc = PsyberIosSandboxedWebViewController(
        pageTitle: title,
        html: html,
        isDark: isDark,
        allowJavaScript: kind != "svg"
      )
      let nav = UINavigationController(rootViewController: vc)
      nav.modalPresentationStyle = .pageSheet
      topVc.present(nav, animated: true)
      result(true)
    }
  }

  private func downloadToCache(
    urlString: String,
    token: String,
    filename: String,
    reuseCached: Bool = false,
    completion: @escaping (URL?) -> Void
  ) {
    guard let remoteUrl = URL(string: urlString), psyberIsAllowedHttpUrl(remoteUrl) else {
      DispatchQueue.main.async { completion(nil) }
      return
    }
    let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
      .appendingPathComponent("psyber_file_previews", isDirectory: true)
    let subDir = dir.appendingPathComponent(psyberStableCacheHash(urlString + "|" + filename), isDirectory: true)
    let safeName = psyberSanitizePreviewFilename(filename)
    let dest = subDir.appendingPathComponent(safeName)
    if reuseCached,
       let size = (try? dest.resourceValues(forKeys: [.fileSizeKey]))?.fileSize,
       size > 0 {
      DispatchQueue.main.async { completion(dest) }
      return
    }
    let maxBytes: Int64 = 25 * 1024 * 1024
    var req = URLRequest(url: remoteUrl)
    if !token.isEmpty {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    previewUrlSession.downloadTask(with: req) { tempUrl, response, error in
      guard error == nil,
            let http = response as? HTTPURLResponse,
            (200...299).contains(http.statusCode),
            (response?.expectedContentLength ?? 0) <= maxBytes,
            let tempUrl = tempUrl else {
        DispatchQueue.main.async { completion(nil) }
        return
      }
      do {
        let size = Int64((try tempUrl.resourceValues(forKeys: [.fileSizeKey])).fileSize ?? 0)
        guard size > 0, size <= maxBytes else {
          DispatchQueue.main.async { completion(nil) }
          return
        }
        try FileManager.default.createDirectory(at: subDir, withIntermediateDirectories: true)
        let tmpDest = subDir.appendingPathComponent("tmp_\(UUID().uuidString)_\(safeName)")
        try FileManager.default.moveItem(at: tempUrl, to: tmpDest)
        try? FileManager.default.removeItem(at: dest)
        try FileManager.default.moveItem(at: tmpDest, to: dest)
        DispatchQueue.main.async { completion(dest) }
      } catch {
        DispatchQueue.main.async { completion(nil) }
      }
    }.resume()
  }

  private func renderPdfThumbnail(
    urlString: String,
    token: String,
    cacheKey: String,
    width: Double,
    result: @escaping FlutterResult
  ) {
    let safeKey = "pdf_\(psyberStableCacheHash(cacheKey)).pdf"
    downloadToCache(urlString: urlString, token: token, filename: safeKey) { localUrl in
      guard let fileUrl = localUrl else {
        result(nil)
        return
      }
      DispatchQueue.global(qos: .userInitiated).async {
        guard let doc = PDFDocument(url: fileUrl), let page = doc.page(at: 0) else {
          DispatchQueue.main.async { result(nil) }
          return
        }
        let rawBounds = page.bounds(for: .mediaBox)
        let rotated = abs(page.rotation) % 180 != 0
        let pageW = rotated ? rawBounds.height : rawBounds.width
        let pageH = rotated ? rawBounds.width : rawBounds.height
        let targetW = max(240.0, min(900.0, width))
        let aspect = pageW > 0 ? (pageH / pageW) : 1.414
        let img = page.thumbnail(of: CGSize(width: targetW, height: max(200.0, min(1100.0, targetW * aspect))), for: .mediaBox)
        let pageCount = doc.pageCount
        guard let png = img.pngData() else {
          DispatchQueue.main.async { result(nil) }
          return
        }
        DispatchQueue.main.async {
          result([
            "bytes": FlutterStandardTypedData(bytes: png),
            "pageCount": pageCount,
          ])
        }
      }
    }
  }

  private func openPdfPreview(
    title: String,
    urlString: String,
    token: String,
    cacheKey: String,
    result: @escaping FlutterResult
  ) {
    previewOpenGeneration &+= 1
    let gen = previewOpenGeneration
    let safeKey = "pdf_\(psyberStableCacheHash(cacheKey)).pdf"
    downloadToCache(urlString: urlString, token: token, filename: safeKey, reuseCached: true) { [weak self] localUrl in
      guard let self = self, self.previewOpenGeneration == gen, let fileUrl = localUrl else {
        result(false)
        return
      }
      DispatchQueue.global(qos: .userInitiated).async {
        guard let doc = PDFDocument(url: fileUrl) else {
          DispatchQueue.main.async { result(false) }
          return
        }
        DispatchQueue.main.async { [weak self] in
          guard let self = self, self.previewOpenGeneration == gen, let topVc = self.topViewControllerProvider() else {
            result(false)
            return
          }
          let vc = PsyberIosPdfViewController(pageTitle: title, document: doc)
          let nav = UINavigationController(rootViewController: vc)
          nav.modalPresentationStyle = .pageSheet
          topVc.present(nav, animated: true)
          result(true)
        }
      }
    }
  }

  private func openQuickLook(
    urlString: String,
    token: String,
    filename: String,
    result: @escaping FlutterResult
  ) {
    if psyberIsUnsafeSystemOpenFilename(filename) {
      result(false)
      return
    }
    previewOpenGeneration &+= 1
    let gen = previewOpenGeneration
    downloadToCache(urlString: urlString, token: token, filename: filename) { [weak self] localUrl in
      guard let self = self, self.previewOpenGeneration == gen, let topVc = self.topViewControllerProvider(), let fileUrl = localUrl else {
        result(false)
        return
      }
      self.quickLookItemUrl = fileUrl
      let ql = QLPreviewController()
      ql.dataSource = self
      topVc.present(ql, animated: true)
      result(true)
    }
  }

  func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
    return quickLookItemUrl == nil ? 0 : 1
  }

  func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
    return (quickLookItemUrl ?? URL(fileURLWithPath: "/")) as NSURL
  }
}

private final class PsyberIosSandboxedWebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
  private let pageTitle: String
  private let html: String
  private let isDark: Bool
  private let allowJavaScript: Bool
  private var webView: WKWebView?

  init(pageTitle: String, html: String, isDark: Bool, allowJavaScript: Bool = true) {
    self.pageTitle = pageTitle
    self.html = html
    self.isDark = isDark
    self.allowJavaScript = allowJavaScript
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) not supported") }

  override func viewDidLoad() {
    super.viewDidLoad()
    title = pageTitle
    view.backgroundColor = isDark ? UIColor(red: 0.16, green: 0.16, blue: 0.15, alpha: 1) : .white
    navigationItem.rightBarButtonItem = UIBarButtonItem(
      title: "完成",
      style: .done,
      target: self,
      action: #selector(closeSelf)
    )
    let cfg = WKWebViewConfiguration()
    cfg.websiteDataStore = .nonPersistent()
    cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
    if #available(iOS 14.0, *) {
      cfg.defaultWebpagePreferences.allowsContentJavaScript = allowJavaScript
    }
    let wv = WKWebView(frame: view.bounds, configuration: cfg)
    wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    wv.navigationDelegate = self
    wv.uiDelegate = self
    view.addSubview(wv)
    self.webView = wv
    psyberAttachOfflineRuleList(to: wv) { [weak self] in
      guard let self = self else { return }
      self.webView?.loadHTMLString(self.html, baseURL: nil)
    }
  }

  @objc private func closeSelf() {
    dismiss(animated: true)
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.cancel)
      return
    }
    let scheme = (url.scheme ?? "").lowercased()
    decisionHandler(scheme == "about" ? .allow : .cancel)
  }

  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    return nil
  }
}

private final class PsyberIosPdfViewController: UIViewController {
  private let pageTitle: String
  private let document: PDFDocument

  init(pageTitle: String, document: PDFDocument) {
    self.pageTitle = pageTitle
    self.document = document
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) not supported") }

  override func viewDidLoad() {
    super.viewDidLoad()
    title = "\(pageTitle)（\(document.pageCount) 页）"
    view.backgroundColor = .systemBackground
    navigationItem.rightBarButtonItem = UIBarButtonItem(
      title: "完成",
      style: .done,
      target: self,
      action: #selector(closeSelf)
    )
    let pv = PDFView(frame: view.bounds)
    pv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    pv.autoScales = true
    pv.displayMode = .singlePageContinuous
    pv.document = document
    view.addSubview(pv)
  }

  @objc private func closeSelf() {
    dismiss(animated: true)
  }
}

private final class PsyberIosWebSnapshotJob: NSObject, WKNavigationDelegate, WKUIDelegate {
  private let html: String
  private let size: CGSize
  private let allowJavaScript: Bool
  private let hostViewProvider: () -> UIView?
  private var completion: ((Data?) -> Void)?
  private var hostContainer: UIView?
  private var webView: WKWebView?
  private var timeoutWorkItem: DispatchWorkItem?
  private var finished = false

  init(
    html: String,
    size: CGSize,
    allowJavaScript: Bool = true,
    hostViewProvider: @escaping () -> UIView?,
    completion: @escaping (Data?) -> Void
  ) {
    self.html = html
    self.size = size
    self.allowJavaScript = allowJavaScript
    self.hostViewProvider = hostViewProvider
    self.completion = completion
    super.init()
  }

  func start() {
    let cfg = WKWebViewConfiguration()
    cfg.websiteDataStore = .nonPersistent()
    cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
    if #available(iOS 14.0, *) {
      cfg.defaultWebpagePreferences.allowsContentJavaScript = allowJavaScript
    }
    let wv = WKWebView(frame: CGRect(origin: .zero, size: size), configuration: cfg)
    wv.navigationDelegate = self
    wv.uiDelegate = self
    if let hostView = hostViewProvider() {
      // iOS 上未挂入窗口层级的 WKWebView 调用 takeSnapshot 易出白屏，
      // 这里以极低透明度、禁交互方式临时置于最底层以触发真实光栅化且避免透出半透明弹窗。
      let container = UIView(frame: CGRect(origin: .zero, size: size))
      container.alpha = 0.005
      container.isOpaque = false
      container.isUserInteractionEnabled = false
      container.clipsToBounds = true
      container.addSubview(wv)
      hostView.insertSubview(container, at: 0)
      hostView.sendSubviewToBack(container)
      hostView.layoutIfNeeded()
      self.hostContainer = container
    }
    self.webView = wv

    let timeout = DispatchWorkItem { [weak self] in
      self?.finish(with: nil)
    }
    self.timeoutWorkItem = timeout
    DispatchQueue.main.asyncAfter(deadline: .now() + 6.0, execute: timeout)
    psyberAttachOfflineRuleList(to: wv) { [weak self] in
      guard let self = self, !self.finished else { return }
      self.webView?.loadHTMLString(self.html, baseURL: nil)
    }
  }

  func cancel() {
    finish(with: nil)
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.cancel)
      return
    }
    let scheme = (url.scheme ?? "").lowercased()
    decisionHandler(scheme == "about" ? .allow : .cancel)
  }

  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    return nil
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    finish(with: nil)
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
      guard let self = self, !self.finished, let wv = self.webView else { return }
      let cfg = WKSnapshotConfiguration()
      cfg.rect = CGRect(origin: .zero, size: self.size)
      wv.takeSnapshot(with: cfg) { [weak self] image, _ in
        self?.finish(with: image?.pngData())
      }
    }
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    finish(with: nil)
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    finish(with: nil)
  }

  private func finish(with data: Data?) {
    guard !finished else { return }
    finished = true
    timeoutWorkItem?.cancel()
    timeoutWorkItem = nil
    webView?.stopLoading()
    webView?.navigationDelegate = nil
    webView?.uiDelegate = nil
    webView?.removeFromSuperview()
    webView = nil
    hostContainer?.removeFromSuperview()
    hostContainer = nil
    let cb = completion
    completion = nil
    cb?(data)
  }
}
