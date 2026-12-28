import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import '../../shared/link_opener.dart';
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

  /// 测试可注入覆盖钩子（仅用于离线单测验证原生拉起分支）。
  @visibleForTesting
  static Future<OpenAppResult> Function(String bundleId)? openAppByBundleIdOverride;

  @visibleForTesting
  static Future<bool> Function(String url)? openExternalUrlOverride;

  @visibleForTesting
  static Future<OpenAppResult> Function(String iinaUrl)? openIinaUrlOverride;

  /// Spec 12 §4.2：macOS 原生通过 `iina://weblink` 唤起 IINA 播放 OpenList 签名流（可选外挂字幕）。
  static Future<WatchSourceLaunchResult> launchIinaStream(
    String iinaUrl, {
    String? title,
    TargetPlatform? platformOverride,
  }) async {
    final cleanUrl = iinaUrl.trim();
    if (!cleanUrl.toLowerCase().startsWith('iina://')) {
      return const WatchSourceLaunchResult(ok: false, message: '无效的 IINA 唤起链接');
    }
    final platform = platformOverride ?? defaultTargetPlatform;
    if (kIsWeb || platform != TargetPlatform.macOS) {
      return const WatchSourceLaunchResult(
        ok: false,
        message: 'OpenList 一键唤起 IINA 仅支持 macOS 桌面端',
      );
    }
    OpenAppResult res;
    if (openIinaUrlOverride != null) {
      res = await openIinaUrlOverride!(cleanUrl);
    } else {
      try {
        final raw = await _channel.invokeMethod<dynamic>('openIinaUrl', {
          'url': cleanUrl,
        });
        if (raw is Map<dynamic, dynamic>) {
          res = OpenAppResult(
            ok: raw['ok'] == true,
            reason: (raw['reason'] as String?)?.trim(),
            appName: (raw['appName'] as String?)?.trim(),
            error: (raw['error'] as String?)?.trim(),
          );
        } else {
          res = const OpenAppResult(ok: false, reason: 'launch_failed');
        }
      } on MissingPluginException {
        res = const OpenAppResult(ok: false, reason: 'unsupported_platform');
      } catch (e) {
        res = OpenAppResult(ok: false, reason: 'launch_failed', error: '$e');
      }
    }
    if (res.ok) {
      final cleanTitle = (title ?? '').trim();
      return WatchSourceLaunchResult(
        ok: true,
        launchedTarget: cleanTitle.isNotEmpty ? 'IINA · $cleanTitle' : 'IINA',
      );
    }
    final msg = switch (res.reason) {
      'not_installed' => '未在本机找到 IINA，请先安装 IINA 播放器后再试',
      'invalid_scheme' || 'missing_url' => '无效的 IINA 播放链接',
      _ => '未能唤起 IINA${res.error != null && res.error!.isNotEmpty ? '：${res.error}' : ''}',
    };
    return WatchSourceLaunchResult(ok: false, message: msg);
  }

  /// Spec 12 §4.2：macOS 沙盒合规拉起视频 App（原生 NSWorkspace.urlForApplication + openApplication）。
  static Future<OpenAppResult> openAppByBundleId(String bundleId) async {
    final clean = bundleId.trim();
    if (clean.isEmpty) {
      return const OpenAppResult(ok: false, reason: 'missing_bundle_id');
    }
    if (openAppByBundleIdOverride != null) {
      return openAppByBundleIdOverride!(clean);
    }
    if (!isSupported) {
      return const OpenAppResult(ok: false, reason: 'unsupported_platform');
    }
    try {
      final res = await _channel.invokeMethod<dynamic>('openAppByBundleId', {
        'bundleId': clean,
      });
      if (res is Map<dynamic, dynamic>) {
        return OpenAppResult(
          ok: res['ok'] == true,
          reason: (res['reason'] as String?)?.trim(),
          appName: (res['appName'] as String?)?.trim(),
          error: (res['error'] as String?)?.trim(),
        );
      }
      return const OpenAppResult(ok: false, reason: 'launch_failed');
    } on MissingPluginException {
      return const OpenAppResult(ok: false, reason: 'unsupported_platform');
    } catch (e) {
      return OpenAppResult(ok: false, reason: 'launch_failed', error: '$e');
    }
  }

  /// Spec 12 §4.2 统一拉起影视观看来源：
  /// - macOS：优先用 bundleId 原生拉起视频 App，未安装时若已填 url 则回退外链；
  /// - 移动端（iOS / Android）：有 url 时通过系统外部链接/Universal Link 拉起；仅记录桌面 bundleId 时给出温和引导。
  static Future<WatchSourceLaunchResult> launchWatchSource({
    String? appName,
    String? bundleId,
    String? url,
    TargetPlatform? platformOverride,
  }) async {
    final platform = platformOverride ?? defaultTargetPlatform;
    final cleanBundle = (bundleId ?? '').trim();
    final cleanApp = (appName ?? '').trim();
    final cleanUrl = (url ?? '').trim();

    Future<bool> openUrl(String target) {
      if (openExternalUrlOverride != null) {
        return openExternalUrlOverride!(target);
      }
      return openExternalHttpUrl(target);
    }

    if (!kIsWeb && platform == TargetPlatform.macOS) {
      if (cleanBundle.isNotEmpty) {
        final appRes = await openAppByBundleId(cleanBundle);
        if (appRes.ok) {
          return WatchSourceLaunchResult(
            ok: true,
            launchedTarget: appRes.appName ?? (cleanApp.isNotEmpty ? cleanApp : cleanBundle),
          );
        }
        if (cleanUrl.isNotEmpty) {
          final urlOk = await openUrl(cleanUrl);
          if (urlOk) {
            return WatchSourceLaunchResult(ok: true, launchedTarget: cleanUrl);
          }
        }
        final label = cleanApp.isNotEmpty ? cleanApp : cleanBundle;
        final msg = appRes.reason == 'not_installed'
            ? '未在本机找到「$label」，可先安装或补充网页链接'
            : '未能打开「$label」${appRes.error != null && appRes.error!.isNotEmpty ? '：${appRes.error}' : ''}';
        return WatchSourceLaunchResult(ok: false, message: msg);
      }
      if (cleanUrl.isNotEmpty) {
        final urlOk = await openUrl(cleanUrl);
        return urlOk
            ? WatchSourceLaunchResult(ok: true, launchedTarget: cleanUrl)
            : const WatchSourceLaunchResult(ok: false, message: '无法打开该观看链接，请检查链接格式');
      }
      return const WatchSourceLaunchResult(ok: false, message: '暂未记录可拉起的应用或链接');
    }

    // 移动端 / 其他端：优先通过手填链接走系统外链/Universal Link
    if (cleanUrl.isNotEmpty) {
      final urlOk = await openUrl(cleanUrl);
      return urlOk
          ? WatchSourceLaunchResult(ok: true, launchedTarget: cleanUrl)
          : const WatchSourceLaunchResult(ok: false, message: '无法打开该观看链接，请检查链接格式');
    }
    if (cleanBundle.isNotEmpty) {
      return const WatchSourceLaunchResult(
        ok: false,
        message: '该来源为桌面端应用，可补充链接以在移动端拉起',
      );
    }
    return const WatchSourceLaunchResult(ok: false, message: '暂未记录可拉起的应用或链接');
  }
}

@immutable
class OpenAppResult {
  const OpenAppResult({
    required this.ok,
    this.reason,
    this.appName,
    this.error,
  });

  final bool ok;
  final String? reason;
  final String? appName;
  final String? error;
}

@immutable
class WatchSourceLaunchResult {
  const WatchSourceLaunchResult({
    required this.ok,
    this.launchedTarget,
    this.message,
    this.warning,
  });

  final bool ok;
  final String? launchedTarget;
  final String? message;
  final String? warning;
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
