import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

@immutable
class PdfPreviewSnapshot {
  const PdfPreviewSnapshot({
    required this.pngBytes,
    required this.pageCount,
  });

  final Uint8List pngBytes;
  final int pageCount;
}

/// 零第三方依赖的原生文件预览桥接（macOS / iOS）：
/// - HTML / SVG：使用离线沙盒 WKWebView 拍取高清内联快照 + 打开独立交互预览窗/Sheet；
/// - PDF：使用原生 PDFKit 拍取首页快照（含页数）+ 打开多页翻阅窗；
/// - 通用/未知文件：调用系统 QuickLook（macOS QLPreviewPanel / iOS QLPreviewController）或系统默认应用打开。
abstract class FilePreviewBridgeBackend {
  bool get supportsWebPreview;
  bool get supportsPdfPreview;
  bool get supportsQuickLook;
  bool get supportsOpenWithSystem;

  Future<Uint8List?> renderWebSnapshot({
    required String content,
    required String kind,
    required bool isDark,
    double width = 640,
    double height = 460,
  });

  Future<bool> openInteractiveWebPreview({
    required String title,
    required String content,
    required String kind,
    required bool isDark,
  });

  Future<PdfPreviewSnapshot?> renderPdfThumbnail({
    required String url,
    required String token,
    required String cacheKey,
    double width = 640,
  });

  Future<bool> openPdfPreview({
    required String title,
    required String url,
    required String token,
    required String cacheKey,
  });

  Future<bool> openQuickLookOrSystem({
    required String url,
    required String token,
    required String filename,
    String? mimeType,
    bool preferQuickLook = true,
  });
}

class _MethodChannelFilePreviewBackend implements FilePreviewBridgeBackend {
  const _MethodChannelFilePreviewBackend();

  static const MethodChannel _channel = MethodChannel('psyber/file_preview');

  bool get _isApple =>
      !kIsWeb &&
      (defaultTargetPlatform == TargetPlatform.macOS ||
          defaultTargetPlatform == TargetPlatform.iOS);

  @override
  bool get supportsWebPreview => _isApple;

  @override
  bool get supportsPdfPreview => _isApple;

  @override
  bool get supportsQuickLook => _isApple;

  @override
  bool get supportsOpenWithSystem =>
      !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;

  @override
  Future<Uint8List?> renderWebSnapshot({
    required String content,
    required String kind,
    required bool isDark,
    double width = 640,
    double height = 460,
  }) async {
    if (!supportsWebPreview) return null;
    try {
      final res = await _channel.invokeMethod<dynamic>('renderWebSnapshot', {
        'content': content,
        'kind': kind,
        'isDark': isDark,
        'width': width,
        'height': height,
      });
      if (res is Uint8List && res.isNotEmpty) return res;
      return null;
    } on MissingPluginException {
      return null;
    } catch (_) {
      return null;
    }
  }

  @override
  Future<bool> openInteractiveWebPreview({
    required String title,
    required String content,
    required String kind,
    required bool isDark,
  }) async {
    if (!supportsWebPreview) return false;
    try {
      final res = await _channel.invokeMethod<dynamic>('openInteractiveWebPreview', {
        'title': title,
        'content': content,
        'kind': kind,
        'isDark': isDark,
      });
      return res == true;
    } on MissingPluginException {
      return false;
    } catch (_) {
      return false;
    }
  }

  @override
  Future<PdfPreviewSnapshot?> renderPdfThumbnail({
    required String url,
    required String token,
    required String cacheKey,
    double width = 640,
  }) async {
    if (!supportsPdfPreview) return null;
    try {
      final res = await _channel.invokeMethod<dynamic>('renderPdfThumbnail', {
        'url': url,
        'token': token,
        'cacheKey': cacheKey,
        'width': width,
      });
      if (res is Map<dynamic, dynamic>) {
        final bytes = res['bytes'];
        final pageCount = (res['pageCount'] as num?)?.toInt() ?? 0;
        if (bytes is Uint8List && bytes.isNotEmpty) {
          return PdfPreviewSnapshot(pngBytes: bytes, pageCount: pageCount);
        }
      }
      return null;
    } on MissingPluginException {
      return null;
    } catch (_) {
      return null;
    }
  }

  @override
  Future<bool> openPdfPreview({
    required String title,
    required String url,
    required String token,
    required String cacheKey,
  }) async {
    if (!supportsPdfPreview) return false;
    try {
      final res = await _channel.invokeMethod<dynamic>('openPdfPreview', {
        'title': title,
        'url': url,
        'token': token,
        'cacheKey': cacheKey,
      });
      return res == true;
    } on MissingPluginException {
      return false;
    } catch (_) {
      return false;
    }
  }

  @override
  Future<bool> openQuickLookOrSystem({
    required String url,
    required String token,
    required String filename,
    String? mimeType,
    bool preferQuickLook = true,
  }) async {
    if (!supportsQuickLook && !supportsOpenWithSystem) return false;
    try {
      final res = await _channel.invokeMethod<dynamic>('openQuickLookOrSystem', {
        'url': url,
        'token': token,
        'filename': filename,
        if (mimeType != null && mimeType.trim().isNotEmpty) 'mimeType': mimeType.trim(),
        'preferQuickLook': preferQuickLook,
      });
      return res == true;
    } on MissingPluginException {
      return false;
    } catch (_) {
      return false;
    }
  }
}

class FilePreviewBridge {
  static const FilePreviewBridgeBackend _defaultBackend =
      _MethodChannelFilePreviewBackend();

  @visibleForTesting
  static FilePreviewBridgeBackend? debugTestOverride;

  static FilePreviewBridgeBackend get _backend =>
      debugTestOverride ?? _defaultBackend;

  static bool get supportsWebPreview => _backend.supportsWebPreview;
  static bool get supportsPdfPreview => _backend.supportsPdfPreview;
  static bool get supportsQuickLook => _backend.supportsQuickLook;
  static bool get supportsOpenWithSystem => _backend.supportsOpenWithSystem;

  static Future<Uint8List?> renderWebSnapshot({
    required String content,
    required String kind,
    required bool isDark,
    double width = 640,
    double height = 460,
  }) =>
      _backend.renderWebSnapshot(
        content: content,
        kind: kind,
        isDark: isDark,
        width: width,
        height: height,
      );

  static Future<bool> openInteractiveWebPreview({
    required String title,
    required String content,
    required String kind,
    required bool isDark,
  }) =>
      _backend.openInteractiveWebPreview(
        title: title,
        content: content,
        kind: kind,
        isDark: isDark,
      );

  static Future<PdfPreviewSnapshot?> renderPdfThumbnail({
    required String url,
    required String token,
    required String cacheKey,
    double width = 640,
  }) =>
      _backend.renderPdfThumbnail(
        url: url,
        token: token,
        cacheKey: cacheKey,
        width: width,
      );

  static Future<bool> openPdfPreview({
    required String title,
    required String url,
    required String token,
    required String cacheKey,
  }) =>
      _backend.openPdfPreview(
        title: title,
        url: url,
        token: token,
        cacheKey: cacheKey,
      );

  static Future<bool> openQuickLookOrSystem({
    required String url,
    required String token,
    required String filename,
    String? mimeType,
    bool preferQuickLook = true,
  }) =>
      _backend.openQuickLookOrSystem(
        url: url,
        token: token,
        filename: filename,
        mimeType: mimeType,
        preferQuickLook: preferQuickLook,
      );
}
