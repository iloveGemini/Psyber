import AVFoundation
import AVKit
import Cocoa
import CoreAudio
import CoreMediaIO
import FlutterMacOS
import MediaPlayer
import ObjectiveC.runtime
import PDFKit
import QuickLookUI
import Speech
import SwiftUI
import UserNotifications
import WebKit
#if canImport(Translation)
import Translation
#endif

class MainFlutterWindow: NSWindow, NSDraggingDestination, UNUserNotificationCenterDelegate {
  private var desktopMediaChannel: FlutterMethodChannel?
  private var localNotificationsChannel: FlutterMethodChannel?
  private var voiceController: PsyberVoiceController?
  private var systemAudioController: PsyberSystemAudioController?
  private var perceptionController: PsyberMacPerceptionController?
  private var musicController: PsyberMacMusicPlayerController?
  private var translationController: PsyberMacTranslationController?
  private var cinemaOverlayController: PsyberCinemaOverlayController?
  private var videoPlayerController: PsyberMacVideoPlayerController?
  private var filePreviewController: PsyberMacFilePreviewController?

  override func awakeFromNib() {
    let flutterViewController = FlutterViewController()
    var windowFrame = self.frame
    let didResizeDefault = windowFrame.width < 1100 || windowFrame.height < 740
    if didResizeDefault {
      let screenFrame = (self.screen ?? NSScreen.main)?.visibleFrame
      let maxWidth = (screenFrame?.width ?? 1440) - 80
      let maxHeight = (screenFrame?.height ?? 900) - 60
      windowFrame.size = NSSize(
        width: max(980, min(1180, maxWidth)),
        height: max(680, min(800, maxHeight))
      )
    }
    self.contentViewController = flutterViewController
    self.setFrame(windowFrame, display: true)
    if didResizeDefault {
      self.center()
    }

    RegisterGeneratedPlugins(registry: flutterViewController)

    let channel = FlutterMethodChannel(
      name: "psyber/desktop_media",
      binaryMessenger: flutterViewController.engine.binaryMessenger
    )
    channel.setMethodCallHandler { [weak self] call, result in
      self?.handleDesktopMediaCall(call, result: result)
    }
    self.desktopMediaChannel = channel
    self.registerForDraggedTypes([.fileURL])

    let notifyChannel = FlutterMethodChannel(
      name: "psyber/local_notifications",
      binaryMessenger: flutterViewController.engine.binaryMessenger
    )
    notifyChannel.setMethodCallHandler { [weak self] call, result in
      self?.handleLocalNotificationsCall(call, result: result)
    }
    self.localNotificationsChannel = notifyChannel
    UNUserNotificationCenter.current().delegate = self

    let musicChannel = FlutterMethodChannel(
      name: "psyber/music",
      binaryMessenger: flutterViewController.engine.binaryMessenger
    )
    let musicCtrl = PsyberMacMusicPlayerController(channel: musicChannel)
    musicChannel.setMethodCallHandler { [weak musicCtrl] call, result in
      musicCtrl?.handle(call, result: result)
    }
    self.musicController = musicCtrl

    let voiceChannel = FlutterMethodChannel(
      name: "psyber/voice",
      binaryMessenger: flutterViewController.engine.binaryMessenger
    )
    let voiceCtrl = PsyberVoiceController(channel: voiceChannel) { [weak musicCtrl] in
      musicCtrl?.pauseForExternalAudio()
    }
    voiceChannel.setMethodCallHandler { [weak voiceCtrl] call, result in
      voiceCtrl?.handle(call, result: result)
    }
    self.voiceController = voiceCtrl

    let systemAudioChannel = FlutterMethodChannel(
      name: "psyber/system_audio",
      binaryMessenger: flutterViewController.engine.binaryMessenger
    )
    let systemAudioCtrl = PsyberSystemAudioController(channel: systemAudioChannel)
    systemAudioChannel.setMethodCallHandler { [weak systemAudioCtrl] call, result in
      systemAudioCtrl?.handle(call, result: result)
    }
    self.systemAudioController = systemAudioCtrl

    let perceptionChannel = FlutterMethodChannel(
      name: "psyber/perception",
      binaryMessenger: flutterViewController.engine.binaryMessenger
    )
    let perceptionCtrl = PsyberMacPerceptionController(
      isPsyberVoiceRecording: { [weak voiceCtrl] in
        voiceCtrl?.isRecording ?? false
      }
    )
    perceptionChannel.setMethodCallHandler { [weak perceptionCtrl] call, result in
      perceptionCtrl?.handle(call, result: result)
    }
    self.perceptionController = perceptionCtrl

    let translationChannel = FlutterMethodChannel(
      name: "psyber/translation",
      binaryMessenger: flutterViewController.engine.binaryMessenger
    )
    let translationCtrl = PsyberMacTranslationController(window: self)
    translationChannel.setMethodCallHandler { [weak translationCtrl] call, result in
      translationCtrl?.handle(call, result: result)
    }
    self.translationController = translationCtrl

    let cinemaOverlayChannel = FlutterMethodChannel(
      name: "psyber/cinema_overlay",
      binaryMessenger: flutterViewController.engine.binaryMessenger
    )
    let cinemaOverlayCtrl = PsyberCinemaOverlayController(
      channel: cinemaOverlayChannel,
      mainWindow: self
    )
    cinemaOverlayChannel.setMethodCallHandler { [weak cinemaOverlayCtrl] call, result in
      cinemaOverlayCtrl?.handle(call, result: result)
    }
    self.cinemaOverlayController = cinemaOverlayCtrl

    let filePreviewChannel = FlutterMethodChannel(
      name: "psyber/file_preview",
      binaryMessenger: flutterViewController.engine.binaryMessenger
    )
    let filePreviewCtrl = PsyberMacFilePreviewController(parentWindow: self)
    filePreviewChannel.setMethodCallHandler { [weak filePreviewCtrl] call, result in
      filePreviewCtrl?.handle(call, result: result)
    }
    self.filePreviewController = filePreviewCtrl

    super.awakeFromNib()
    PsyberMacIMEStartEditingGuard.installIfNeeded()
    cleanupStaleTempVideos()
    self.title = "Psyber"
    self.titleVisibility = .hidden
    self.titlebarAppearsTransparent = true
    self.styleMask.insert(.fullSizeContentView)
    self.minSize = NSSize(width: 420, height: 560)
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
      for url in urls where url.lastPathComponent.hasPrefix("psyber_video_cmp_") {
        let mtime = (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
        if mtime < cutoff {
          try? fm.removeItem(at: url)
        }
      }
    }
  }

  private func handleDesktopMediaCall(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "readClipboardMedia":
      result(readClipboardMedia())
    case "extractVideoFrames":
      guard let args = call.arguments as? [String: Any],
            let path = args["path"] as? String else {
        result(nil)
        return
      }
      let maxFrames = (args["maxFrames"] as? Int) ?? 4
      extractVideoFrames(path: path, maxFrames: maxFrames, result: result)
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
      let mimeType = args["mimeType"] as? String
      let bypassCache = (args["bypassCache"] as? Bool) ?? false
      let ctrl = self.videoPlayerController ?? PsyberMacVideoPlayerController(parentWindow: self) { [weak self] in
        self?.musicController?.pauseForExternalAudio()
      }
      self.videoPlayerController = ctrl
      ctrl.playVideo(urlString: urlStr, token: token, mediaHash: mediaHash, mimeType: mimeType, bypassCache: bypassCache, result: result)
    case "openExternalUrl":
      guard let args = call.arguments as? [String: Any],
            let raw = args["url"] as? String,
            let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
            let scheme = url.scheme?.lowercased(),
            (scheme == "http" || scheme == "https") else {
        result(false)
        return
      }
      result(NSWorkspace.shared.open(url))
    case "openIinaUrl":
      guard let args = call.arguments as? [String: Any],
            let raw = args["url"] as? String else {
        result(["ok": false, "reason": "missing_url"])
        return
      }
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard let url = URL(string: trimmed),
            let scheme = url.scheme?.lowercased(),
            scheme == "iina",
            url.host?.lowercased() == "weblink" else {
        result(["ok": false, "reason": "invalid_scheme"])
        return
      }
      guard NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.colliderli.iina") != nil else {
        result(["ok": false, "reason": "not_installed"])
        return
      }
      let opened = NSWorkspace.shared.open(url)
      result(opened ? ["ok": true, "appName": "IINA"] : ["ok": false, "reason": "launch_failed"])
    case "openAppByBundleId":
      guard let args = call.arguments as? [String: Any],
            let rawBundleId = args["bundleId"] as? String else {
        result(["ok": false, "reason": "missing_bundle_id"])
        return
      }
      let bundleId = rawBundleId.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !bundleId.isEmpty else {
        result(["ok": false, "reason": "missing_bundle_id"])
        return
      }
      guard let appUrl = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) else {
        result(["ok": false, "reason": "not_installed"])
        return
      }
      let openConfig = NSWorkspace.OpenConfiguration()
      openConfig.activates = true
      NSWorkspace.shared.openApplication(at: appUrl, configuration: openConfig) { app, error in
        DispatchQueue.main.async {
          if let error = error {
            result([
              "ok": false,
              "reason": "launch_failed",
              "error": error.localizedDescription,
            ])
          } else {
            result([
              "ok": true,
              "appName": app?.localizedName ?? appUrl.deletingPathExtension().lastPathComponent,
            ])
          }
        }
      }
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
      saveMediaToDownloads(
        urlString: urlStr,
        token: token,
        kind: kind,
        suggestedFilename: filename,
        mimeType: mimeType,
        result: result
      )
    case "revealInFinder":
      guard let args = call.arguments as? [String: Any],
            let path = args["path"] as? String,
            !path.isEmpty,
            FileManager.default.fileExists(atPath: path) else {
        result(false)
        return
      }
      NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
      result(true)
    case "copyImage":
      guard let args = call.arguments as? [String: Any],
            let urlStr = args["url"] as? String,
            !urlStr.isEmpty else {
        result(false)
        return
      }
      let token = (args["token"] as? String) ?? ""
      copyRemoteImageToPasteboard(urlString: urlStr, token: token, result: result)
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private static let maxDownloadBytes: Int64 = 500 * 1024 * 1024
  private static let maxCopyImageBytes: Int64 = 30 * 1024 * 1024
  private static let mediaSession: URLSession = {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = 30
    cfg.timeoutIntervalForResource = 180
    return URLSession(configuration: cfg, delegate: PsyberMediaRedirectDelegate(), delegateQueue: nil)
  }()

  private func saveMediaToDownloads(
    urlString: String,
    token: String,
    kind: String,
    suggestedFilename: String?,
    mimeType: String?,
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
    Self.mediaSession.downloadTask(with: req) { tempUrl, response, error in
      if let error {
        DispatchQueue.main.async {
          result(["ok": false, "error": "下载失败：\(error.localizedDescription)"])
        }
        return
      }
      if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
        DispatchQueue.main.async {
          result(["ok": false, "error": "服务端返回状态码 \(http.statusCode)"])
        }
        return
      }
      if let http = response as? HTTPURLResponse, http.expectedContentLength > Self.maxDownloadBytes {
        DispatchQueue.main.async {
          result(["ok": false, "error": "媒体文件过大，超出保存上限"])
        }
        return
      }
      guard let tempUrl else {
        DispatchQueue.main.async {
          result(["ok": false, "error": "媒体内容为空"])
        }
        return
      }

      let fm = FileManager.default
      let fileSize = ((try? fm.attributesOfItem(atPath: tempUrl.path))?[.size] as? NSNumber)?.int64Value ?? 0
      guard fileSize > 0 else {
        DispatchQueue.main.async {
          result(["ok": false, "error": "媒体内容为空"])
        }
        return
      }
      guard fileSize <= Self.maxDownloadBytes else {
        DispatchQueue.main.async {
          result(["ok": false, "error": "媒体文件过大，超出保存上限"])
        }
        return
      }

      let header = Self.readFileHeader(url: tempUrl, maxBytes: 12)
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
      guard let downloadsDir = fm.urls(for: .downloadsDirectory, in: .userDomainMask).first else {
        DispatchQueue.main.async {
          result(["ok": false, "error": "无法定位“下载”文件夹"])
        }
        return
      }
      do {
        try fm.createDirectory(at: downloadsDir, withIntermediateDirectories: true)
        let destUrl = Self.uniqueFileUrl(in: downloadsDir, stem: baseName, ext: ext)
        try fm.moveItem(at: tempUrl, to: destUrl)
        DispatchQueue.main.async {
          result([
            "ok": true,
            "destination": "downloads",
            "savedPath": destUrl.path,
            "filename": destUrl.lastPathComponent,
          ])
        }
      } catch {
        DispatchQueue.main.async {
          result(["ok": false, "error": "保存失败：\(error.localizedDescription)"])
        }
      }
    }.resume()
  }

  private func copyRemoteImageToPasteboard(
    urlString: String,
    token: String,
    result: @escaping FlutterResult
  ) {
    guard let remoteUrl = URL(string: urlString) else {
      result(false)
      return
    }
    var req = URLRequest(url: remoteUrl)
    req.timeoutInterval = 30
    if !token.isEmpty {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    Self.mediaSession.downloadTask(with: req) { tempUrl, response, error in
      if error != nil {
        DispatchQueue.main.async { result(false) }
        return
      }
      if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
        DispatchQueue.main.async { result(false) }
        return
      }
      guard let tempUrl else {
        DispatchQueue.main.async { result(false) }
        return
      }
      let fileSize = ((try? FileManager.default.attributesOfItem(atPath: tempUrl.path))?[.size] as? NSNumber)?.int64Value ?? 0
      guard fileSize > 0, fileSize <= Self.maxCopyImageBytes,
            let data = try? Data(contentsOf: tempUrl),
            let image = NSImage(data: data) else {
        DispatchQueue.main.async { result(false) }
        return
      }
      DispatchQueue.main.async {
        let pb = NSPasteboard.general
        pb.clearContents()
        let ok = pb.writeObjects([image])
        result(ok)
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

  private static func uniqueFileUrl(in dir: URL, stem: String, ext: String) -> URL {
    let fm = FileManager.default
    var candidate = dir.appendingPathComponent("\(stem).\(ext)")
    if !fm.fileExists(atPath: candidate.path) {
      return candidate
    }
    for i in 2..<1000 {
      candidate = dir.appendingPathComponent("\(stem) (\(i)).\(ext)")
      if !fm.fileExists(atPath: candidate.path) {
        return candidate
      }
    }
    return dir.appendingPathComponent("\(stem)-\(UUID().uuidString.prefix(6)).\(ext)")
  }

  private func readClipboardMedia() -> [String: Any]? {
    let pb = NSPasteboard.general
    if let urls = pb.readObjects(forClasses: [NSURL.self], options: [
      .urlReadingFileURLsOnly: true
    ]) as? [URL], !urls.isEmpty {
      let paths = urls.map { $0.path }
      if !paths.isEmpty {
        return ["filePaths": paths]
      }
    }
    if let pngData = pb.data(forType: .png) {
      return [
        "bytes": FlutterStandardTypedData(bytes: pngData),
        "filename": "clipboard.png",
        "mimeType": "image/png",
      ]
    }
    if let tiffData = pb.data(forType: .tiff),
       let bitmap = NSBitmapImageRep(data: tiffData),
       let pngData = bitmap.representation(using: .png, properties: [:]) {
      return [
        "bytes": FlutterStandardTypedData(bytes: pngData),
        "filename": "clipboard.png",
        "mimeType": "image/png",
      ]
    }
    return nil
  }

  private func extractVideoFrames(path: String, maxFrames: Int, result: @escaping FlutterResult) {
    DispatchQueue.global(qos: .userInitiated).async {
      let url = URL(fileURLWithPath: path)
      let asset = AVURLAsset(url: url)
      let durationSec = CMTimeGetSeconds(asset.duration)
      guard durationSec.isFinite, durationSec > 0 else {
        DispatchQueue.main.async { result(nil) }
        return
      }

      let generator = AVAssetImageGenerator(asset: asset)
      generator.appliesPreferredTrackTransform = true
      generator.maximumSize = CGSize(width: 960, height: 960)
      generator.requestedTimeToleranceBefore = CMTime(seconds: 0.25, preferredTimescale: 600)
      generator.requestedTimeToleranceAfter = CMTime(seconds: 0.25, preferredTimescale: 600)

      let count = max(1, min(maxFrames, 6))
      var frames: [FlutterStandardTypedData] = []
      for i in 0..<count {
        let ratio = (Double(i) + 0.5) / Double(count)
        let t = CMTime(seconds: durationSec * ratio, preferredTimescale: 600)
        if let cgImage = try? generator.copyCGImage(at: t, actualTime: nil) {
          let rep = NSBitmapImageRep(cgImage: cgImage)
          if let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.78]) {
            frames.append(FlutterStandardTypedData(bytes: jpeg))
          }
        }
      }

      DispatchQueue.main.async {
        if frames.isEmpty {
          result(nil)
        } else {
          result([
            "durationSec": durationSec,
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
    cleanupStaleTempVideos()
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

  func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
    if hasSupportedDraggedFiles(sender) {
      desktopMediaChannel?.invokeMethod("onDragStateChanged", arguments: true)
      return .copy
    }
    return []
  }

  func draggingExited(_ sender: NSDraggingInfo?) {
    desktopMediaChannel?.invokeMethod("onDragStateChanged", arguments: false)
  }

  func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
    desktopMediaChannel?.invokeMethod("onDragStateChanged", arguments: false)
    let urls = readDraggedFileUrls(sender)
    if urls.isEmpty { return false }
    desktopMediaChannel?.invokeMethod("onFilesDropped", arguments: urls.map { $0.path })
    return true
  }

  private func readDraggedFileUrls(_ sender: NSDraggingInfo) -> [URL] {
    let pb = sender.draggingPasteboard
    return (pb.readObjects(forClasses: [NSURL.self], options: [
      .urlReadingFileURLsOnly: true
    ]) as? [URL]) ?? []
  }

  private func hasSupportedDraggedFiles(_ sender: NSDraggingInfo) -> Bool {
    return !readDraggedFileUrls(sender).isEmpty
  }

  private func handleLocalNotificationsCall(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    let center = UNUserNotificationCenter.current()
    switch call.method {
    case "requestPermission":
      center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
        DispatchQueue.main.async { result(granted) }
      }
    case "showNotification":
      guard let args = call.arguments as? [String: Any],
            let title = args["title"] as? String,
            let body = args["body"] as? String else {
        result(nil)
        return
      }
      let identifier = (args["id"] as? String) ?? UUID().uuidString
      let content = UNMutableNotificationContent()
      content.title = title
      content.body = body
      content.sound = .default
      let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
      center.add(request) { _ in
        DispatchQueue.main.async { result(nil) }
      }
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    if #available(macOS 11.0, *) {
      completionHandler([.banner, .sound])
    } else {
      completionHandler([.alert, .sound])
    }
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    DispatchQueue.main.async {
      NSApp.activate(ignoringOtherApps: true)
      self.makeKeyAndOrderFront(nil)
      completionHandler()
    }
  }
}

/// macOS 原生 AVAudioEngine + SFSpeechRecognizer 语音条录制/实时识别与回放控制器（零第三方插件）。
private final class PsyberVoiceController: NSObject, AVAudioPlayerDelegate {
  private let channel: FlutterMethodChannel
  private let stateLock = NSLock()

  private var audioEngine: AVAudioEngine?
  private var audioFile: AVAudioFile?
  private var tempAudioUrl: URL?
  private var speechRecognizer: SFSpeechRecognizer?
  private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
  private var recognitionTask: SFSpeechRecognitionTask?

  private(set) var isRecording = false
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
  private let redirectDelegate = PsyberMediaRedirectDelegate()
  private lazy var audioUrlSession: URLSession = {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = 25
    return URLSession(configuration: cfg, delegate: redirectDelegate, delegateQueue: nil)
  }()
  private let onAudioTakeover: (() -> Void)?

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
    let micGranted = AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
    let speechGranted = SFSpeechRecognizer.authorizationStatus() == .authorized
    return ["mic": micGranted, "speech": speechGranted]
  }

  private func requestPermissions(result: @escaping FlutterResult) {
    AVCaptureDevice.requestAccess(for: .audio) { micGranted in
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

    // 每次录音按需新建 AVAudioEngine，避免在首次麦克风授权前初始化的旧引擎引发 CoreAudio 异常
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
    // format 传 nil 让引擎按当前硬件实际格式回调，并在首帧按真实格式延迟建文件，避免首次授权或蓝牙切采样率崩溃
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
    if #available(macOS 13.0, *) {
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
      let movedOk: Bool
      var fileSize: Int64
      do {
        let vals = try tempUrl.resourceValues(forKeys: [.fileSizeKey])
        fileSize = Int64(vals.fileSize ?? 0)
        if fileSize <= 0 || fileSize > maxBytes {
          DispatchQueue.main.async {
            guard let self = self, self.playbackGeneration == gen else { return }
            self.downloadTask = nil
            self.resolvePendingAudioResult(FlutterError(code: fileSize <= 0 ? "EMPTY_AUDIO" : "FILE_TOO_LARGE", message: fileSize <= 0 ? "音频内容为空" : "音频文件过大", details: nil))
          }
          return
        }
        try? FileManager.default.removeItem(at: tempFile)
        try FileManager.default.moveItem(at: tempUrl, to: tempFile)
        movedOk = true
      } catch {
        movedOk = false
        fileSize = 0
        let msg = error.localizedDescription
        DispatchQueue.main.async {
          guard let self = self, self.playbackGeneration == gen else { return }
          self.downloadTask = nil
          self.resolvePendingAudioResult(FlutterError(code: "CACHE_ERROR", message: msg, details: nil))
        }
      }
      guard movedOk, fileSize > 0 else { return }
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

/// macOS 伴生余光感知采集器（Spec 08 Slice 2）：
/// - 全部基于沙盒安全的原生只读 Framework（CoreGraphics / AppKit / CoreAudio / CoreMediaIO / DistributedNotification）；
/// - 零权限弹窗、绝不读取窗口标题/网址/输入内容/音视频流；
/// - 仅向 Dart 侧提供原始粗状态，脱敏与防抖上报由 ClientPerceptionReporter 统一管控。
private final class PsyberMacPerceptionController {
  private let isPsyberVoiceRecording: () -> Bool
  private var observers: [NSObjectProtocol] = []
  private let stateLock = NSLock()

  private var musicState: String = "stopped" // playing | paused | stopped
  private var musicTitle: String?
  private var musicArtist: String?
  private var musicSource: String?
  private var musicUpdatedAtMs: Int64 = 0

  init(isPsyberVoiceRecording: @escaping () -> Bool) {
    self.isPsyberVoiceRecording = isPsyberVoiceRecording
    registerMusicObservers()
  }

  deinit {
    let center = DistributedNotificationCenter.default()
    for token in observers {
      center.removeObserver(token)
    }
  }

  func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "sampleMacPerception":
      collectSample(completion: result)
    case "getTimeZone":
      result(TimeZone.current.identifier)
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private func registerMusicObservers() {
    let center = DistributedNotificationCenter.default()
    let targets: [(Notification.Name, String)] = [
      (Notification.Name("com.apple.Music.playerInfo"), "apple_music"),
      (Notification.Name("com.apple.iTunes.playerInfo"), "apple_music"),
      (Notification.Name("com.spotify.client.PlaybackStateChanged"), "spotify"),
    ]
    for (name, sourceName) in targets {
      let token = center.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
        self?.handleMusicNotification(note, source: sourceName)
      }
      observers.append(token)
    }
  }

  private func handleMusicNotification(_ note: Notification, source: String) {
    guard let info = note.userInfo else { return }
    let rawState = (info["Player State"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let normalizedState: String
    switch rawState {
    case "playing":
      normalizedState = "playing"
    case "paused":
      normalizedState = "paused"
    case "stopped":
      normalizedState = "stopped"
    default:
      return
    }
    let title = (info["Name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let artist = (info["Artist"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

    stateLock.lock()
    musicState = normalizedState
    musicTitle = (title?.isEmpty == false) ? title : nil
    musicArtist = (artist?.isEmpty == false) ? artist : nil
    musicSource = source
    musicUpdatedAtMs = nowMs
    stateLock.unlock()
  }

  private func isMusicSourceAppRunning(_ source: String?, runningBundleIds: Set<String>) -> Bool {
    guard let source else { return false }
    switch source {
    case "apple_music":
      return runningBundleIds.contains("com.apple.Music") || runningBundleIds.contains("com.apple.iTunes")
    case "spotify":
      return runningBundleIds.contains("com.spotify.client")
    default:
      return true
    }
  }

  private func collectSample(completion: @escaping FlutterResult) {
    let idleRaw = CGEventSource.secondsSinceLastEventType(
      .combinedSessionState,
      eventType: CGEventType(rawValue: UInt32.max)!
    )
    let idleSec = (idleRaw.isFinite && idleRaw >= 0) ? Int(idleRaw.rounded(.down)) : 0

    let frontApp = NSWorkspace.shared.frontmostApplication
    let frontBundleId = frontApp?.bundleIdentifier ?? ""
    var locked = frontBundleId == "com.apple.loginwindow"
    if !locked, let sessionDict = CGSessionCopyCurrentDictionary() as? [String: Any] {
      if let flag = sessionDict["CGSSessionScreenIsLocked"] as? Bool {
        locked = flag
      } else if let num = sessionDict["CGSSessionScreenIsLocked"] as? NSNumber {
        locked = num.boolValue
      }
    }

    let appName: String? = locked ? nil : frontApp?.localizedName
    let tzId = TimeZone.current.identifier
    let psyberRecording = isPsyberVoiceRecording()

    // 若外部音乐 App 在播放中直接退出/强退，系统不一定补发 Stopped 通知；核对进程存活防状态卡死
    let runningBundleIds = Set(
      NSWorkspace.shared.runningApplications.compactMap { $0.bundleIdentifier }
    )
    stateLock.lock()
    if musicState != "stopped",
       !isMusicSourceAppRunning(musicSource, runningBundleIds: runningBundleIds) {
      musicState = "stopped"
      musicTitle = nil
      musicArtist = nil
      musicUpdatedAtMs = Int64(Date().timeIntervalSince1970 * 1000)
    }
    let mState = musicState
    let mTitle = musicTitle
    let mArtist = musicArtist
    let mSource = musicSource
    let mUpdatedAtMs = musicUpdatedAtMs
    stateLock.unlock()

    // CoreAudio / CoreMediaIO 硬件状态查询放到后台队列，避免蓝牙切麦或连续互通相机唤醒时阻塞主线程
    DispatchQueue.global(qos: .utility).async { [weak self] in
      let micActive = !psyberRecording && (self?.isAnyAudioInputRunning() ?? false)
      let camActive = self?.isAnyCameraRunning() ?? false
      let inCall = micActive || camActive

      var payload: [String: Any] = [
        "idleSec": idleSec,
        "locked": locked,
        "inCall": inCall,
        "timezone": tzId,
      ]
      if let appName, !appName.isEmpty {
        payload["appName"] = appName
      }
      if mUpdatedAtMs > 0 {
        var musicDict: [String: Any] = [
          "state": mState,
          "updatedAtMs": mUpdatedAtMs,
        ]
        if let mTitle { musicDict["title"] = mTitle }
        if let mArtist { musicDict["artist"] = mArtist }
        if let mSource { musicDict["source"] = mSource }
        payload["music"] = musicDict
      }
      DispatchQueue.main.async {
        completion(payload)
      }
    }
  }

  /// 通过 CoreAudio 只读硬件运行标志位判断是否有应用占用麦克风（零权限弹窗、不触碰音频流）。
  /// - macOS 14.2+ 优先按进程级 `kAudioProcessPropertyIsRunningInput` 判断，排除 CoreSpeech/Siri/听写/录屏等系统后台进程与自身进程，
  ///   并叠加硬件运行态双重校验，同时避免 AirPods 放歌与“嘿 Siri”低功耗通道误报通话；
  /// - 旧系统回落到仅检测纯输入设备（不含输出流），同样避免听歌/看视频触发误报。
  private func isAnyAudioInputRunning() -> Bool {
    if #available(macOS 14.2, *) {
      if let processInputActive = isAnyProcessAudioInputRunning() {
        return processInputActive && hasAnyInputDeviceRunning(allowDuplex: true)
      }
    }
    return hasAnyInputDeviceRunning(allowDuplex: false)
  }

  private func hasAnyInputDeviceRunning(allowDuplex: Bool) -> Bool {

    var devicesAddr = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyDevices,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: 0
    )
    var dataSize: UInt32 = 0
    let sysObj = AudioObjectID(kAudioObjectSystemObject)
    guard AudioObjectGetPropertyDataSize(sysObj, &devicesAddr, 0, nil, &dataSize) == noErr,
          dataSize > 0 else {
      return false
    }
    let count = Int(dataSize) / MemoryLayout<AudioDeviceID>.size
    var deviceIds = [AudioDeviceID](repeating: 0, count: count)
    guard AudioObjectGetPropertyData(sysObj, &devicesAddr, 0, nil, &dataSize, &deviceIds) == noErr else {
      return false
    }

    for devId in deviceIds {
      var inputStreamsAddr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreams,
        mScope: kAudioDevicePropertyScopeInput,
        mElement: 0
      )
      var inputStreamsSize: UInt32 = 0
      guard AudioObjectGetPropertyDataSize(devId, &inputStreamsAddr, 0, nil, &inputStreamsSize) == noErr,
            inputStreamsSize >= UInt32(MemoryLayout<AudioStreamID>.size) else {
        continue
      }

      if !allowDuplex {
        // 旧系统无进程级查询时跳过同时含输出流的双工设备，防止 Global 标志在仅播放音频时误报通话占用
        var outputStreamsAddr = AudioObjectPropertyAddress(
          mSelector: kAudioDevicePropertyStreams,
          mScope: kAudioDevicePropertyScopeOutput,
          mElement: 0
        )
        var outputStreamsSize: UInt32 = 0
        if AudioObjectGetPropertyDataSize(devId, &outputStreamsAddr, 0, nil, &outputStreamsSize) == noErr,
           outputStreamsSize >= UInt32(MemoryLayout<AudioStreamID>.size) {
          continue
        }
      }

      var runningAddr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: 0
      )
      var running: UInt32 = 0
      var runningSize = UInt32(MemoryLayout<UInt32>.size)
      if AudioObjectGetPropertyData(devId, &runningAddr, 0, nil, &runningSize, &running) == noErr,
         running != 0 {
        return true
      }
    }
    return false
  }

  /// 忽略不会代表“通话/会议”的系统后台语音唤醒、听写、辅助声音识别、录屏进程及自身进程。
  /// 保留 FaceTime / avconferenced / 微信 / Zoom / 腾讯会议 / 浏览器等真实通话应用。
  private static func shouldIgnoreAudioInputProcess(pid: pid_t, bundleId: String) -> Bool {
    if pid == getpid() {
      return true
    }
    let lower = bundleId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if lower.isEmpty {
      return false
    }
    let ignoredExact: Set<String> = [
      "com.apple.corespeech",
      "com.apple.heard",
      "com.apple.screencaptureui",
      "com.apple.replayd",
      "com.apple.siri",
    ]
    if ignoredExact.contains(lower) {
      return true
    }
    let ignoredPrefixes = [
      "com.apple.corespeech.",
      "com.apple.siri.",
      "com.apple.assistant",
      "com.apple.speech.",
      "com.apple.accessibility.",
      "com.apple.sounddetection",
      "com.apple.voicecontrol",
    ]
    return ignoredPrefixes.contains { lower.hasPrefix($0) }
  }

  @available(macOS 14.2, *)
  private func isAnyProcessAudioInputRunning() -> Bool? {
    var listAddr = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyProcessObjectList,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: 0
    )
    var dataSize: UInt32 = 0
    let sysObj = AudioObjectID(kAudioObjectSystemObject)
    guard AudioObjectGetPropertyDataSize(sysObj, &listAddr, 0, nil, &dataSize) == noErr else {
      return nil
    }
    if dataSize == 0 {
      return false
    }
    let count = Int(dataSize) / MemoryLayout<AudioObjectID>.size
    var processIds = [AudioObjectID](repeating: 0, count: count)
    guard AudioObjectGetPropertyData(sysObj, &listAddr, 0, nil, &dataSize, &processIds) == noErr else {
      return nil
    }

    var inputAddr = AudioObjectPropertyAddress(
      mSelector: kAudioProcessPropertyIsRunningInput,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: 0
    )
    var pidAddr = AudioObjectPropertyAddress(
      mSelector: kAudioProcessPropertyPID,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: 0
    )
    var bundleAddr = AudioObjectPropertyAddress(
      mSelector: kAudioProcessPropertyBundleID,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: 0
    )
    for procId in processIds {
      var runningInput: UInt32 = 0
      var size = UInt32(MemoryLayout<UInt32>.size)
      guard AudioObjectGetPropertyData(procId, &inputAddr, 0, nil, &size, &runningInput) == noErr,
            runningInput != 0 else {
        continue
      }

      var pid: pid_t = 0
      var pidSize = UInt32(MemoryLayout<pid_t>.size)
      _ = AudioObjectGetPropertyData(procId, &pidAddr, 0, nil, &pidSize, &pid)

      var bundleIdRef: Unmanaged<CFString>?
      var bundleSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
      var bundleId = ""
      if AudioObjectGetPropertyData(procId, &bundleAddr, 0, nil, &bundleSize, &bundleIdRef) == noErr,
         let cfStr = bundleIdRef?.takeRetainedValue() {
        bundleId = cfStr as String
      }

      if Self.shouldIgnoreAudioInputProcess(pid: pid, bundleId: bundleId) {
        continue
      }
      return true
    }
    return false
  }

  /// 通过 CoreMediaIO 只读硬件运行标志位判断摄像头是否正在使用（零权限弹窗、不触碰画面）。
  private func isAnyCameraRunning() -> Bool {
    var devicesAddr = CMIOObjectPropertyAddress(
      mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyDevices),
      mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
      mElement: CMIOObjectPropertyElement(0)
    )
    var dataSize: UInt32 = 0
    let sysObj = CMIOObjectID(kCMIOObjectSystemObject)
    guard CMIOObjectGetPropertyDataSize(sysObj, &devicesAddr, 0, nil, &dataSize) == noErr,
          dataSize > 0 else {
      return false
    }
    let count = Int(dataSize) / MemoryLayout<CMIODeviceID>.size
    var deviceIds = [CMIODeviceID](repeating: 0, count: count)
    var dataUsed: UInt32 = 0
    guard CMIOObjectGetPropertyData(sysObj, &devicesAddr, 0, nil, dataSize, &dataUsed, &deviceIds) == noErr else {
      return false
    }

    for devId in deviceIds {
      var runningAddr = CMIOObjectPropertyAddress(
        mSelector: CMIOObjectPropertySelector(kCMIODevicePropertyDeviceIsRunningSomewhere),
        mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
        mElement: CMIOObjectPropertyElement(0)
      )
      var running: UInt32 = 0
      var used: UInt32 = 0
      let size = UInt32(MemoryLayout<UInt32>.size)
      if CMIOObjectGetPropertyData(devId, &runningAddr, 0, nil, size, &used, &running) == noErr,
         running != 0 {
        return true
      }
    }
    return false
  }
}

final class PsyberMacMusicPlayerController {
  private let channel: FlutterMethodChannel
  private var player: AVPlayer?
  private var timeObserver: Any?
  private var endObserver: NSObjectProtocol?
  private var failObserver: NSObjectProtocol?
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
  private var artworkCache: [String: NSImage] = [:]
  private var artworkCacheOrder: [String] = []
  private var currentArtworkUrl: String?
  private var artworkTask: URLSessionDataTask?
  private let maxArtworkCacheEntries = 24
  private let maxArtworkBytes = 5 * 1024 * 1024

  init(channel: FlutterMethodChannel) {
    self.channel = channel
  }

  deinit {
    artworkTask?.cancel()
    artworkTask = nil
    teardownPlayer()
    stopNoiseEngine()
    if #available(macOS 10.12.2, *) {
      for (cmd, token) in remoteTargetTokens {
        cmd.removeTarget(token)
      }
    }
    remoteTargetTokens.removeAll()
  }

  func pauseForExternalAudio() {
    guard isPlaybackActive else { return }
    pausePlayback()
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
    configureRemoteCommandsIfNeeded()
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
    configureRemoteCommandsIfNeeded()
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
        default:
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
    if #available(macOS 10.12.2, *) {
      MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
      MPNowPlayingInfoCenter.default().playbackState = .stopped
    }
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
    guard #available(macOS 10.12.2, *) else { return }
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
    guard #available(macOS 10.12.2, *) else { return }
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
    guard #available(macOS 10.12.2, *) else { return }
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
    if #available(macOS 10.12.2, *) {
      if let coverUrl, let cached = artworkCache[coverUrl], cached.size.width > 0, cached.size.height > 0 {
        info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: cached.size) { _ in cached }
      }
    }
    lastMeta = info
    if #available(macOS 10.12.2, *) {
      MPNowPlayingInfoCenter.default().nowPlayingInfo = info
      MPNowPlayingInfoCenter.default().playbackState = isPlaying ? .playing : .paused
    }
    loadNowPlayingArtworkIfNeeded(coverUrl: coverUrl)
  }

  private func loadNowPlayingArtworkIfNeeded(coverUrl: String?) {
    guard #available(macOS 10.12.2, *) else { return }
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
      var decoded: NSImage?
      if error == nil,
         let http = response as? HTTPURLResponse,
         (200...299).contains(http.statusCode),
         let data, !data.isEmpty, data.count <= maxBytes {
        let contentType = (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
        let isRasterImage = contentType.isEmpty ||
          (contentType.hasPrefix("image/") && !contentType.hasPrefix("image/svg"))
        if isRasterImage,
           let image = NSImage(data: data),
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
    if #available(macOS 10.12.2, *) {
      MPNowPlayingInfoCenter.default().nowPlayingInfo = lastMeta
      MPNowPlayingInfoCenter.default().playbackState = isPlaying ? .playing : .paused
    }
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
    if #available(macOS 10.12.2, *) {
      MPNowPlayingInfoCenter.default().nowPlayingInfo = lastMeta
      MPNowPlayingInfoCenter.default().playbackState = isPlaying ? .playing : .paused
    }
  }

  private func emitEvent(_ payload: [String: Any]) {
    DispatchQueue.main.async { [weak self] in
      self?.channel.invokeMethod("onMusicEvent", arguments: payload)
    }
  }
}

// MARK: - Apple 原生离线翻译桥接（macOS 15+ Translation 框架，零第三方依赖）

private final class PsyberMacTranslationController {
  private weak var window: NSWindow?
  private var backendStorage: AnyObject?

  init(window: NSWindow) {
    self.window = window
  }

  func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "isSupported":
      #if canImport(Translation)
      if #available(macOS 15.0, *) {
        result(true)
        return
      }
      #endif
      result(false)
    case "translate":
      guard let args = call.arguments as? [String: Any],
            let text = args["text"] as? String else {
        result(FlutterError(code: "INVALID_ARGS", message: "缺少待翻译文本", details: nil))
        return
      }
      let target = ((args["target"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines))
      let targetLocale = (target?.isEmpty == false) ? target! : "zh-Hans"
      #if canImport(Translation)
      if #available(macOS 15.0, *) {
        DispatchQueue.main.async { [weak self] in
          guard let self else {
            result(FlutterError(code: "CANCELLED", message: "翻译已取消", details: nil))
            return
          }
          let backend: PsyberMacTranslationBackend
          if let existing = self.backendStorage as? PsyberMacTranslationBackend {
            backend = existing
          } else {
            backend = PsyberMacTranslationBackend(window: self.window)
            self.backendStorage = backend
          }
          backend.translate(text: text, targetLocale: targetLocale, result: result)
        }
        return
      }
      #endif
      result(FlutterError(code: "UNSUPPORTED_OS", message: "需要 macOS 15 及以上系统才支持苹果原生翻译", details: nil))
    default:
      result(FlutterMethodNotImplemented)
    }
  }
}

#if canImport(Translation)
@available(macOS 15.0, *)
private final class PsyberNonInteractiveHostingView<Content: View>: NSHostingView<Content> {
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

@available(macOS 15.0, *)
@MainActor
private final class PsyberMacTranslationCoordinator: ObservableObject {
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

@available(macOS 15.0, *)
private struct PsyberMacTranslationHostView: View {
  @ObservedObject var coordinator: PsyberMacTranslationCoordinator

  var body: some View {
    Color.clear
      .frame(width: 1, height: 1)
      .translationTask(coordinator.configuration) { session in
        await coordinator.performTranslation(session: session)
      }
  }
}

@available(macOS 15.0, *)
@MainActor
private final class PsyberMacTranslationBackend {
  private weak var window: NSWindow?
  private let coordinator = PsyberMacTranslationCoordinator()
  private var hostView: NSView?

  init(window: NSWindow?) {
    self.window = window
  }

  private func ensureMounted() {
    guard hostView == nil, let contentView = window?.contentView else { return }
    let hv = PsyberNonInteractiveHostingView(rootView: PsyberMacTranslationHostView(coordinator: coordinator))
    hv.frame = NSRect(x: 0, y: 0, width: 1, height: 1)
    hv.alphaValue = 0.01
    contentView.addSubview(hv)
    hostView = hv
  }

  func translate(text: String, targetLocale: String, result: @escaping FlutterResult) {
    ensureMounted()
    coordinator.start(text: text, targetLocale: targetLocale, result: result)
  }
}
#endif

// MARK: - 原生 AVKit 视频弹窗播放（零第三方插件）

private final class PsyberMacVideoPlayerController: NSObject, NSWindowDelegate {
  private weak var parentWindow: NSWindow?
  private let onAudioTakeover: (() -> Void)?
  private var playerWindow: NSWindow?
  private var playerView: AVPlayerView?
  private var player: AVPlayer?
  private var downloadTask: URLSessionDownloadTask?
  private var playGeneration: Int = 0
  private var pendingVideoResult: FlutterResult?
  private let redirectDelegate = PsyberMediaRedirectDelegate()
  private lazy var videoSession: URLSession = {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = 30
    cfg.timeoutIntervalForResource = 180
    return URLSession(configuration: cfg, delegate: redirectDelegate, delegateQueue: nil)
  }()

  init(parentWindow: NSWindow?, onAudioTakeover: (() -> Void)? = nil) {
    self.parentWindow = parentWindow
    self.onAudioTakeover = onAudioTakeover
    super.init()
  }

  private func resolvePendingVideoResult(_ value: Any?) {
    guard let cb = pendingVideoResult else { return }
    pendingVideoResult = nil
    cb(value)
  }

  func playVideo(
    urlString: String,
    token: String,
    mediaHash: String,
    mimeType: String?,
    bypassCache: Bool = false,
    result: @escaping FlutterResult
  ) {
    playGeneration &+= 1
    let gen = playGeneration
    downloadTask?.cancel()
    downloadTask = nil
    resolvePendingVideoResult(false)

    let cacheDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
      .appendingPathComponent("psyber_videos", isDirectory: true)
    try? FileManager.default.createDirectory(at: cacheDir, withIntermediateDirectories: true)
    let safeHash = psyberStableCacheHash(mediaHash)
    let ext = Self.fileExtension(for: mimeType)
    let localFile = cacheDir.appendingPathComponent("\(safeHash).\(ext)")

    if !bypassCache,
       FileManager.default.fileExists(atPath: localFile.path),
       let size = (try? localFile.resourceValues(forKeys: [.fileSizeKey]).fileSize),
       size > 0 {
      presentLocalVideo(fileUrl: localFile, result: result)
      return
    }

    guard let remoteUrl = URL(string: urlString), psyberIsAllowedHttpUrl(remoteUrl) else {
      result(false)
      return
    }
    pendingVideoResult = result
    var request = URLRequest(url: remoteUrl)
    if !token.isEmpty {
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    let tempFile = cacheDir.appendingPathComponent("tmp_\(UUID().uuidString).\(ext)")
    let maxBytes: Int64 = 120 * 1024 * 1024
    let task = videoSession.downloadTask(with: request) { [weak self] tempUrl, response, error in
      guard error == nil,
            let http = response as? HTTPURLResponse,
            (200...299).contains(http.statusCode),
            (response?.expectedContentLength ?? 0) <= maxBytes,
            let tempUrl = tempUrl else {
        DispatchQueue.main.async {
          guard let self = self, self.playGeneration == gen else { return }
          self.downloadTask = nil
          self.resolvePendingVideoResult(false)
        }
        return
      }
      do {
        let size = Int64((try tempUrl.resourceValues(forKeys: [.fileSizeKey])).fileSize ?? 0)
        guard size > 0, size <= maxBytes else {
          DispatchQueue.main.async {
            guard let self = self, self.playGeneration == gen else { return }
            self.downloadTask = nil
            self.resolvePendingVideoResult(false)
          }
          return
        }
        try? FileManager.default.removeItem(at: tempFile)
        try FileManager.default.moveItem(at: tempUrl, to: tempFile)
      } catch {
        DispatchQueue.main.async {
          guard let self = self, self.playGeneration == gen else { return }
          self.downloadTask = nil
          self.resolvePendingVideoResult(false)
        }
        return
      }
      DispatchQueue.main.async {
        guard let self = self, self.playGeneration == gen else {
          try? FileManager.default.removeItem(at: tempFile)
          return
        }
        do {
          try? FileManager.default.removeItem(at: localFile)
          try FileManager.default.moveItem(at: tempFile, to: localFile)
          self.downloadTask = nil
          self.presentLocalVideo(fileUrl: localFile) { value in
            self.resolvePendingVideoResult(value)
          }
        } catch {
          try? FileManager.default.removeItem(at: tempFile)
          self.downloadTask = nil
          self.resolvePendingVideoResult(false)
        }
      }
    }
    downloadTask = task
    task.resume()
  }

  private func presentLocalVideo(fileUrl: URL, result: @escaping FlutterResult) {
    onAudioTakeover?()
    player?.pause()

    let newPlayer = AVPlayer(url: fileUrl)
    self.player = newPlayer

    let window: NSWindow
    let pv: AVPlayerView
    if let existingWindow = playerWindow, let existingView = playerView {
      window = existingWindow
      pv = existingView
    } else {
      let rect = NSRect(x: 0, y: 0, width: 780, height: 500)
      let win = NSWindow(
        contentRect: rect,
        styleMask: [.titled, .closable, .miniaturizable, .resizable],
        backing: .buffered,
        defer: false
      )
      win.title = "视频"
      win.isReleasedWhenClosed = false
      win.backgroundColor = .black
      win.minSize = NSSize(width: 360, height: 240)
      win.delegate = self
      let view = AVPlayerView(frame: rect)
      view.autoresizingMask = [.width, .height]
      view.controlsStyle = .floating
      view.showsFullScreenToggleButton = true
      win.contentView = view
      if let parent = parentWindow {
        let pf = parent.frame
        let origin = NSPoint(
          x: pf.midX - rect.width / 2,
          y: pf.midY - rect.height / 2
        )
        win.setFrameOrigin(origin)
      } else {
        win.center()
      }
      self.playerWindow = win
      self.playerView = view
      window = win
      pv = view
    }

    pv.player = newPlayer
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    newPlayer.play()
    result(true)
  }

  func windowWillClose(_ notification: Notification) {
    player?.pause()
    player?.replaceCurrentItem(with: nil)
    playerView?.player = nil
    player = nil
  }

  private static func fileExtension(for mimeType: String?) -> String {
    let lower = (mimeType ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if lower.contains("quicktime") || lower.contains("mov") { return "mov" }
    if lower.contains("webm") { return "webm" }
    if lower.contains("x-m4v") || lower.contains("m4v") { return "m4v" }
    return "mp4"
  }
}

/// 防止媒体下载在发生跨源 HTTP 重定向时把 Bearer Token 透传给第三方域。
private final class PsyberMediaRedirectDelegate: NSObject, URLSessionTaskDelegate {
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

/// 规避 Flutter 3.50.4 macOS 引擎的无障碍桥接问题：
/// 第三方输入法（如微信输入法）启用 AX 通道后，首次在输入框敲拼音触发 `VALUE_CHANGED` /
/// `DOCUMENT_SELECTION_CHANGED` 时，`AccessibilityBridgeMac` 会调用 `-[FlutterTextField startEditing]`；
/// 该方法在 `currentEditor != _plugin`（冷启动首次或失焦切换空间再回来）时执行 `[self selectText:self]`
/// 重绑 field editor，打断正在进行中的 IME 组字并把首字母直接上屏。
/// 这里仅在 `FlutterTextInputPlugin` 当前处于 `hasMarkedText == true`（组字中）时跳过这次接管，
/// 待用户选词完成（`hasMarkedText == false`）后的下一次事件再正常绑定。
/// 上游修复 Flutter macOS `FlutterTextField.startEditing` 后即可移除。
private enum PsyberMacIMEStartEditingGuard {
  private static var installed = false

  static func installIfNeeded() {
    guard !installed else { return }
    installed = true

    guard let textFieldClass = NSClassFromString("FlutterTextField"),
          let inputPluginClass = NSClassFromString("FlutterTextInputPlugin") else {
      return
    }
    let selector = NSSelectorFromString("startEditing")
    guard let method = class_getInstanceMethod(textFieldClass, selector) else {
      return
    }

    typealias StartEditingIMP = @convention(c) (AnyObject, Selector) -> Void
    let originalIMP = method_getImplementation(method)
    let original = unsafeBitCast(originalIMP, to: StartEditingIMP.self)

    let block: @convention(block) (AnyObject) -> Void = { target in
      if let field = target as? NSTextField,
         let win = field.window ?? NSApp.keyWindow,
         let responder = win.firstResponder,
         responder.isKind(of: inputPluginClass),
         field.currentEditor() !== responder,
         let inputClient = responder as? NSTextInputClient,
         inputClient.hasMarkedText() {
        #if DEBUG
        NSLog("[Psyber] deferred FlutterTextField.startEditing while IME hasMarkedText")
        #endif
        return
      }
      original(target, selector)
    }

    method_setImplementation(method, imp_implementationWithBlock(block))
  }
}

// MARK: - 原生受控沙盒文件预览（HTML / SVG / PDF / QuickLook，零第三方插件）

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
        if ch == 0x3E { return i + 1 } // '>'
        if !isAttrWhitespace(ch) && ch != 0x2F { state = .inName }
      case .inName:
        if ch == 0x3E { return i + 1 }
        if ch == 0x3D { state = .beforeValue } // '='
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
      if (ch >= 0x41 && ch <= 0x5A) {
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
    guard idx < len, utf16.character(at: idx) == 0x3C else { // '<'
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
      html, body { background: \(bg); color: \(fg); font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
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

private final class PsyberMacFilePreviewController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, QLPreviewPanelDataSource {
  private weak var parentWindow: NSWindow?
  private var webPreviewWindow: NSWindow?
  private var interactiveWebView: WKWebView?
  private var interactiveWebKind: String = "html"
  private var pdfPreviewWindow: NSWindow?
  private var pdfView: PDFView?
  private var quickLookItemUrl: URL?
  private var snapshotJob: PsyberMacWebSnapshotJob?
  private var previewOpenGeneration: UInt64 = 0
  private let redirectDelegate = PsyberMediaRedirectDelegate()
  private lazy var urlSession: URLSession = {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = 25
    return URLSession(configuration: cfg, delegate: redirectDelegate, delegateQueue: nil)
  }()

  init(parentWindow: NSWindow?) {
    self.parentWindow = parentWindow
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
        size: NSSize(width: max(240, min(1200, width)), height: max(180, min(900, height))),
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
      let preferQuickLook = args["preferQuickLook"] as? Bool ?? true
      openQuickLookOrSystem(
        urlString: urlStr,
        token: token,
        filename: filename,
        preferQuickLook: preferQuickLook,
        result: result
      )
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
    return psyberInjectCspIntoHtml(content, cspMeta: cspMeta, bg: bg, fg: fg, viewportMeta: "")
  }

  static func makeSandboxedWebConfig(allowJavaScript: Bool = true) -> WKWebViewConfiguration {
    let cfg = WKWebViewConfiguration()
    cfg.websiteDataStore = .nonPersistent()
    cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
    if #available(macOS 11.0, *) {
      cfg.defaultWebpagePreferences.allowsContentJavaScript = allowJavaScript
    }
    return cfg
  }

  private func renderWebSnapshot(
    content: String,
    kind: String,
    isDark: Bool,
    size: NSSize,
    result: @escaping FlutterResult
  ) {
    DispatchQueue.main.async {
      self.snapshotJob?.cancel()
      let html = Self.buildSandboxedHtml(content: content, kind: kind, isDark: isDark)
      let job = PsyberMacWebSnapshotJob(
        html: html,
        size: size,
        isDark: isDark,
        allowJavaScript: kind != "svg"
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
      let allowJs = kind != "svg"
      let html = Self.buildSandboxedHtml(content: content, kind: kind, isDark: isDark)
      let win: NSWindow
      let webView: WKWebView
      if let existing = self.webPreviewWindow,
         let existingWeb = self.interactiveWebView,
         self.interactiveWebKind == kind {
        win = existing
        webView = existingWeb
      } else {
        if let existing = self.webPreviewWindow {
          existing.orderOut(nil)
          self.interactiveWebView?.stopLoading()
          self.interactiveWebView?.loadHTMLString("", baseURL: nil)
        }
        let rect = NSRect(x: 0, y: 0, width: 820, height: 600)
        let w = NSWindow(
          contentRect: rect,
          styleMask: [.titled, .closable, .miniaturizable, .resizable],
          backing: .buffered,
          defer: false
        )
        w.isReleasedWhenClosed = false
        w.minSize = NSSize(width: 420, height: 320)
        w.delegate = self
        let wv = WKWebView(frame: rect, configuration: Self.makeSandboxedWebConfig(allowJavaScript: allowJs))
        wv.autoresizingMask = [.width, .height]
        wv.navigationDelegate = self
        wv.uiDelegate = self
        w.contentView = wv
        if let parent = self.parentWindow {
          let pf = parent.frame
          w.setFrameOrigin(NSPoint(x: pf.midX - rect.width / 2, y: pf.midY - rect.height / 2))
        } else {
          w.center()
        }
        self.webPreviewWindow = w
        self.interactiveWebView = wv
        self.interactiveWebKind = kind
        win = w
        webView = wv
      }
      win.title = "\(title)（离线沙盒预览）"
      win.backgroundColor = isDark
        ? NSColor(calibratedRed: 0.16, green: 0.16, blue: 0.15, alpha: 1)
        : NSColor.white
      psyberAttachOfflineRuleList(to: webView) {
        webView.loadHTMLString(html, baseURL: nil)
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        result(true)
      }
    }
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

  private func cacheDirectory() -> URL {
    let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
      .appendingPathComponent("psyber_file_previews", isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  private func prunePreviewCacheIfNeeded(in dir: URL) {
    DispatchQueue.global(qos: .background).async {
      let fm = FileManager.default
      guard let entries = try? fm.contentsOfDirectory(
        at: dir,
        includingPropertiesForKeys: [.contentModificationDateKey],
        options: [.skipsHiddenFiles]
      ) else { return }
      let cutoff = Date().addingTimeInterval(-7 * 86_400)
      for entry in entries {
        if let mod = (try? entry.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate,
           mod < cutoff {
          try? fm.removeItem(at: entry)
        }
      }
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
    let rootDir = cacheDirectory()
    prunePreviewCacheIfNeeded(in: rootDir)
    let safeName = psyberSanitizePreviewFilename(filename)
    let subDir = rootDir.appendingPathComponent(psyberStableCacheHash(urlString + "|" + filename), isDirectory: true)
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
    urlSession.downloadTask(with: req) { tempUrl, response, error in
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
        guard let doc = PDFDocument(url: fileUrl), let firstPage = doc.page(at: 0) else {
          DispatchQueue.main.async { result(nil) }
          return
        }
        let rawBounds = firstPage.bounds(for: .mediaBox)
        let rotated = abs(firstPage.rotation) % 180 != 0
        let pageW = rotated ? rawBounds.height : rawBounds.width
        let pageH = rotated ? rawBounds.width : rawBounds.height
        let targetW = max(240.0, min(1000.0, width))
        let aspect = pageW > 0 ? (pageH / pageW) : 1.414
        let targetSize = NSSize(width: targetW, height: max(200.0, min(1200.0, targetW * aspect)))
        let image = firstPage.thumbnail(of: targetSize, for: .mediaBox)
        let pageCount = doc.pageCount
        guard let tiff = image.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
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
          guard let self = self, self.previewOpenGeneration == gen else {
            result(false)
            return
          }
          let win: NSWindow
          let pv: PDFView
          if let existing = self.pdfPreviewWindow, let existingPv = self.pdfView {
            win = existing
            pv = existingPv
          } else {
            let rect = NSRect(x: 0, y: 0, width: 840, height: 680)
            let w = NSWindow(
              contentRect: rect,
              styleMask: [.titled, .closable, .miniaturizable, .resizable],
              backing: .buffered,
              defer: false
            )
            w.isReleasedWhenClosed = false
            w.minSize = NSSize(width: 440, height: 360)
            w.delegate = self
            let view = PDFView(frame: rect)
            view.autoresizingMask = [.width, .height]
            view.autoScales = true
            view.displayMode = .singlePageContinuous
            view.displaysPageBreaks = true
            w.contentView = view
            if let parent = self.parentWindow {
              let pf = parent.frame
              w.setFrameOrigin(NSPoint(x: pf.midX - rect.width / 2, y: pf.midY - rect.height / 2))
            } else {
              w.center()
            }
            self.pdfPreviewWindow = w
            self.pdfView = view
            win = w
            pv = view
          }
          win.title = "\(title)（共 \(doc.pageCount) 页）"
          pv.document = doc
          win.makeKeyAndOrderFront(nil)
          NSApp.activate(ignoringOtherApps: true)
          result(true)
        }
      }
    }
  }

  private func openQuickLookOrSystem(
    urlString: String,
    token: String,
    filename: String,
    preferQuickLook: Bool,
    result: @escaping FlutterResult
  ) {
    if psyberIsUnsafeSystemOpenFilename(filename) {
      result(false)
      return
    }
    previewOpenGeneration &+= 1
    let gen = previewOpenGeneration
    downloadToCache(urlString: urlString, token: token, filename: filename) { [weak self] localUrl in
      guard let self = self, self.previewOpenGeneration == gen, let fileUrl = localUrl else {
        result(false)
        return
      }
      if preferQuickLook, let panel = QLPreviewPanel.shared() {
        self.quickLookItemUrl = fileUrl
        panel.dataSource = self
        panel.reloadData()
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        result(true)
        return
      }
      let ok = NSWorkspace.shared.open(fileUrl)
      result(ok)
    }
  }

  func numberOfPreviewItems(in panel: QLPreviewPanel!) -> Int {
    return quickLookItemUrl == nil ? 0 : 1
  }

  func previewPanel(_ panel: QLPreviewPanel!, previewItemAt index: Int) -> (any QLPreviewItem)! {
    return quickLookItemUrl as NSURL?
  }

  func windowWillClose(_ notification: Notification) {
    guard let closedWin = notification.object as? NSWindow else { return }
    if closedWin === webPreviewWindow {
      interactiveWebView?.loadHTMLString("", baseURL: nil)
    } else if closedWin === pdfPreviewWindow {
      pdfView?.document = nil
    }
  }
}

private final class PsyberMacWebSnapshotJob: NSObject, WKNavigationDelegate, WKUIDelegate {
  private let html: String
  private let size: NSSize
  private let isDark: Bool
  private let allowJavaScript: Bool
  private var completion: ((Data?) -> Void)?
  private var offscreenWindow: NSWindow?
  private var webView: WKWebView?
  private var timeoutWorkItem: DispatchWorkItem?
  private var finished = false

  init(html: String, size: NSSize, isDark: Bool, allowJavaScript: Bool = true, completion: @escaping (Data?) -> Void) {
    self.html = html
    self.size = size
    self.isDark = isDark
    self.allowJavaScript = allowJavaScript
    self.completion = completion
    super.init()
  }

  func start() {
    let rect = NSRect(origin: .zero, size: size)
    let wv = WKWebView(frame: rect, configuration: PsyberMacFilePreviewController.makeSandboxedWebConfig(allowJavaScript: allowJavaScript))
    wv.navigationDelegate = self
    wv.uiDelegate = self
    let win = NSWindow(
      contentRect: rect,
      styleMask: [.borderless],
      backing: .buffered,
      defer: false
    )
    win.isReleasedWhenClosed = false
    win.alphaValue = 0.0
    win.backgroundColor = isDark
      ? NSColor(calibratedRed: 0.16, green: 0.16, blue: 0.15, alpha: 1)
      : NSColor.white
    win.contentView = wv
    win.setFrameOrigin(NSPoint(x: -10000, y: -10000))
    win.orderBack(nil)
    self.offscreenWindow = win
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
      cfg.rect = NSRect(origin: .zero, size: self.size)
      wv.takeSnapshot(with: cfg) { [weak self] image, _ in
        guard let self = self else { return }
        guard let img = image,
              let tiff = img.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
          self.finish(with: nil)
          return
        }
        self.finish(with: png)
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
    webView = nil
    offscreenWindow?.orderOut(nil)
    offscreenWindow?.contentView = nil
    offscreenWindow = nil
    let cb = completion
    completion = nil
    cb?(data)
  }
}
