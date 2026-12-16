import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

@immutable
class PickedImage {
  const PickedImage({
    required this.bytes,
    required this.filename,
    required this.mimeType,
    this.localPath,
  });

  final List<int> bytes;
  final String filename;
  final String mimeType;
  final String? localPath;

  bool get isVideo =>
      mimeType.startsWith('video/') || isVideoFilename(filename);
}

typedef ImageFilePicker = Future<PickedImage?> Function();

const MethodChannel _iosMediaChannel = MethodChannel('psyber/media');

String inferImageMimeType(String filename) {
  final lower = filename.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.heic') || lower.endsWith('.heif')) return 'image/heic';
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.webm')) return 'video/webm';
  return 'application/octet-stream';
}

bool isVideoFilename(String filename) {
  final lower = filename.toLowerCase();
  return lower.endsWith('.mp4') ||
      lower.endsWith('.mov') ||
      lower.endsWith('.m4v') ||
      lower.endsWith('.webm');
}

bool isImageFilename(String filename) {
  final lower = filename.toLowerCase();
  return lower.endsWith('.png') ||
      lower.endsWith('.jpg') ||
      lower.endsWith('.jpeg') ||
      lower.endsWith('.webp') ||
      lower.endsWith('.gif') ||
      lower.endsWith('.heic') ||
      lower.endsWith('.bmp');
}

Future<PickedImage?> loadPickedFileFromPath(String filePath) async {
  final file = File(filePath);
  if (!await file.exists()) return null;
  final filename = file.uri.pathSegments.isNotEmpty
      ? file.uri.pathSegments.last
      : 'image.png';
  final isVideo = isVideoFilename(filename);
  if (!isImageFilename(filename) && !isVideo) {
    return null;
  }
  final bytes = isVideo ? const <int>[] : await file.readAsBytes();
  return PickedImage(
    bytes: bytes,
    filename: filename,
    mimeType: inferImageMimeType(filename),
    localPath: filePath,
  );
}

/// 零第三方依赖的本机图片/短视频选择器：
/// - macOS 调用原生选文件窗；
/// - iOS 通过原生 `psyber/media` 通道拉起 `PHPickerViewController`（免相册权限弹窗，支持图片与短视频）；
/// - 离线测试可注入 Fake。
Future<PickedImage?> defaultPlatformImagePicker() async {
  if (kIsWeb) return null;
  if (Platform.isIOS) {
    try {
      final res = await _iosMediaChannel.invokeMethod<dynamic>('pickMedia');
      if (res is! Map<dynamic, dynamic>) return null;
      final type = (res['type'] as String? ?? '').trim();
      final filename = (res['filename'] as String? ?? '').trim();
      final mimeType = (res['mimeType'] as String? ?? '').trim();
      if (type == 'video') {
        final localPath = (res['localPath'] as String? ?? '').trim();
        if (localPath.isEmpty) return null;
        final resolvedName = filename.isNotEmpty ? filename : 'video.mov';
        return PickedImage(
          bytes: const <int>[],
          filename: resolvedName,
          mimeType: mimeType.isNotEmpty ? mimeType : inferImageMimeType(resolvedName),
          localPath: localPath,
        );
      }
      final rawBytes = res['bytes'];
      if (rawBytes is Uint8List && rawBytes.isNotEmpty) {
        final resolvedName = filename.isNotEmpty ? filename : 'photo.jpg';
        return PickedImage(
          bytes: rawBytes,
          filename: resolvedName,
          mimeType: mimeType.isNotEmpty ? mimeType : inferImageMimeType(resolvedName),
        );
      }
      return null;
    } on MissingPluginException {
      return null;
    } catch (_) {
      return null;
    }
  }
  if (!Platform.isMacOS) return null;
  final result = await Process.run('osascript', [
    '-e',
    'POSIX path of (choose file of type {"public.image", "public.movie"} with prompt "选择图片或短视频")',
  ]);
  if (result.exitCode != 0) return null;
  final filePath = (result.stdout as String).trim();
  if (filePath.isEmpty) return null;
  return loadPickedFileFromPath(filePath);
}
