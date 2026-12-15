import Carbon.HIToolbox
import Cocoa
import FlutterMacOS
import SwiftUI

// MARK: - Data Models

struct OverlayStickerItem: Identifiable, Equatable {
  let id: String
  let label: String
  let url: String
}

struct OverlayMessageItem: Identifiable, Equatable {
  let id: String
  let role: String // "user" | "assistant"
  let text: String
  let stickers: [OverlayStickerItem]
  let imagesCount: Int
  let hasVoice: Bool
  let isProactiveWake: Bool
  let createdAt: Int64
}

struct OverlayStreamingState: Equatable {
  let turnId: String
  let text: String
  let hasThinking: Bool
  let stickers: [OverlayStickerItem]
  let imagesCount: Int
}

struct OverlayVoiceState: Equatable {
  let supported: Bool
  let recording: Bool
  let partialText: String
  let level: Double
  let committedText: String
  let commitSeq: Int
}

struct OverlayAudioRewindState: Equatable {
  let enabled: Bool
  let capturing: Bool
  let pendingDurationSec: Double?
  let pendingLabel: String

  var hasPending: Bool {
    (pendingDurationSec ?? 0) > 0
  }
}

enum CinemaOverlayDisplayMode: Equatable {
  case idle
  case bubble
  case composer
  case drawer
}

// MARK: - Observable Store

final class CinemaOverlayStore: ObservableObject {
  @Published var title: String = "一起看"
  @Published var subtitle: String = ""
  @Published var residentName: String = "Psyber"
  @Published var authToken: String = ""
  @Published var hotkeyLabel: String = "⌥ Space"
  @Published var isSending: Bool = false
  @Published var errorText: String = ""
  @Published var streaming: OverlayStreamingState? = nil
  @Published var messages: [OverlayMessageItem] = []
  @Published var voice: OverlayVoiceState = OverlayVoiceState(
    supported: true,
    recording: false,
    partialText: "",
    level: 0,
    committedText: "",
    commitSeq: 0
  )
  @Published var audioRewind: OverlayAudioRewindState = OverlayAudioRewindState(
    enabled: false,
    capturing: false,
    pendingDurationSec: nil,
    pendingLabel: ""
  )

  @Published var mode: CinemaOverlayDisplayMode = .idle
  @Published var draftText: String = ""
  @Published var isHovering: Bool = false
  @Published var focusRequestToken: Int = 0

  var onSendMessage: ((String) -> Void)?
  var onToggleVoice: (() -> Void)?
  var onStopVoiceAndSend: (() -> Void)?
  var onCancelVoice: (() -> Void)?
  var onCaptureCinemaAudio: (() -> Void)?
  var onClearPendingCinemaAudio: (() -> Void)?
  var onCloseOverlay: (() -> Void)?
  var onBringMainWindowToFront: (() -> Void)?
  var onModeChanged: ((CinemaOverlayDisplayMode) -> Void)?
  var onDragChanged: (() -> Void)?
  var onDragEnded: (() -> Void)?

  private var lastSeenAssistantId: String = ""
  private var lastSeenStreamingTurnId: String = ""
  private var lastSeenVoiceCommitSeq: Int = 0
  private var hasInitializedSnapshot: Bool = false
  private var autoCollapseWorkItem: DispatchWorkItem?

  var latestAssistantMessage: OverlayMessageItem? {
    messages.last(where: { $0.role == "assistant" })
  }

  func resetSessionState() {
    autoCollapseWorkItem?.cancel()
    autoCollapseWorkItem = nil
    hasInitializedSnapshot = false
    lastSeenAssistantId = ""
    lastSeenStreamingTurnId = ""
    draftText = ""
    errorText = ""
    isHovering = false
    setMode(.idle)
  }

  func applyPayload(_ dict: [String: Any]) {
    if let t = dict["title"] as? String, !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      title = t
    }
    subtitle = (dict["subtitle"] as? String) ?? ""
    if let name = dict["residentName"] as? String, !name.isEmpty {
      residentName = name
    }
    if let token = dict["authToken"] as? String {
      authToken = token
    }
    if let hk = dict["hotkeyLabel"] as? String, !hk.isEmpty {
      hotkeyLabel = hk
    }
    isSending = (dict["isSending"] as? Bool) ?? false
    errorText = (dict["errorText"] as? String) ?? ""

    let parsedMessages = Self.parseMessages(dict["messages"] as? [[String: Any]] ?? [])
    messages = parsedMessages

    let nextStreaming = Self.parseStreaming(dict["streaming"] as? [String: Any])
    let wasStreaming = streaming != nil
    streaming = nextStreaming

    let nextVoice = Self.parseVoice(dict["voice"] as? [String: Any])
    voice = nextVoice

    let nextAudioRewind = Self.parseAudioRewind(dict["audioRewind"] as? [String: Any])
    audioRewind = nextAudioRewind

    let latestAssistantId = (dict["latestAssistantId"] as? String) ?? ""
    if !hasInitializedSnapshot {
      hasInitializedSnapshot = true
      lastSeenAssistantId = latestAssistantId
      lastSeenStreamingTurnId = nextStreaming?.turnId ?? ""
      // 首帧同步记录当前语音序号：既防跨连接/重登录错位，也防重开悬浮窗重复上屏旧转写
      lastSeenVoiceCommitSeq = nextVoice.commitSeq
      // 刚开启悬浮模式时若正好在流式回复，自动展露气泡；否则安静停在角落微胶囊
      if nextStreaming != nil {
        setMode(.bubble)
      }
      return
    }

    if nextVoice.commitSeq > lastSeenVoiceCommitSeq {
      lastSeenVoiceCommitSeq = nextVoice.commitSeq
      let committed = nextVoice.committedText.trimmingCharacters(in: .whitespacesAndNewlines)
      if !committed.isEmpty {
        if draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          draftText = committed
        } else {
          draftText = draftText.trimmingCharacters(in: .whitespacesAndNewlines) + " " + committed
        }
        if mode == .idle || mode == .bubble {
          openComposer()
        } else {
          focusRequestToken += 1
        }
      }
    }

    let streamingStartedOrUpdated =
      nextStreaming != nil &&
      (nextStreaming?.turnId != lastSeenStreamingTurnId || !wasStreaming)
    let newAssistantArrived =
      !latestAssistantId.isEmpty && latestAssistantId != lastSeenAssistantId

    if let st = nextStreaming {
      lastSeenStreamingTurnId = st.turnId
      if mode == .idle {
        setMode(.bubble)
      }
      cancelAutoCollapse()
    } else {
      lastSeenStreamingTurnId = ""
    }

    if newAssistantArrived {
      lastSeenAssistantId = latestAssistantId
      if mode == .idle || mode == .bubble {
        setMode(.bubble)
        scheduleAutoCollapseForLatest()
      }
    } else if wasStreaming && nextStreaming == nil && mode == .bubble {
      scheduleAutoCollapseForLatest()
    } else if streamingStartedOrUpdated && mode == .idle {
      setMode(.bubble)
    }
  }

  func setMode(_ next: CinemaOverlayDisplayMode) {
    let changed = mode != next
    mode = next
    if next == .composer || next == .drawer {
      cancelAutoCollapse()
      focusRequestToken += 1
    } else if next == .idle {
      cancelAutoCollapse()
    }
    if changed {
      onModeChanged?(next)
    }
  }

  func toggleHotkeyComposer() {
    switch mode {
    case .idle, .bubble:
      openComposer()
    case .composer, .drawer:
      if voice.recording {
        onCancelVoice?()
      }
      setMode(.idle)
    }
  }

  func openComposer() {
    setMode(.composer)
    focusRequestToken += 1
  }

  func openDrawer() {
    setMode(.drawer)
    focusRequestToken += 1
  }

  func collapseToIdle() {
    if voice.recording {
      onCancelVoice?()
    }
    setMode(.idle)
  }

  func handleHoverChanged(_ hovering: Bool) {
    isHovering = hovering
    if hovering {
      cancelAutoCollapse()
    } else if mode == .bubble && streaming == nil {
      scheduleAutoCollapse(after: 4.0)
    }
  }

  func submitDraft() {
    if voice.recording {
      onStopVoiceAndSend?()
      if mode == .composer {
        setMode(.bubble)
      }
      return
    }
    let text = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty || audioRewind.hasPending else { return }
    draftText = ""
    onSendMessage?(text)
    if mode == .composer {
      // 快速吐槽模式：发送后立即交还键盘焦点给全屏视频，同时保留角落卡片迎接回复
      setMode(.bubble)
    }
  }

  func cancelAutoCollapse() {
    autoCollapseWorkItem?.cancel()
    autoCollapseWorkItem = nil
  }

  private func scheduleAutoCollapseForLatest() {
    let charCount = latestAssistantMessage?.text.count ?? 0
    let duration = min(16.0, max(8.0, 6.0 + Double(charCount) / 18.0))
    scheduleAutoCollapse(after: duration)
  }

  func scheduleAutoCollapse(after seconds: TimeInterval) {
    cancelAutoCollapse()
    guard !isHovering, streaming == nil, mode == .bubble else { return }
    let work = DispatchWorkItem { [weak self] in
      guard let self else { return }
      guard !self.isHovering, self.streaming == nil, self.mode == .bubble else { return }
      self.setMode(.idle)
    }
    autoCollapseWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: work)
  }

  private static func parseStickers(_ raw: [[String: Any]]) -> [OverlayStickerItem] {
    raw.compactMap { item in
      let id = (item["id"] as? String) ?? ""
      let url = (item["url"] as? String) ?? ""
      guard !id.isEmpty || !url.isEmpty else { return nil }
      return OverlayStickerItem(
        id: id.isEmpty ? url : id,
        label: (item["label"] as? String) ?? id,
        url: url
      )
    }
  }

  private static func parseMessages(_ raw: [[String: Any]]) -> [OverlayMessageItem] {
    raw.compactMap { item in
      let id = (item["id"] as? String) ?? ""
      let role = (item["role"] as? String) ?? ""
      guard !id.isEmpty, (role == "user" || role == "assistant") else { return nil }
      return OverlayMessageItem(
        id: id,
        role: role,
        text: (item["text"] as? String) ?? "",
        stickers: parseStickers(item["stickers"] as? [[String: Any]] ?? []),
        imagesCount: (item["imagesCount"] as? NSNumber)?.intValue ?? 0,
        hasVoice: (item["hasVoice"] as? Bool) ?? false,
        isProactiveWake: (item["isProactiveWake"] as? Bool) ?? false,
        createdAt: (item["createdAt"] as? NSNumber)?.int64Value ?? 0
      )
    }
  }

  private static func parseStreaming(_ raw: [String: Any]?) -> OverlayStreamingState? {
    guard let raw else { return nil }
    let turnId = (raw["turnId"] as? String) ?? ""
    guard !turnId.isEmpty else { return nil }
    return OverlayStreamingState(
      turnId: turnId,
      text: (raw["text"] as? String) ?? "",
      hasThinking: (raw["hasThinking"] as? Bool) ?? false,
      stickers: parseStickers(raw["stickers"] as? [[String: Any]] ?? []),
      imagesCount: (raw["imagesCount"] as? NSNumber)?.intValue ?? 0
    )
  }

  private static func parseVoice(_ raw: [String: Any]?) -> OverlayVoiceState {
    guard let raw else {
      return OverlayVoiceState(
        supported: true,
        recording: false,
        partialText: "",
        level: 0,
        committedText: "",
        commitSeq: 0
      )
    }
    return OverlayVoiceState(
      supported: (raw["supported"] as? Bool) ?? true,
      recording: (raw["recording"] as? Bool) ?? false,
      partialText: (raw["partialText"] as? String) ?? "",
      level: (raw["level"] as? NSNumber)?.doubleValue ?? 0.0,
      committedText: (raw["committedText"] as? String) ?? "",
      commitSeq: (raw["commitSeq"] as? NSNumber)?.intValue ?? 0
    )
  }

  private static func parseAudioRewind(_ raw: [String: Any]?) -> OverlayAudioRewindState {
    guard let raw else {
      return OverlayAudioRewindState(
        enabled: false,
        capturing: false,
        pendingDurationSec: nil,
        pendingLabel: ""
      )
    }
    let pendingDur = (raw["pendingDurationSec"] as? NSNumber)?.doubleValue
    return OverlayAudioRewindState(
      enabled: (raw["enabled"] as? Bool) ?? false,
      capturing: (raw["capturing"] as? Bool) ?? false,
      pendingDurationSec: (pendingDur != nil && pendingDur! > 0) ? pendingDur : nil,
      pendingLabel: (raw["pendingLabel"] as? String) ?? ""
    )
  }
}

// MARK: - Authenticated Sticker Image Cache & View

private final class CinemaStickerImageCache {
  static let shared = CinemaStickerImageCache()
  private let cache = NSCache<NSString, NSImage>()
  private var inFlight: [String: [(NSImage?) -> Void]] = [:]
  private let lock = NSLock()

  func load(urlString: String, token: String, completion: @escaping (NSImage?) -> Void) {
    let key = urlString as NSString
    if let hit = cache.object(forKey: key) {
      completion(hit)
      return
    }
    guard let url = URL(string: urlString) else {
      completion(nil)
      return
    }
    lock.lock()
    if inFlight[urlString] != nil {
      inFlight[urlString]?.append(completion)
      lock.unlock()
      return
    }
    inFlight[urlString] = [completion]
    lock.unlock()

    var req = URLRequest(url: url)
    if !token.isEmpty {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    req.timeoutInterval = 10
    URLSession.shared.dataTask(with: req) { [weak self] data, resp, _ in
      var img: NSImage? = nil
      if let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode),
         let data, let decoded = NSImage(data: data) {
        img = decoded
        self?.cache.setObject(decoded, forKey: key)
      }
      self?.lock.lock()
      let callbacks = self?.inFlight.removeValue(forKey: urlString) ?? []
      self?.lock.unlock()
      DispatchQueue.main.async {
        for cb in callbacks {
          cb(img)
        }
      }
    }.resume()
  }
}

private struct CinemaStickerView: View {
  let sticker: OverlayStickerItem
  let authToken: String
  let size: CGFloat

  @State private var image: NSImage? = nil

  var body: some View {
    Group {
      if let image {
        Image(nsImage: image)
          .resizable()
          .interpolation(.high)
          .aspectRatio(contentMode: .fit)
          .frame(width: size, height: size)
          .transition(.opacity)
      } else {
        Text("[\(sticker.label)]")
          .font(.system(size: 11))
          .foregroundColor(Color.white.opacity(0.68))
          .padding(.horizontal, 8)
          .padding(.vertical, 4)
          .background(Color.white.opacity(0.08))
          .clipShape(RoundedRectangle(cornerRadius: 8))
      }
    }
    .onAppear {
      loadImage()
    }
    .onChange(of: sticker.url) { _ in
      loadImage()
    }
  }

  private func loadImage() {
    guard !sticker.url.isEmpty else { return }
    CinemaStickerImageCache.shared.load(urlString: sticker.url, token: authToken) { loaded in
      if let loaded {
        self.image = loaded
      }
    }
  }
}

// MARK: - Frosted Cinema Glass & IME-Safe Text Field

private struct CinemaVisualEffectBlur: NSViewRepresentable {
  let cornerRadius: CGFloat

  func makeNSView(context: Context) -> NSVisualEffectView {
    let view = NSVisualEffectView()
    view.material = .hudWindow
    view.blendingMode = .behindWindow
    view.state = .active
    view.appearance = NSAppearance(named: .darkAqua)
    view.wantsLayer = true
    view.layer?.cornerRadius = cornerRadius
    view.layer?.masksToBounds = true
    return view
  }

  func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
    nsView.layer?.cornerRadius = cornerRadius
  }
}

/// 中文输入法安全的单行原生输入框：
/// 拼音选词期按回车/Esc 交由 IME 正常处理，仅无未上屏组合词时触发发送或收起。
private struct CinemaIMEAwareTextField: NSViewRepresentable {
  @Binding var text: String
  let placeholder: String
  let focusToken: Int
  let onSubmit: () -> Void
  let onEscape: () -> Void

  func makeCoordinator() -> Coordinator {
    Coordinator(self)
  }

  func makeNSView(context: Context) -> NSTextField {
    let field = NSTextField()
    field.delegate = context.coordinator
    field.isBordered = false
    field.drawsBackground = false
    field.focusRingType = .none
    field.font = NSFont.systemFont(ofSize: 13)
    field.textColor = NSColor.white.withAlphaComponent(0.95)
    field.placeholderAttributedString = NSAttributedString(
      string: placeholder,
      attributes: [
        .foregroundColor: NSColor.white.withAlphaComponent(0.45),
        .font: NSFont.systemFont(ofSize: 13),
      ]
    )
    field.usesSingleLineMode = true
    field.lineBreakMode = .byTruncatingHead
    field.cell?.isScrollable = true
    field.stringValue = text
    return field
  }

  func updateNSView(_ nsView: NSTextField, context: Context) {
    context.coordinator.parent = self
    let editor = nsView.currentEditor() as? NSTextView
    let hasMarked = editor?.hasMarkedText() ?? false
    if !hasMarked && nsView.stringValue != text {
      nsView.stringValue = text
    }
    if context.coordinator.lastFocusToken != focusToken {
      context.coordinator.lastFocusToken = focusToken
      DispatchQueue.main.async {
        guard let win = nsView.window else { return }
        if win.firstResponder !== nsView.currentEditor() {
          win.makeFirstResponder(nsView)
        }
      }
    }
  }

  final class Coordinator: NSObject, NSTextFieldDelegate {
    var parent: CinemaIMEAwareTextField
    var lastFocusToken: Int = -1

    init(_ parent: CinemaIMEAwareTextField) {
      self.parent = parent
    }

    func controlTextDidChange(_ obj: Notification) {
      guard let field = obj.object as? NSTextField else { return }
      parent.text = field.stringValue
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
      if commandSelector == #selector(NSResponder.insertNewline(_:)) {
        if textView.hasMarkedText() {
          return false
        }
        parent.onSubmit()
        return true
      }
      if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
        if textView.hasMarkedText() {
          return false
        }
        parent.onEscape()
        return true
      }
      return false
    }
  }
}

// MARK: - SwiftUI Overlay Content

private struct CinemaOverlayRootView: View {
  @ObservedObject var store: CinemaOverlayStore

  var body: some View {
    Group {
      switch store.mode {
      case .idle:
        idlePill
      case .bubble:
        replyBubbleCard(showComposer: false)
      case .composer:
        replyBubbleCard(showComposer: true)
      case .drawer:
        expandedDrawerView
      }
    }
    .onHover { hovering in
      store.handleHoverChanged(hovering)
    }
    .animation(.easeInOut(duration: 0.18), value: store.mode)
    .animation(.easeInOut(duration: 0.16), value: store.isHovering)
  }

  private var idlePill: some View {
    HStack(spacing: 7) {
      Circle()
        .fill(store.streaming != nil ? Color(red: 0.96, green: 0.72, blue: 0.36) : Color(red: 0.44, green: 0.84, blue: 0.65))
        .frame(width: 7, height: 7)
      Text(store.residentName)
        .font(.system(size: 12, weight: .medium))
        .foregroundColor(Color.white.opacity(0.92))
        .lineLimit(1)
      if store.isHovering {
        Text(store.hotkeyLabel)
          .font(.system(size: 10.5, weight: .regular))
          .foregroundColor(Color.white.opacity(0.62))
          .padding(.horizontal, 5)
          .padding(.vertical, 1.5)
          .background(Color.white.opacity(0.12))
          .clipShape(Capsule())
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 7)
    .background(
      ZStack {
        CinemaVisualEffectBlur(cornerRadius: 18)
        Capsule()
          .fill(Color.black.opacity(0.32))
        Capsule()
          .strokeBorder(Color.white.opacity(0.18), lineWidth: 0.75)
      }
    )
    .opacity(store.isHovering ? 0.96 : 0.28)
    .contentShape(Capsule())
    .onTapGesture {
      store.openComposer()
    }
    .gesture(dragGesture)
    .padding(6)
  }

  private func replyBubbleCard(showComposer: Bool) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      headerBar(compact: true)

      if let st = store.streaming {
        streamingPreview(st)
      } else if let latest = store.latestAssistantMessage {
        messagePreviewBody(latest, maxHeight: showComposer ? 148 : 196)
      } else if showComposer {
        Text("随时敲一句或按麦克风说说这一幕…")
          .font(.system(size: 12.5))
          .foregroundColor(Color.white.opacity(0.56))
          .padding(.vertical, 2)
      }

      if !store.errorText.isEmpty {
        Text(store.errorText)
          .font(.system(size: 11))
          .foregroundColor(Color(red: 1.0, green: 0.58, blue: 0.56))
          .lineLimit(2)
      }

      if showComposer {
        composerBar
      } else {
        HStack(spacing: 8) {
          Button(action: { store.openComposer() }) {
            Label("回复 \(store.hotkeyLabel)", systemImage: "bubble.left")
              .font(.system(size: 11.5, weight: .medium))
              .foregroundColor(Color.white.opacity(0.88))
              .padding(.horizontal, 9)
              .padding(.vertical, 4)
              .background(Color.white.opacity(0.12))
              .clipShape(Capsule())
          }
          .buttonStyle(.plain)

          Button(action: { store.openDrawer() }) {
            Text("展开历史")
              .font(.system(size: 11.5))
              .foregroundColor(Color.white.opacity(0.72))
              .padding(.horizontal, 8)
              .padding(.vertical, 4)
          }
          .buttonStyle(.plain)

          Spacer(minLength: 4)

          Button(action: { store.collapseToIdle() }) {
            Image(systemName: "chevron.up")
              .font(.system(size: 11, weight: .semibold))
              .foregroundColor(Color.white.opacity(0.6))
              .frame(width: 24, height: 24)
          }
          .buttonStyle(.plain)
          .help("收起为角落微胶囊")
        }
      }
    }
    .padding(12)
    .frame(width: 344)
    .background(cardBackground(cornerRadius: 16))
    .shadow(color: Color.black.opacity(0.36), radius: 14, x: 0, y: 6)
    .padding(8)
  }

  private var expandedDrawerView: some View {
    VStack(alignment: .leading, spacing: 8) {
      headerBar(compact: false)

      Divider().background(Color.white.opacity(0.12))

      ScrollViewReader { proxy in
        ScrollView(.vertical, showsIndicators: true) {
          LazyVStack(alignment: .leading, spacing: 10) {
            if store.messages.isEmpty && store.streaming == nil {
              Text("还没有伴看对话，按回车或麦克风随时聊起来。")
                .font(.system(size: 12.5))
                .foregroundColor(Color.white.opacity(0.55))
                .padding(.vertical, 16)
            }
            ForEach(store.messages) { msg in
              drawerMessageRow(msg)
                .id(msg.id)
            }
            if let st = store.streaming {
              VStack(alignment: .leading, spacing: 4) {
                Text(store.residentName)
                  .font(.system(size: 11, weight: .medium))
                  .foregroundColor(Color.white.opacity(0.55))
                streamingPreview(st)
              }
              .id("streaming_tail")
            }
          }
          .padding(.vertical, 4)
        }
        .frame(height: 292)
        .onAppear {
          scrollToBottom(proxy)
        }
        .onChange(of: store.messages.count) { _ in
          scrollToBottom(proxy)
        }
        .onChange(of: store.streaming?.text ?? "") { _ in
          scrollToBottom(proxy)
        }
      }

      if !store.errorText.isEmpty {
        Text(store.errorText)
          .font(.system(size: 11))
          .foregroundColor(Color(red: 1.0, green: 0.58, blue: 0.56))
          .lineLimit(2)
      }

      composerBar
    }
    .padding(12)
    .frame(width: 368)
    .background(cardBackground(cornerRadius: 18))
    .shadow(color: Color.black.opacity(0.42), radius: 18, x: 0, y: 8)
    .padding(8)
  }

  private func scrollToBottom(_ proxy: ScrollViewProxy) {
    if store.streaming != nil {
      proxy.scrollTo("streaming_tail", anchor: .bottom)
    } else if let lastId = store.messages.last?.id {
      proxy.scrollTo(lastId, anchor: .bottom)
    }
  }

  private func headerBar(compact: Bool) -> some View {
    HStack(spacing: 6) {
      Circle()
        .fill(store.streaming != nil ? Color(red: 0.96, green: 0.72, blue: 0.36) : Color(red: 0.44, green: 0.84, blue: 0.65))
        .frame(width: 7, height: 7)
      Text(store.residentName)
        .font(.system(size: 12, weight: .semibold))
        .foregroundColor(Color.white.opacity(0.92))
        .lineLimit(1)
      if !store.subtitle.isEmpty {
        Text("· \(store.subtitle)")
          .font(.system(size: 11))
          .foregroundColor(Color.white.opacity(0.54))
          .lineLimit(1)
      } else if !store.title.isEmpty {
        Text("· \(store.title)")
          .font(.system(size: 11))
          .foregroundColor(Color.white.opacity(0.54))
          .lineLimit(1)
      }

      Spacer(minLength: 4)

      if compact {
        Button(action: { store.openDrawer() }) {
          Image(systemName: "rectangle.expand.vertical")
            .font(.system(size: 11.5))
            .foregroundColor(Color.white.opacity(0.68))
            .frame(width: 22, height: 22)
        }
        .buttonStyle(.plain)
        .help("展开最近对话")
      } else {
        Button(action: { store.setMode(.composer) }) {
          Image(systemName: "rectangle.compress.vertical")
            .font(.system(size: 11.5))
            .foregroundColor(Color.white.opacity(0.68))
            .frame(width: 22, height: 22)
        }
        .buttonStyle(.plain)
        .help("收拢为精简卡片")
      }

      Button(action: { store.onBringMainWindowToFront?() }) {
        Image(systemName: "macwindow")
          .font(.system(size: 11.5))
          .foregroundColor(Color.white.opacity(0.68))
          .frame(width: 22, height: 22)
      }
      .buttonStyle(.plain)
      .help("回到 Psyber 主窗口")

      Button(action: { store.onCloseOverlay?() }) {
        Image(systemName: "xmark")
          .font(.system(size: 11, weight: .semibold))
          .foregroundColor(Color.white.opacity(0.68))
          .frame(width: 22, height: 22)
      }
      .buttonStyle(.plain)
      .help("退出全屏悬浮模式")
    }
    .contentShape(Rectangle())
    .gesture(dragGesture)
  }

  private func streamingPreview(_ st: OverlayStreamingState) -> some View {
    ScrollView(.vertical, showsIndicators: false) {
      VStack(alignment: .leading, spacing: 6) {
        if st.text.isEmpty && st.stickers.isEmpty {
          HStack(spacing: 6) {
            ProgressView()
              .scaleEffect(0.55)
              .frame(width: 14, height: 14)
            Text(st.hasThinking ? "整理思绪中…" : "正在组织回复…")
              .font(.system(size: 12.5))
              .foregroundColor(Color.white.opacity(0.66))
          }
        }
        if !st.text.isEmpty {
          // 浮窗不启用 .textSelection(.enabled)：macOS SwiftUI 可划词 Text 在高频流式更新时会触发 TextKit 排版缓存错乱与重复拼接
          Text(st.text)
            .font(.system(size: 13))
            .lineSpacing(3)
            .foregroundColor(Color.white.opacity(0.94))
            .fixedSize(horizontal: false, vertical: true)
        }
        if !st.stickers.isEmpty {
          HStack(spacing: 8) {
            ForEach(st.stickers) { s in
              CinemaStickerView(sticker: s, authToken: store.authToken, size: 72)
            }
          }
        }
        if st.imagesCount > 0 {
          Text("含 \(st.imagesCount) 张图片（点右上角可回主窗查看大图）")
            .font(.system(size: 11))
            .foregroundColor(Color.white.opacity(0.56))
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .frame(maxHeight: 196)
  }

  private func messagePreviewBody(_ msg: OverlayMessageItem, maxHeight: CGFloat) -> some View {
    ScrollView(.vertical, showsIndicators: true) {
      VStack(alignment: .leading, spacing: 6) {
        if !msg.text.isEmpty {
          Text(msg.text)
            .font(.system(size: 13))
            .lineSpacing(3)
            .foregroundColor(Color.white.opacity(0.94))
            .fixedSize(horizontal: false, vertical: true)
        }
        if !msg.stickers.isEmpty {
          HStack(spacing: 8) {
            ForEach(msg.stickers) { s in
              CinemaStickerView(sticker: s, authToken: store.authToken, size: 72)
            }
          }
        }
        if msg.imagesCount > 0 {
          Text("含 \(msg.imagesCount) 张图片（回主窗可查看大图）")
            .font(.system(size: 11))
            .foregroundColor(Color.white.opacity(0.56))
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .frame(maxHeight: maxHeight)
  }

  private func drawerMessageRow(_ msg: OverlayMessageItem) -> some View {
    let isUser = msg.role == "user"
    return HStack {
      if isUser { Spacer(minLength: 36) }
      VStack(alignment: isUser ? .trailing : .leading, spacing: 5) {
        if !msg.text.isEmpty {
          Text(msg.text)
            .font(.system(size: 12.8))
            .lineSpacing(2.5)
            .foregroundColor(Color.white.opacity(isUser ? 0.96 : 0.92))
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(
              RoundedRectangle(cornerRadius: 12)
                .fill(isUser ? Color.white.opacity(0.18) : Color.white.opacity(0.08))
            )
        }
        if !msg.stickers.isEmpty {
          HStack(spacing: 6) {
            ForEach(msg.stickers) { s in
              CinemaStickerView(sticker: s, authToken: store.authToken, size: 76)
            }
          }
        }
        if msg.imagesCount > 0 {
          Text("[图片 ×\(msg.imagesCount)]")
            .font(.system(size: 11))
            .foregroundColor(Color.white.opacity(0.55))
        }
        if msg.hasVoice && msg.text.isEmpty {
          Text("[语音条]")
            .font(.system(size: 11))
            .foregroundColor(Color.white.opacity(0.55))
        }
      }
      if !isUser { Spacer(minLength: 24) }
    }
  }

  private var composerBar: some View {
    VStack(alignment: .leading, spacing: 6) {
      if store.audioRewind.hasPending {
        let sec = max(1, Int(round(store.audioRewind.pendingDurationSec ?? 15)))
        let chipLabel = store.audioRewind.pendingLabel.isEmpty ? "伴看剧声" : store.audioRewind.pendingLabel
        HStack(spacing: 6) {
          Image(systemName: "waveform")
            .font(.system(size: 11))
            .foregroundColor(Color(red: 0.96, green: 0.78, blue: 0.45))
          Text("已附 \(sec)s \(chipLabel) · 可附言或直接回车发")
            .font(.system(size: 11.5))
            .foregroundColor(Color.white.opacity(0.88))
            .lineLimit(1)
          Spacer(minLength: 4)
          Button(action: { store.onClearPendingCinemaAudio?() }) {
            Image(systemName: "xmark")
              .font(.system(size: 10, weight: .semibold))
              .foregroundColor(Color.white.opacity(0.65))
              .frame(width: 18, height: 18)
              .background(Color.white.opacity(0.10))
              .clipShape(Circle())
          }
          .buttonStyle(.plain)
          .help("移除待发剧声")
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .background(
          RoundedRectangle(cornerRadius: 9)
            .fill(Color(red: 0.96, green: 0.78, blue: 0.45).opacity(0.14))
            .overlay(
              RoundedRectangle(cornerRadius: 9)
                .strokeBorder(Color(red: 0.96, green: 0.78, blue: 0.45).opacity(0.36), lineWidth: 0.7)
            )
        )
      }
      if store.voice.recording {
        HStack(spacing: 8) {
          Circle()
            .fill(Color(red: 0.98, green: 0.44, blue: 0.38))
            .frame(width: 8, height: 8)
          Text(store.voice.partialText.isEmpty ? "正在聆听，说完直接点发送或回车…" : store.voice.partialText)
            .font(.system(size: 12.5))
            .foregroundColor(Color.white.opacity(0.92))
            .lineLimit(2)
          Spacer(minLength: 4)
          Button(action: { store.onCancelVoice?() }) {
            Text("取消")
              .font(.system(size: 11.5))
              .foregroundColor(Color.white.opacity(0.65))
          }
          .buttonStyle(.plain)
          .keyboardShortcut(.cancelAction)
          Button(action: { store.submitDraft() }) {
            Text("发送")
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundColor(Color.black.opacity(0.9))
              .padding(.horizontal, 9)
              .padding(.vertical, 4)
              .background(Color.white.opacity(0.9))
              .clipShape(Capsule())
          }
          .buttonStyle(.plain)
          .keyboardShortcut(.defaultAction)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
          RoundedRectangle(cornerRadius: 11)
            .fill(Color(red: 0.98, green: 0.44, blue: 0.38).opacity(0.16))
            .overlay(
              RoundedRectangle(cornerRadius: 11)
                .strokeBorder(Color(red: 0.98, green: 0.44, blue: 0.38).opacity(0.42), lineWidth: 0.8)
            )
        )
      } else {
        HStack(spacing: 6) {
          CinemaIMEAwareTextField(
            text: $store.draftText,
            placeholder: "说一句…（回车发送 · Esc 收起）",
            focusToken: store.focusRequestToken,
            onSubmit: { store.submitDraft() },
            onEscape: { store.collapseToIdle() }
          )
          .frame(height: 22)

          if store.audioRewind.enabled {
            Button(action: { store.onCaptureCinemaAudio?() }) {
              Group {
                if store.audioRewind.capturing {
                  ProgressView()
                    .controlSize(.mini)
                    .scaleEffect(0.7)
                } else {
                  Image(systemName: "waveform")
                    .font(.system(size: 12))
                    .foregroundColor(
                      store.audioRewind.hasPending
                        ? Color(red: 0.96, green: 0.78, blue: 0.45)
                        : Color.white.opacity(0.76)
                    )
                }
              }
              .frame(width: 26, height: 26)
              .background(
                store.audioRewind.hasPending
                  ? Color(red: 0.96, green: 0.78, blue: 0.45).opacity(0.20)
                  : Color.white.opacity(0.10)
              )
              .clipShape(Circle())
            }
            .buttonStyle(.plain)
            .disabled(store.audioRewind.capturing || store.isSending)
            .help("捞回刚刚 15 秒剧声（挂到待发区）")
          }

          if store.voice.supported {
            Button(action: { store.onToggleVoice?() }) {
              Image(systemName: "mic.fill")
                .font(.system(size: 12.5))
                .foregroundColor(Color.white.opacity(0.76))
                .frame(width: 26, height: 26)
                .background(Color.white.opacity(0.10))
                .clipShape(Circle())
            }
            .buttonStyle(.plain)
            .help("语音转文字输入")
          }

          let canSubmit = !store.draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || store.audioRewind.hasPending
          Button(action: { store.submitDraft() }) {
            Image(systemName: "arrow.up")
              .font(.system(size: 12, weight: .semibold))
              .foregroundColor(
                canSubmit
                  ? Color.black.opacity(0.9)
                  : Color.white.opacity(0.35)
              )
              .frame(width: 26, height: 26)
              .background(
                canSubmit
                  ? Color.white.opacity(0.92)
                  : Color.white.opacity(0.08)
              )
              .clipShape(Circle())
          }
          .buttonStyle(.plain)
          .disabled(!canSubmit || store.isSending)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
          RoundedRectangle(cornerRadius: 11)
            .fill(Color.white.opacity(0.10))
            .overlay(
              RoundedRectangle(cornerRadius: 11)
                .strokeBorder(Color.white.opacity(0.16), lineWidth: 0.75)
            )
        )
      }
    }
  }

  private func cardBackground(cornerRadius: CGFloat) -> some View {
    ZStack {
      CinemaVisualEffectBlur(cornerRadius: cornerRadius)
      RoundedRectangle(cornerRadius: cornerRadius)
        .fill(Color(red: 0.08, green: 0.09, blue: 0.11).opacity(0.68))
      RoundedRectangle(cornerRadius: cornerRadius)
        .strokeBorder(Color.white.opacity(0.16), lineWidth: 0.8)
    }
  }

  private var dragGesture: some Gesture {
    DragGesture(minimumDistance: 3)
      .onChanged { _ in
        store.onDragChanged?()
      }
      .onEnded { _ in
        store.onDragEnded?()
      }
  }
}

// MARK: - Non-Activating Fullscreen-Auxiliary Panel

private final class CinemaOverlayPanel: NSPanel {
  var allowsKeyInput: Bool = false

  override var canBecomeKey: Bool {
    allowsKeyInput
  }

  override var canBecomeMain: Bool {
    false
  }
}

// MARK: - Controller + Carbon Global HotKey

final class PsyberCinemaOverlayController {
  private let channel: FlutterMethodChannel
  private weak var mainWindow: NSWindow?
  private let store = CinemaOverlayStore()

  private var panel: CinemaOverlayPanel?
  private var hostingController: NSHostingController<CinemaOverlayRootView>?
  private var hotKeyRef: EventHotKeyRef?
  private var hotKeyHandlerRef: EventHandlerRef?
  private var spaceObserver: NSObjectProtocol?
  private var isVisible: Bool = false

  // 以右上角为默认锚点（屏幕坐标，左下角为原点）
  private var anchorTopRight: NSPoint?
  private var pinnedToLeftEdge: Bool = false
  private var dragStartMouse: NSPoint?
  private var dragStartOrigin: NSPoint?

  private static weak var activeHotKeyReceiver: PsyberCinemaOverlayController?

  init(channel: FlutterMethodChannel, mainWindow: NSWindow) {
    self.channel = channel
    self.mainWindow = mainWindow

    store.onSendMessage = { [weak self] text in
      self?.channel.invokeMethod("onSendMessage", arguments: ["text": text])
    }
    store.onToggleVoice = { [weak self] in
      self?.channel.invokeMethod("onToggleVoice", arguments: nil)
    }
    store.onStopVoiceAndSend = { [weak self] in
      self?.channel.invokeMethod("onStopVoiceAndSend", arguments: nil)
    }
    store.onCancelVoice = { [weak self] in
      self?.channel.invokeMethod("onCancelVoice", arguments: nil)
    }
    store.onCaptureCinemaAudio = { [weak self] in
      self?.channel.invokeMethod("onCaptureCinemaAudio", arguments: nil)
    }
    store.onClearPendingCinemaAudio = { [weak self] in
      self?.channel.invokeMethod("onClearPendingCinemaAudio", arguments: nil)
    }
    store.onCloseOverlay = { [weak self] in
      self?.hideOverlay()
      self?.channel.invokeMethod("onCloseOverlay", arguments: nil)
    }
    store.onBringMainWindowToFront = { [weak self] in
      self?.bringMainWindowToFront()
      self?.channel.invokeMethod("onBringMainWindowToFront", arguments: nil)
    }
    store.onModeChanged = { [weak self] nextMode in
      self?.applyPanelMode(nextMode)
    }
    store.onDragChanged = { [weak self] in
      self?.handleDragChanged()
    }
    store.onDragEnded = { [weak self] in
      self?.handleDragEnded()
    }
  }

  deinit {
    unregisterGlobalHotKey()
    if let obs = spaceObserver {
      NSWorkspace.shared.notificationCenter.removeObserver(obs)
    }
  }

  func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "showOverlay":
      let args = call.arguments as? [String: Any] ?? [:]
      let hk = showOverlay(initialState: args)
      result([
        "ok": true,
        "hotkeyRegistered": hk.registered,
        "hotkeyLabel": hk.label,
      ])
    case "updateState":
      if let args = call.arguments as? [String: Any] {
        DispatchQueue.main.async { [weak self] in
          guard let self else { return }
          self.store.applyPayload(args)
          self.resizePanelToFit(animated: false)
          // 延后到下一个主线程周期再测量一次，确保 SwiftUI 已提交 @Published 布局刷新
          DispatchQueue.main.async { [weak self] in
            self?.resizePanelToFit(animated: false)
          }
        }
      }
      result(true)
    case "hideOverlay":
      hideOverlay()
      result(true)
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private func ensurePanel() -> CinemaOverlayPanel {
    if let existing = panel {
      return existing
    }
    let hosting = NSHostingController(rootView: CinemaOverlayRootView(store: store))
    hosting.view.wantsLayer = true
    hosting.view.layer?.backgroundColor = NSColor.clear.cgColor

    let p = CinemaOverlayPanel(
      contentRect: NSRect(x: 0, y: 0, width: 150, height: 46),
      styleMask: [.nonactivatingPanel, .borderless, .fullSizeContentView],
      backing: .buffered,
      defer: false
    )
    // statusBar 层级 + fullScreenAuxiliary + nonactivatingPanel：
    // 可直接盖在系统独立全屏视频桌面之上，点击打字亦不切回普通桌面
    p.level = .statusBar
    p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
    p.isOpaque = false
    p.backgroundColor = .clear
    p.hasShadow = false
    p.hidesOnDeactivate = false
    p.isFloatingPanel = true
    p.becomesKeyOnlyIfNeeded = true
    p.isMovableByWindowBackground = false
    p.contentViewController = hosting

    self.hostingController = hosting
    self.panel = p
    return p
  }

  private func showOverlay(initialState: [String: Any]) -> (registered: Bool, label: String) {
    let hk = registerGlobalHotKey()
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      let p = self.ensurePanel()
      self.store.resetSessionState()
      self.store.hotkeyLabel = hk.label
      self.store.applyPayload(initialState)
      self.isVisible = true

      if self.anchorTopRight == nil {
        let screen = self.currentTargetScreen()
        let frame = screen.frame
        self.anchorTopRight = NSPoint(x: frame.maxX - 18, y: frame.maxY - 46)
        self.pinnedToLeftEdge = false
      }
      self.resizePanelToFit(animated: false)
      p.orderFrontRegardless()
      self.installSpaceObserver()
    }
    return hk
  }

  func hideOverlay() {
    unregisterGlobalHotKey()
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.isVisible = false
      self.dragStartMouse = nil
      self.dragStartOrigin = nil
      if let obs = self.spaceObserver {
        NSWorkspace.shared.notificationCenter.removeObserver(obs)
        self.spaceObserver = nil
      }
      if let p = self.panel {
        p.allowsKeyInput = false
        p.orderOut(nil)
      }
      self.store.resetSessionState()
    }
  }

  private func bringMainWindowToFront() {
    DispatchQueue.main.async { [weak self] in
      NSApp.activate(ignoringOtherApps: true)
      if let win = self?.mainWindow {
        if win.isMiniaturized {
          win.deminiaturize(nil)
        }
        win.makeKeyAndOrderFront(nil)
      }
    }
  }

  private func applyPanelMode(_ mode: CinemaOverlayDisplayMode) {
    DispatchQueue.main.async { [weak self] in
      guard let self, let p = self.panel, self.isVisible else { return }
      let needsKey = (mode == .composer || mode == .drawer)
      let wasKey = p.isKeyWindow
      p.allowsKeyInput = needsKey
      self.resizePanelToFit(animated: true)
      if needsKey {
        // nonactivatingPanel 直接 makeKey() 即可接收中文输入，不会切走全屏视频桌面
        p.orderFrontRegardless()
        p.makeKey()
      } else {
        if wasKey {
          // 禁止直接调用 NSWindow.resignKey()（AppKit 仅作系统回调钩子）；
          // 通过 orderOut 再 orderFrontRegardless 令窗口服务器干净交还 key 焦点给底层全屏应用
          p.orderOut(nil)
        }
        p.orderFrontRegardless()
      }
    }
  }

  private func resizePanelToFit(animated: Bool) {
    guard let p = panel, let hosting = hostingController, isVisible else { return }
    hosting.view.layoutSubtreeIfNeeded()
    let fitting = hosting.view.fittingSize
    let targetSize = NSSize(
      width: max(96, ceil(fitting.width)),
      height: max(42, ceil(fitting.height))
    )

    let screen = anchoredScreen()
    let bounds = screen.frame
    let topY = anchorTopRight?.y ?? (bounds.maxY - 46)
    var originX: CGFloat
    if pinnedToLeftEdge {
      originX = p.frame.minX
    } else {
      let rightX = anchorTopRight?.x ?? (bounds.maxX - 18)
      originX = rightX - targetSize.width
    }
    var originY = topY - targetSize.height

    originX = min(max(bounds.minX + 12, originX), bounds.maxX - targetSize.width - 12)
    originY = min(max(bounds.minY + 12, originY), bounds.maxY - targetSize.height - 28)

    let newFrame = NSRect(origin: NSPoint(x: originX, y: originY), size: targetSize)
    let cur = p.frame
    if abs(cur.origin.x - newFrame.origin.x) < 0.5 &&
      abs(cur.origin.y - newFrame.origin.y) < 0.5 &&
      abs(cur.size.width - newFrame.size.width) < 0.5 &&
      abs(cur.size.height - newFrame.size.height) < 0.5 {
      return
    }
    if animated {
      NSAnimationContext.runAnimationGroup { ctx in
        ctx.duration = 0.14
        p.animator().setFrame(newFrame, display: true)
      }
    } else {
      p.setFrame(newFrame, display: true)
    }
  }

  private func handleDragChanged() {
    guard let p = panel, isVisible else { return }
    let mouse = NSEvent.mouseLocation
    if dragStartMouse == nil || dragStartOrigin == nil {
      dragStartMouse = mouse
      dragStartOrigin = p.frame.origin
    }
    guard let startMouse = dragStartMouse, let startOrigin = dragStartOrigin else { return }
    let screen = currentTargetScreen()
    let bounds = screen.frame
    var nextOrigin = NSPoint(
      x: startOrigin.x + (mouse.x - startMouse.x),
      y: startOrigin.y + (mouse.y - startMouse.y)
    )
    nextOrigin.x = min(max(bounds.minX + 8, nextOrigin.x), bounds.maxX - p.frame.width - 8)
    nextOrigin.y = min(max(bounds.minY + 8, nextOrigin.y), bounds.maxY - p.frame.height - 24)
    p.setFrameOrigin(nextOrigin)

    let centerX = nextOrigin.x + p.frame.width / 2
    pinnedToLeftEdge = centerX < bounds.midX
    anchorTopRight = NSPoint(x: nextOrigin.x + p.frame.width, y: nextOrigin.y + p.frame.height)
  }

  private func handleDragEnded() {
    dragStartMouse = nil
    dragStartOrigin = nil
  }

  private func anchoredScreen() -> NSScreen {
    if let anchor = anchorTopRight {
      let probe = NSPoint(x: anchor.x - 1, y: anchor.y - 1)
      if let hit = NSScreen.screens.first(where: { NSMouseInRect(probe, $0.frame, false) }) {
        return hit
      }
    }
    return panel?.screen ?? mainWindow?.screen ?? NSScreen.main ?? NSScreen.screens[0]
  }

  private func currentTargetScreen() -> NSScreen {
    let mouseLoc = NSEvent.mouseLocation
    if let hit = NSScreen.screens.first(where: { NSMouseInRect(mouseLoc, $0.frame, false) }) {
      return hit
    }
    return panel?.screen ?? mainWindow?.screen ?? NSScreen.main ?? NSScreen.screens[0]
  }

  private func installSpaceObserver() {
    if spaceObserver != nil { return }
    spaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.activeSpaceDidChangeNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      guard let self, self.isVisible, let p = self.panel else { return }
      p.orderFrontRegardless()
    }
  }

  // MARK: - Carbon Global HotKey (Sandbox-safe, zero Accessibility prompt)

  private func registerGlobalHotKey() -> (registered: Bool, label: String) {
    unregisterGlobalHotKey()
    Self.activeHotKeyReceiver = self

    var eventSpec = EventTypeSpec(
      eventClass: OSType(kEventClassKeyboard),
      eventKind: UInt32(kEventHotKeyPressed)
    )
    let installStatus = InstallEventHandler(
      GetApplicationEventTarget(),
      { _, _, _ -> OSStatus in
        DispatchQueue.main.async {
          PsyberCinemaOverlayController.activeHotKeyReceiver?.handleHotKeyPressed()
        }
        return noErr
      },
      1,
      &eventSpec,
      nil,
      &hotKeyHandlerRef
    )
    guard installStatus == noErr else {
      return (false, "⌥ Space")
    }

    let hotKeyId = EventHotKeyID(signature: OSType(0x50535942), id: 1) // 'PSYB'
    // 首选 Option + Space；若被其他效率工具占用，自动回退 Control + Option + Space
    var ref: EventHotKeyRef?
    let primaryStatus = RegisterEventHotKey(
      UInt32(kVK_Space),
      UInt32(optionKey),
      hotKeyId,
      GetApplicationEventTarget(),
      0,
      &ref
    )
    if primaryStatus == noErr, let ref {
      hotKeyRef = ref
      return (true, "⌥ Space")
    }

    var fallbackRef: EventHotKeyRef?
    let fallbackStatus = RegisterEventHotKey(
      UInt32(kVK_Space),
      UInt32(controlKey | optionKey),
      hotKeyId,
      GetApplicationEventTarget(),
      0,
      &fallbackRef
    )
    if fallbackStatus == noErr, let fallbackRef {
      hotKeyRef = fallbackRef
      return (true, "⌃⌥ Space")
    }
    return (false, "⌥ Space")
  }

  private func unregisterGlobalHotKey() {
    if let ref = hotKeyRef {
      UnregisterEventHotKey(ref)
      hotKeyRef = nil
    }
    if let handler = hotKeyHandlerRef {
      RemoveEventHandler(handler)
      hotKeyHandlerRef = nil
    }
    if Self.activeHotKeyReceiver === self {
      Self.activeHotKeyReceiver = nil
    }
  }

  private func handleHotKeyPressed() {
    guard isVisible else { return }
    store.toggleHotkeyComposer()
  }
}
