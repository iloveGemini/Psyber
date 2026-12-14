import AVFoundation
import Cocoa
import CoreAudio
import FlutterMacOS
import Foundation

/// macOS 14.2+ CoreAudio Process Tap 系统音频采集控制器（零虚拟声卡依赖，默认包含本机所有输出含内置唱片角，支持按需 excludeSelf）。
final class PsyberSystemAudioController: NSObject {
  private let channel: FlutterMethodChannel

  private let lock = NSLock()
  private var isCapturing = false
  private var captureGeneration: Int = 0
  private var activeSession: AnyObject?
  private var updateTimer: Timer?
  private var autoStopTimer: Timer?

  init(channel: FlutterMethodChannel) {
    self.channel = channel
    super.init()
  }

  deinit {
    if #available(macOS 14.2, *) {
      cancelCapture()
    }
  }

  func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "isSupported":
      if #available(macOS 14.2, *) {
        result(true)
      } else {
        result(false)
      }
    case "startCapture":
      guard #available(macOS 14.2, *) else {
        result(
          FlutterError(
            code: "UNSUPPORTED_OS",
            message: "录制电脑正在播放的音频需要 macOS 14.2 或更高版本",
            details: nil
          )
        )
        return
      }
      let args = call.arguments as? [String: Any]
      let rawMax = (args?["maxDurationSec"] as? NSNumber)?.doubleValue ?? 15.0
      let maxDurationSec = min(30.0, max(3.0, rawMax))
      let excludeSelf = (args?["excludeSelf"] as? Bool) ?? false
      startCapture(maxDurationSec: maxDurationSec, excludeSelf: excludeSelf, result: result)
    case "stopCapture":
      guard #available(macOS 14.2, *) else {
        result(nil)
        return
      }
      stopCapture(result: result)
    case "cancelCapture":
      if #available(macOS 14.2, *) {
        cancelCapture()
      }
      result(true)
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  @available(macOS 14.2, *)
  private func startCapture(maxDurationSec: Double, excludeSelf: Bool, result: @escaping FlutterResult) {
    cancelCapture()

    let session = SystemAudioTapSession(maxDurationSec: maxDurationSec, excludeSelf: excludeSelf)
    do {
      try session.start()
    } catch {
      session.cancel()
      result(
        FlutterError(
          code: "SYSTEM_AUDIO_START_FAILED",
          message: "无法启动系统音频录制：\(error.localizedDescription)",
          details: nil
        )
      )
      return
    }

    lock.lock()
    captureGeneration += 1
    let gen = captureGeneration
    isCapturing = true
    activeSession = session
    lock.unlock()

    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.lock.lock()
      let stillActive = self.isCapturing && self.captureGeneration == gen
      self.lock.unlock()
      guard stillActive else { return }

      self.updateTimer?.invalidate()
      self.updateTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
        self?.emitProgressUpdate(generation: gen)
      }

      self.autoStopTimer?.invalidate()
      self.autoStopTimer = Timer.scheduledTimer(withTimeInterval: maxDurationSec, repeats: false) { [weak self] _ in
        self?.handleAutoStop(generation: gen)
      }
    }

    result(true)
  }

  @available(macOS 14.2, *)
  private func emitProgressUpdate(generation: Int) {
    lock.lock()
    guard isCapturing, captureGeneration == generation, let session = activeSession as? SystemAudioTapSession else {
      lock.unlock()
      return
    }
    lock.unlock()

    let snap = session.snapshot()
    channel.invokeMethod("onSystemAudioUpdate", arguments: [
      "durationSec": snap.elapsedSec,
      "remainingSec": snap.remainingSec,
      "level": snap.level,
      "hasAudio": snap.hasAudio,
    ])
  }

  @available(macOS 14.2, *)
  private func handleAutoStop(generation: Int) {
    lock.lock()
    guard isCapturing, captureGeneration == generation, let session = activeSession as? SystemAudioTapSession else {
      lock.unlock()
      return
    }
    isCapturing = false
    activeSession = nil
    lock.unlock()

    invalidateTimersOnMain()

    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let payload = session.finishAndReadPayload()
      DispatchQueue.main.async {
        guard let self else { return }
        self.lock.lock()
        let stillSameGen = self.captureGeneration == generation
        self.lock.unlock()
        guard stillSameGen else { return }
        self.channel.invokeMethod("onSystemAudioAutoStopped", arguments: payload)
      }
    }
  }

  @available(macOS 14.2, *)
  private func stopCapture(result: @escaping FlutterResult) {
    lock.lock()
    guard isCapturing, let session = activeSession as? SystemAudioTapSession else {
      lock.unlock()
      result(nil)
      return
    }
    isCapturing = false
    activeSession = nil
    lock.unlock()

    invalidateTimersOnMain()

    DispatchQueue.global(qos: .userInitiated).async {
      let payload = session.finishAndReadPayload()
      DispatchQueue.main.async {
        result(payload)
      }
    }
  }

  @available(macOS 14.2, *)
  private func cancelCapture() {
    lock.lock()
    captureGeneration += 1
    let session = activeSession as? SystemAudioTapSession
    isCapturing = false
    activeSession = nil
    lock.unlock()

    invalidateTimersOnMain()
    session?.cancel()
  }

  private func invalidateTimersOnMain() {
    if Thread.isMainThread {
      updateTimer?.invalidate()
      updateTimer = nil
      autoStopTimer?.invalidate()
      autoStopTimer = nil
    } else {
      DispatchQueue.main.async { [weak self] in
        self?.updateTimer?.invalidate()
        self?.updateTimer = nil
        self?.autoStopTimer?.invalidate()
        self?.autoStopTimer = nil
      }
    }
  }
}

@available(macOS 14.2, *)
private final class SystemAudioTapSession {
  private let maxDurationSec: Double
  private let excludeSelf: Bool
  private let writeQueue = DispatchQueue(label: "com.psyber.system_audio.write")
  private let metricLock = NSLock()

  private var tapID = AudioObjectID(kAudioObjectUnknown)
  private var aggregateDeviceID = AudioObjectID(kAudioObjectUnknown)
  private var ioProcID: AudioDeviceIOProcID?
  private var audioFile: AVAudioFile?
  private var tempAudioUrl: URL?

  private var startedAt = Date()
  private var latestLevel: Double = 0
  private var peakAmplitude: Float = 0
  private var framesCaptured: Int64 = 0
  private var hasFinished = false

  init(maxDurationSec: Double, excludeSelf: Bool = false) {
    self.maxDurationSec = maxDurationSec
    self.excludeSelf = excludeSelf
  }

  deinit {
    stopAndTearDown(deleteFile: true)
  }

  func start() throws {
    let excludeList: [NSNumber] = excludeSelf
      ? (Self.translatePIDToProcessObject(ProcessInfo.processInfo.processIdentifier)
          .map { [NSNumber(value: $0)] } ?? [])
      : []

    let tapDesc = CATapDescription(__stereoGlobalTapButExcludeProcesses: excludeList)
    tapDesc.name = "PsyberSystemAudioTap"
    tapDesc.isPrivate = true
    tapDesc.muteBehavior = .unmuted

    var newTapID = AudioObjectID(kAudioObjectUnknown)
    let tapStatus = AudioHardwareCreateProcessTap(tapDesc, &newTapID)
    guard tapStatus == noErr, newTapID != kAudioObjectUnknown else {
      throw NSError(domain: "PsyberSystemAudio", code: Int(tapStatus), userInfo: [
        NSLocalizedDescriptionKey: "创建系统音频分流失败（OSStatus \(tapStatus)）"
      ])
    }
    tapID = newTapID

    var asbd = AudioStreamBasicDescription()
    var asbdSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    var formatAddr = AudioObjectPropertyAddress(
      mSelector: kAudioTapPropertyFormat,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    let fmtStatus = AudioObjectGetPropertyData(newTapID, &formatAddr, 0, nil, &asbdSize, &asbd)
    guard fmtStatus == noErr else {
      throw NSError(domain: "PsyberSystemAudio", code: Int(fmtStatus), userInfo: [
        NSLocalizedDescriptionKey: "读取音频流格式失败（OSStatus \(fmtStatus)）"
      ])
    }
    guard let pcmFormat = AVAudioFormat(streamDescription: &asbd) else {
      throw NSError(domain: "PsyberSystemAudio", code: -1, userInfo: [
        NSLocalizedDescriptionKey: "无法初始化 PCM 音频格式"
      ])
    }

    let outputUID = try Self.getDefaultOutputDeviceUID()
    let aggDict: [String: Any] = [
      kAudioAggregateDeviceNameKey: "PsyberSystemAudioAggregateDevice",
      kAudioAggregateDeviceUIDKey: "com.psyber.system_audio.agg.\(UUID().uuidString)",
      kAudioAggregateDeviceMainSubDeviceKey: outputUID,
      kAudioAggregateDeviceIsPrivateKey: true,
      kAudioAggregateDeviceTapAutoStartKey: true,
      kAudioAggregateDeviceSubDeviceListKey: [
        [kAudioSubDeviceUIDKey: outputUID]
      ],
      kAudioAggregateDeviceTapListKey: [
        [
          kAudioSubTapUIDKey: tapDesc.uuid.uuidString,
          kAudioSubTapDriftCompensationKey: true,
        ]
      ],
    ]

    var newAggID = AudioObjectID(kAudioObjectUnknown)
    let aggStatus = AudioHardwareCreateAggregateDevice(aggDict as CFDictionary, &newAggID)
    guard aggStatus == noErr, newAggID != kAudioObjectUnknown else {
      throw NSError(domain: "PsyberSystemAudio", code: Int(aggStatus), userInfo: [
        NSLocalizedDescriptionKey: "创建聚合录音设备失败（OSStatus \(aggStatus)）"
      ])
    }
    aggregateDeviceID = newAggID

    let fileUrl = FileManager.default.temporaryDirectory
      .appendingPathComponent("psyber_sysaudio_\(UUID().uuidString).m4a")
    tempAudioUrl = fileUrl

    let targetSampleRate = min(48_000.0, max(16_000.0, pcmFormat.sampleRate))
    let aacSettings: [String: Any] = [
      AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
      AVSampleRateKey: targetSampleRate,
      AVNumberOfChannelsKey: Int(pcmFormat.channelCount),
      AVEncoderBitRateKey: 96_000,
    ]
    audioFile = try AVAudioFile(
      forWriting: fileUrl,
      settings: aacSettings,
      commonFormat: pcmFormat.commonFormat,
      interleaved: pcmFormat.isInterleaved
    )

    var newProcID: AudioDeviceIOProcID?
    let ioStatus = AudioDeviceCreateIOProcIDWithBlock(
      &newProcID,
      newAggID,
      writeQueue
    ) { [weak self] _, inInputData, _, _, _ in
      self?.handleInputBuffer(inInputData, pcmFormat: pcmFormat)
    }
    guard ioStatus == noErr, let proc = newProcID else {
      throw NSError(domain: "PsyberSystemAudio", code: Int(ioStatus), userInfo: [
        NSLocalizedDescriptionKey: "创建音频采集回调失败（OSStatus \(ioStatus)）"
      ])
    }
    ioProcID = proc

    startedAt = Date()
    let startStatus = AudioDeviceStart(newAggID, proc)
    guard startStatus == noErr else {
      throw NSError(domain: "PsyberSystemAudio", code: Int(startStatus), userInfo: [
        NSLocalizedDescriptionKey: "启动系统音频设备失败（OSStatus \(startStatus)）"
      ])
    }
  }

  private func handleInputBuffer(_ inInputData: UnsafePointer<AudioBufferList>, pcmFormat: AVAudioFormat) {
    guard let file = audioFile else { return }
    let bufListPtr = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
    guard let firstBuf = bufListPtr.first, firstBuf.mDataByteSize > 0 else { return }

    let bytesPerFrame = pcmFormat.streamDescription.pointee.mBytesPerFrame
    guard bytesPerFrame > 0 else { return }
    let frameCount = AVAudioFrameCount(firstBuf.mDataByteSize / bytesPerFrame)
    guard frameCount > 0,
          let pcmBuf = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: frameCount) else { return }
    pcmBuf.frameLength = frameCount

    let dstList = UnsafeMutableAudioBufferListPointer(pcmBuf.mutableAudioBufferList)
    let copyCount = min(bufListPtr.count, dstList.count)
    for i in 0..<copyCount {
      let src = bufListPtr[i]
      if let srcData = src.mData, let dstData = dstList[i].mData {
        let bytesToCopy = min(Int(src.mDataByteSize), Int(dstList[i].mDataByteSize))
        memcpy(dstData, srcData, bytesToCopy)
        dstList[i].mDataByteSize = UInt32(bytesToCopy)
      }
    }

    var localPeak: Float = 0
    var sumSq: Double = 0
    var sampleCount = 0
    let chCount = Int(pcmBuf.format.channelCount)
    let n = Int(pcmBuf.frameLength)
    let stride = max(1, pcmBuf.stride)
    if let chData = pcmBuf.floatChannelData {
      for c in 0..<chCount {
        let ptr = chData[c]
        for j in 0..<n {
          let v = ptr[j * stride]
          let av = abs(v)
          if av > localPeak { localPeak = av }
          sumSq += Double(v * v)
        }
        sampleCount += n
      }
    } else if let chData = pcmBuf.int16ChannelData {
      for c in 0..<chCount {
        let ptr = chData[c]
        for j in 0..<n {
          let v = Float(ptr[j * stride]) / 32768.0
          let av = abs(v)
          if av > localPeak { localPeak = av }
          sumSq += Double(v * v)
        }
        sampleCount += n
      }
    } else if let chData = pcmBuf.int32ChannelData {
      for c in 0..<chCount {
        let ptr = chData[c]
        for j in 0..<n {
          let v = Float(Double(ptr[j * stride]) / 2147483648.0)
          let av = abs(v)
          if av > localPeak { localPeak = av }
          sumSq += Double(v * v)
        }
        sampleCount += n
      }
    }

    let rms = sampleCount > 0 ? sqrt(sumSq / Double(sampleCount)) : 0.0
    let normalized = min(1.0, max(0.0, (rms - 0.004) * 5.0))

    metricLock.lock()
    latestLevel = normalized
    framesCaptured += Int64(frameCount)
    if localPeak > peakAmplitude {
      peakAmplitude = localPeak
    }
    metricLock.unlock()

    try? file.write(from: pcmBuf)
  }

  func snapshot() -> (elapsedSec: Double, remainingSec: Double, level: Double, hasAudio: Bool) {
    let elapsed = max(0.0, Date().timeIntervalSince(startedAt))
    let remaining = max(0.0, maxDurationSec - elapsed)
    metricLock.lock()
    let lvl = latestLevel
    let hasAudio = peakAmplitude > 0.0001
    metricLock.unlock()
    return (elapsed, remaining, lvl, hasAudio)
  }

  func finishAndReadPayload() -> [String: Any] {
    let elapsed = min(maxDurationSec, max(0.2, Date().timeIntervalSince(startedAt)))
    let fileUrl = tempAudioUrl
    stopAndTearDown(deleteFile: false)

    var audioBytes = Data()
    if let url = fileUrl {
      audioBytes = (try? Data(contentsOf: url)) ?? Data()
      try? FileManager.default.removeItem(at: url)
    }

    metricLock.lock()
    let totalFrames = framesCaptured
    let hasAudio = peakAmplitude > 0.0001 && !audioBytes.isEmpty
    metricLock.unlock()

    return [
      "bytes": FlutterStandardTypedData(bytes: audioBytes),
      "durationSec": elapsed,
      "mimeType": "audio/mp4",
      "hasAudio": hasAudio,
      "framesCaptured": totalFrames,
    ]
  }

  func cancel() {
    stopAndTearDown(deleteFile: true)
  }

  private func stopAndTearDown(deleteFile: Bool) {
    metricLock.lock()
    if hasFinished {
      metricLock.unlock()
      return
    }
    hasFinished = true
    metricLock.unlock()

    if let proc = ioProcID, aggregateDeviceID != AudioObjectID(kAudioObjectUnknown) {
      AudioDeviceStop(aggregateDeviceID, proc)
      AudioDeviceDestroyIOProcID(aggregateDeviceID, proc)
      ioProcID = nil
    }
    // 确保写队列排空并释放 AVAudioFile，写入完整的 m4a moov 尾标后再读文件
    writeQueue.sync {
      audioFile = nil
    }
    if aggregateDeviceID != AudioObjectID(kAudioObjectUnknown) {
      AudioHardwareDestroyAggregateDevice(aggregateDeviceID)
      aggregateDeviceID = AudioObjectID(kAudioObjectUnknown)
    }
    if tapID != AudioObjectID(kAudioObjectUnknown) {
      AudioHardwareDestroyProcessTap(tapID)
      tapID = AudioObjectID(kAudioObjectUnknown)
    }
    if deleteFile, let url = tempAudioUrl {
      try? FileManager.default.removeItem(at: url)
    }
    tempAudioUrl = nil
  }

  private static func translatePIDToProcessObject(_ pid: pid_t) -> AudioObjectID? {
    var inPID = pid
    var processObjectID = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    var addr = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    let status = AudioObjectGetPropertyData(
      AudioObjectID(kAudioObjectSystemObject),
      &addr,
      UInt32(MemoryLayout<pid_t>.size),
      &inPID,
      &size,
      &processObjectID
    )
    if status == noErr && processObjectID != kAudioObjectUnknown {
      return processObjectID
    }
    return nil
  }

  private static func getDefaultOutputDeviceUID() throws -> String {
    var deviceID = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    var addr = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyDefaultOutputDevice,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    let status = AudioObjectGetPropertyData(
      AudioObjectID(kAudioObjectSystemObject),
      &addr,
      0,
      nil,
      &size,
      &deviceID
    )
    guard status == noErr, deviceID != kAudioObjectUnknown else {
      throw NSError(domain: "PsyberSystemAudio", code: Int(status), userInfo: [
        NSLocalizedDescriptionKey: "未找到默认音频输出设备（OSStatus \(status)）"
      ])
    }

    var uidRef: Unmanaged<CFString>?
    var uidSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    var uidAddr = AudioObjectPropertyAddress(
      mSelector: kAudioDevicePropertyDeviceUID,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    let uidStatus = withUnsafeMutablePointer(to: &uidRef) { ptr in
      AudioObjectGetPropertyData(deviceID, &uidAddr, 0, nil, &uidSize, ptr)
    }
    guard uidStatus == noErr, let uid = uidRef?.takeRetainedValue() else {
      throw NSError(domain: "PsyberSystemAudio", code: Int(uidStatus), userInfo: [
        NSLocalizedDescriptionKey: "无法获取音频输出设备 UID（OSStatus \(uidStatus)）"
      ])
    }
    return uid as String
  }
}
