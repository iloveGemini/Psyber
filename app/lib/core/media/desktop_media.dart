import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'image_picker.dart';

@immutable
class ExtractedVideoClip {
  const ExtractedVideoClip({
    required this.filename,
    required this.durationSec,
    required this.frames,
  });

  final String filename;
  final double durationSec;
  final List<List<int>> frames;
}

@immutable
class CompressedVideoResult {
  const CompressedVideoResult({
    required this.path,
    required this.mimeType,
    required this.sizeBytes,
    required this.durationSec,
    this.tooLong = false,
  });

  final String path;
  final String mimeType;
  final int sizeBytes;
  final double durationSec;
  final bool tooLong;

  bool get hasFile => path.isNotEmpty && sizeBytes > 0;
}

/// 判断是否应先走原生 AVFoundation 压缩为 720p/Medium H.264 MP4：
/// - 超过 8 MB（为 Gemini 14 MiB 内联上限留足余量）；或
/// - 非 `video/mp4`（如 iPhone 默认 `.mov` QuickTime，转 mp4 体积更小且兼容性更稳）。
bool shouldCompressVideoBeforeUpload({
  required int rawSizeBytes,
  required String mimeType,
  int compressThresholdBytes = 8 * 1024 * 1024,
}) {
  if (rawSizeBytes <= 0) return false;
  if (rawSizeBytes > compressThresholdBytes) return true;
  return mimeType.trim().toLowerCase() != 'video/mp4';
}

/// 判断是否采用压缩产物替代原片上传：
/// - 压缩后超过上传上限（20 MB）时一律不采用（由调用方决定保留合法原片或回落抽帧）；
/// - 原片本就是 `video/mp4` 且压缩反而变大或持平时，保留原片。
bool shouldUseCompressedVideo({
  required int rawSizeBytes,
  required String rawMimeType,
  required int compressedSizeBytes,
  int maxRawVideoBytes = 20 * 1024 * 1024,
}) {
  if (compressedSizeBytes <= 0 || compressedSizeBytes > maxRawVideoBytes) {
    return false;
  }
  final rawIsMp4 = rawMimeType.trim().toLowerCase() == 'video/mp4';
  if (rawIsMp4 && compressedSizeBytes >= rawSizeBytes) {
    return false;
  }
  return true;
}

/// 将压缩后的文件名后缀规整为 `.mp4`。
String normalizeCompressedVideoFilename(String filename) {
  final trimmed = filename.trim();
  if (trimmed.isEmpty) return 'video.mp4';
  final dot = trimmed.lastIndexOf('.');
  if (dot <= 0) return '$trimmed.mp4';
  return '${trimmed.substring(0, dot)}.mp4';
}

@immutable
class DesktopClipboardResult {
  const DesktopClipboardResult({
    this.image,
    this.filePaths = const <String>[],
  });

  final PickedImage? image;
  final List<String> filePaths;
}

/// 零第三方依赖的原生媒体桥接（macOS 剪贴板粘贴/拖拽/抽帧/压缩；iOS 支持短视频抽帧与压缩）。
class DesktopMediaBridge {
  static const MethodChannel _channel = MethodChannel('psyber/desktop_media');
  static const MethodChannel _iosMediaChannel = MethodChannel('psyber/media');

  static bool get isSupported =>
      !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;

  static bool get supportsVideoFrameExtraction =>
      !kIsWeb &&
      (defaultTargetPlatform == TargetPlatform.macOS ||
          defaultTargetPlatform == TargetPlatform.iOS);

  static bool get supportsNativeVideoPlayer => supportsVideoFrameExtraction;

  static void listenDropEvents({
    required void Function(bool active) onDragStateChanged,
    required void Function(List<String> paths) onFilesDropped,
  }) {
    if (!isSupported) return;
    _channel.setMethodCallHandler((call) async {
      if (call.method == 'onDragStateChanged') {
        onDragStateChanged(call.arguments == true);
      } else if (call.method == 'onFilesDropped') {
        final raw = call.arguments;
        if (raw is List<dynamic>) {
          final paths = raw.whereType<String>().where((p) => p.isNotEmpty).toList();
          if (paths.isNotEmpty) {
            onFilesDropped(paths);
          }
        }
      }
    });
  }

  static void clearDropEvents() {
    if (!isSupported) return;
    _channel.setMethodCallHandler(null);
  }

  static Future<DesktopClipboardResult?> readClipboardMedia() async {
    if (!isSupported) return null;
    try {
      final res = await _channel.invokeMethod<dynamic>('readClipboardMedia');
      if (res is! Map<dynamic, dynamic>) return null;
      final rawPaths = res['filePaths'];
      if (rawPaths is List<dynamic>) {
        final paths = rawPaths.whereType<String>().where((p) => p.isNotEmpty).toList();
        if (paths.isNotEmpty) {
          return DesktopClipboardResult(filePaths: paths);
        }
      }
      final rawBytes = res['bytes'];
      if (rawBytes is Uint8List && rawBytes.isNotEmpty) {
        return DesktopClipboardResult(
          image: PickedImage(
            bytes: rawBytes,
            filename: res['filename'] as String? ?? 'clipboard.png',
            mimeType: res['mimeType'] as String? ?? 'image/png',
          ),
        );
      }
      return null;
    } on MissingPluginException {
      return null;
    } catch (_) {
      return null;
    }
  }

  /// 调用 macOS / iOS 原生 AVFoundation 将短视频压为 720p/Medium H.264 `.mp4` 临时文件；
  /// 调用方上传完毕后须自行删除返回的临时文件。
  static Future<CompressedVideoResult?> compressVideo(
    String path, {
    int targetMaxBytes = 13 * 1024 * 1024,
    double maxDurationSec = 90.0,
  }) async {
    if (!supportsVideoFrameExtraction) return null;
    final ch = defaultTargetPlatform == TargetPlatform.iOS
        ? _iosMediaChannel
        : _channel;
    try {
      final res = await ch.invokeMethod<dynamic>('compressVideo', {
        'path': path,
        'targetMaxBytes': targetMaxBytes,
        'maxDurationSec': maxDurationSec,
      });
      if (res is! Map<dynamic, dynamic>) return null;
      if (res['tooLong'] == true) {
        return CompressedVideoResult(
          path: '',
          mimeType: 'video/mp4',
          sizeBytes: 0,
          durationSec: (res['durationSec'] as num?)?.toDouble() ?? 0.0,
          tooLong: true,
        );
      }
      final outPath = (res['path'] as String?)?.trim() ?? '';
      final sizeBytes = (res['sizeBytes'] as num?)?.toInt() ?? 0;
      if (outPath.isEmpty || sizeBytes <= 0) return null;
      return CompressedVideoResult(
        path: outPath,
        mimeType: (res['mimeType'] as String?)?.trim().isNotEmpty == true
            ? (res['mimeType'] as String).trim()
            : 'video/mp4',
        sizeBytes: sizeBytes,
        durationSec: (res['durationSec'] as num?)?.toDouble() ?? 0.0,
      );
    } on MissingPluginException {
      return null;
    } catch (_) {
      return null;
    }
  }

  static Future<ExtractedVideoClip?> extractVideoFrames(
    String path, {
    int maxFrames = 4,
    bool keepTempFile = false,
  }) async {
    if (!supportsVideoFrameExtraction) return null;
    final ch = defaultTargetPlatform == TargetPlatform.iOS
        ? _iosMediaChannel
        : _channel;
    try {
      final res = await ch.invokeMethod<dynamic>('extractVideoFrames', {
        'path': path,
        'maxFrames': maxFrames,
        'keepTempFile': keepTempFile,
      });
      if (res is! Map<dynamic, dynamic>) return null;
      final duration = (res['durationSec'] as num?)?.toDouble() ?? 0.0;
      final rawFrames = res['frames'];
      if (rawFrames is! List<dynamic>) return null;
      final frames = <List<int>>[];
      for (final f in rawFrames) {
        if (f is Uint8List && f.isNotEmpty) {
          frames.add(f);
        }
      }
      if (frames.isEmpty) return null;
      final file = File(path);
      final name = file.uri.pathSegments.isNotEmpty
          ? file.uri.pathSegments.last
          : 'video.mp4';
      return ExtractedVideoClip(
        filename: name,
        durationSec: duration,
        frames: frames,
      );
    } on MissingPluginException {
      return null;
    } catch (_) {
      return null;
    }
  }

  /// 调用 macOS / iOS 原生 AVKit 播放已上传的完整短视频（自动缓存至本地）。
  static Future<bool> playVideo({
    required String url,
    required String token,
    required String mediaHash,
    String? mimeType,
    bool bypassCache = false,
  }) async {
    if (!supportsNativeVideoPlayer) return false;
    final ch = defaultTargetPlatform == TargetPlatform.iOS
        ? _iosMediaChannel
        : _channel;
    try {
      final ok = await ch.invokeMethod<dynamic>('playVideo', {
        'url': url,
        'token': token,
        'mediaHash': mediaHash,
        if (mimeType != null && mimeType.trim().isNotEmpty) 'mimeType': mimeType.trim(),
        if (bypassCache) 'bypassCache': true,
      });
      return ok == true;
    } on MissingPluginException {
      return false;
    } catch (_) {
      return false;
    }
  }

  static bool get supportsSaveMedia => supportsVideoFrameExtraction;

  static bool get supportsRevealInFinder => isSupported;

  static bool get supportsCopyImage => isSupported;

  /// 保存远程媒体到本地：
  /// - macOS：一键直存 ~/Downloads（自动重名去重）；
  /// - iOS：图片/视频默认写入系统相册（mode='share' 或音频条拉起系统分享/存储到“文件”）。
  static Future<SaveMediaResult> saveMedia({
    required String url,
    required String token,
    required String kind,
    String? filename,
    String? mimeType,
    String mode = 'auto',
  }) async {
    if (!supportsSaveMedia) {
      return const SaveMediaResult(ok: false, error: '当前平台暂不支持本地保存');
    }
    final ch = defaultTargetPlatform == TargetPlatform.iOS
        ? _iosMediaChannel
        : _channel;
    try {
      final res = await ch.invokeMethod<dynamic>('saveMedia', {
        'url': url,
        'token': token,
        'kind': kind,
        if (filename != null && filename.trim().isNotEmpty)
          'filename': filename.trim(),
        if (mimeType != null && mimeType.trim().isNotEmpty)
          'mimeType': mimeType.trim(),
        'mode': mode,
      });
      if (res is Map<dynamic, dynamic>) {
        return SaveMediaResult(
          ok: res['ok'] == true,
          destination: res['destination'] as String?,
          savedPath: res['savedPath'] as String?,
          filename: res['filename'] as String?,
          error: res['error'] as String?,
          denied: res['denied'] == true,
        );
      }
      return const SaveMediaResult(ok: false, error: '保存未返回结果');
    } on MissingPluginException {
      return const SaveMediaResult(ok: false, error: '原生保存通道未就绪');
    } catch (e) {
      return SaveMediaResult(ok: false, error: '$e');
    }
  }

  static Future<bool> revealInFinder(String path) async {
    if (!supportsRevealInFinder || path.trim().isEmpty) return false;
    try {
      final ok = await _channel.invokeMethod<dynamic>('revealInFinder', {
        'path': path,
      });
      return ok == true;
    } catch (_) {
      return false;
    }
  }

  static Future<bool> copyImage({
    required String url,
    required String token,
  }) async {
    if (!supportsCopyImage) return false;
    try {
      final ok = await _channel.invokeMethod<dynamic>('copyImage', {
        'url': url,
        'token': token,
      });
      return ok == true;
    } catch (_) {
      return false;
    }
  }
}

@immutable
class SaveMediaResult {
  const SaveMediaResult({
    required this.ok,
    this.destination,
    this.savedPath,
    this.filename,
    this.error,
    this.denied = false,
  });

  final bool ok;
  final String? destination;
  final String? savedPath;
  final String? filename;
  final String? error;
  final bool denied;
}
