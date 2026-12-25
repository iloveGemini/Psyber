// Apple 原生离线播客转写 CLI（Spec 13 §7.4）：
// - 仅依赖 macOS 26+ 内置 Speech.framework（SpeechAnalyzer + SpeechTranscriber）；
// - 零第三方模型、零 Whisper 依赖，纯本地神经引擎离线转写；
// - 用法：apple_speech_helper <audio_path> [locale_id]
// - stdout 输出 JSON：{ "ok": true, "engine": "apple_speech", "language": "zh-CN", "segments": [{ "startSec": 0.0, "endSec": 5.2, "text": "..." }], "fullText": "..." }

import AVFoundation
import CoreMedia
import Foundation
import Speech

struct SegmentPayload: Codable {
  let startSec: Double
  let endSec: Double
  let text: String
}

struct SuccessPayload: Codable {
  let ok: Bool
  let engine: String
  let language: String
  let segments: [SegmentPayload]
  let fullText: String
}

struct ErrorPayload: Codable {
  let ok: Bool
  let code: String
  let error: String
}

func emitJSON<T: Encodable>(_ payload: T) {
  let encoder = JSONEncoder()
  encoder.outputFormatting = [.withoutEscapingSlashes]
  if let data = try? encoder.encode(payload), let str = String(data: data, encoding: .utf8) {
    print(str)
  } else {
    print("{\"ok\":false,\"code\":\"ENCODE_ERROR\",\"error\":\"JSON encode failed\"}")
  }
}

func roundSec(_ raw: Double) -> Double {
  guard raw.isFinite && raw >= 0 else { return 0 }
  return (raw * 100).rounded() / 100
}

@available(macOS 26.0, *)
func transcribeWithSpeechAnalyzer(audioURL: URL, localeId: String) async throws -> SuccessPayload {
  let requestedLocale = Locale(identifier: localeId)
  let supportedLocale = await SpeechTranscriber.supportedLocale(equivalentTo: requestedLocale)
  guard let locale = supportedLocale else {
    throw NSError(
      domain: "PsyberAppleSpeech",
      code: 4001,
      userInfo: [NSLocalizedDescriptionKey: "当前系统不支持语言 \(localeId) 的离线转写"]
    )
  }

  let transcriber = SpeechTranscriber(
    locale: locale,
    preset: .transcription
  )

  // 若离线语音模型尚未安装，按需触发系统内置模型下载
  let status = await AssetInventory.status(forModules: [transcriber])
  if status != .installed {
    if let downloader = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
      try await downloader.downloadAndInstall()
    }
  }

  let analyzer = SpeechAnalyzer(modules: [transcriber])
  let audioFile = try AVAudioFile(forReading: audioURL)

  let collectTask = Task<[SegmentPayload], Error> {
    var segments: [SegmentPayload] = []
    for try await result in transcriber.results {
      guard result.isFinal else { continue }
      let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
      guard !text.isEmpty else { continue }
      let start = roundSec(CMTimeGetSeconds(result.range.start))
      let end = roundSec(CMTimeGetSeconds(CMTimeRangeGetEnd(result.range)))
      segments.append(
        SegmentPayload(
          startSec: start,
          endSec: max(start, end),
          text: text
        )
      )
    }
    return segments
  }

  let lastSampleTime = try await analyzer.analyzeSequence(from: audioFile)
  if let lastSampleTime {
    try await analyzer.finalizeAndFinish(through: lastSampleTime)
  } else {
    await analyzer.cancelAndFinishNow()
  }

  let segments = try await collectTask.value
  let fullText = segments.map { $0.text }.joined(separator: "\n")
  return SuccessPayload(
    ok: true,
    engine: "apple_speech",
    language: locale.identifier,
    segments: segments,
    fullText: fullText
  )
}

@main
struct AppleSpeechHelperCLI {
  static func main() async {
    let args = CommandLine.arguments
    if args.count < 2 {
      emitJSON(ErrorPayload(ok: false, code: "INVALID_ARGS", error: "用法: apple_speech_helper <audio_path> [locale]"))
      exit(2)
    }
    let audioPath = args[1]
    let localeId = args.count >= 3 && !args[2].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      ? args[2].trimmingCharacters(in: .whitespacesAndNewlines)
      : "zh-CN"

    let audioURL = URL(fileURLWithPath: audioPath)
    guard FileManager.default.fileExists(atPath: audioURL.path) else {
      emitJSON(ErrorPayload(ok: false, code: "FILE_NOT_FOUND", error: "音频文件不存在: \(audioPath)"))
      exit(2)
    }

    if #available(macOS 26.0, *) {
      do {
        let result = try await transcribeWithSpeechAnalyzer(audioURL: audioURL, localeId: localeId)
        emitJSON(result)
        exit(0)
      } catch {
        emitJSON(ErrorPayload(ok: false, code: "TRANSCRIBE_FAILED", error: error.localizedDescription))
        exit(1)
      }
    } else {
      emitJSON(ErrorPayload(ok: false, code: "UNSUPPORTED_OS", error: "Apple 原生 SpeechAnalyzer 需要 macOS 26 及以上系统"))
      exit(3)
    }
  }
}
