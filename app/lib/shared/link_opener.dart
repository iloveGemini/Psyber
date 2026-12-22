import 'dart:async';
import 'dart:io' show Platform, Process;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../core/state/app_controller.dart';
import '../features/hub/shelf_detail_page.dart';
import '../features/space/desk_page.dart';

/// 站内与外链统一处理作用域：挂在 RoomShell / ChatPage 顶层，让任意位置的 RichMessageText 都能响应点击跳转。
class PsyberLinkScope extends InheritedWidget {
  const PsyberLinkScope({
    super.key,
    required this.onOpenLink,
    required super.child,
  });

  final ValueChanged<String> onOpenLink;

  static ValueChanged<String>? maybeOf(BuildContext context) {
    return context
        .dependOnInheritedWidgetOfExactType<PsyberLinkScope>()
        ?.onOpenLink;
  }

  @override
  bool updateShouldNotify(covariant PsyberLinkScope oldWidget) {
    return onOpenLink != oldWidget.onOpenLink;
  }
}

enum PsyberLinkKind {
  externalUrl,
  deskFile,
  hubItem,
  invalid,
}

@immutable
class ParsedPsyberLink {
  const ParsedPsyberLink._({
    required this.kind,
    this.url,
    this.deskPath,
    this.hubItemId,
  });

  const ParsedPsyberLink.externalUrl(String value)
      : this._(kind: PsyberLinkKind.externalUrl, url: value);

  const ParsedPsyberLink.deskFile(String path)
      : this._(kind: PsyberLinkKind.deskFile, deskPath: path);

  const ParsedPsyberLink.hubItem(String itemId)
      : this._(kind: PsyberLinkKind.hubItem, hubItemId: itemId);

  const ParsedPsyberLink.invalid() : this._(kind: PsyberLinkKind.invalid);

  final PsyberLinkKind kind;
  final String? url;
  final String? deskPath;
  final String? hubItemId;
}

final RegExp _validHubItemIdPattern = RegExp(r'^[A-Za-z0-9_-]{1,80}$');

/// 安全校验并解析聊天正文中的富文本链接：
/// - 仅允许 `http://`、`https://` 外链，以及站内 `psyber://desk/<相对路径>` 与 `psyber://hub/<itemId>`；
/// - 严禁 `file://`、`javascript:`、`psyber://private/...` 或路径穿越 `..`。
ParsedPsyberLink parsePsyberLink(String rawUrl) {
  final trimmed = rawUrl.trim();
  if (trimmed.isEmpty) return const ParsedPsyberLink.invalid();

  final lower = trimmed.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    if (RegExp(r'[\u0000-\u001f\u007f\s]').hasMatch(trimmed)) {
      return const ParsedPsyberLink.invalid();
    }
    final uri = Uri.tryParse(trimmed);
    if (uri == null || uri.host.trim().isEmpty) {
      return const ParsedPsyberLink.invalid();
    }
    return ParsedPsyberLink.externalUrl(uri.toString());
  }

  if (lower.startsWith('psyber://desk/')) {
    final rawPath = trimmed
        .substring('psyber://desk/'.length)
        .split(RegExp(r'[?#]'))
        .first;
    String decoded;
    try {
      // Dart 的 Uri.decodeFull/decodeComponent 遇到未编码的非 ASCII 字符（如中文文件名）会抛异常；
      // 仅对连续的 %XX 字节序列按 UTF-8 解码，既兼容原生中文路径，也保留对 %2e%2e 等编码穿越的拦截。
      decoded = rawPath.replaceAllMapped(
        RegExp(r'(?:%[0-9A-Fa-f]{2})+'),
        (m) => Uri.decodeComponent(m.group(0)!),
      );
    } catch (_) {
      return const ParsedPsyberLink.invalid();
    }
    final normalized = decoded
        .replaceAll('\\', '/')
        .replaceFirst(RegExp(r'^/+'), '')
        .trim();
    if (normalized.isEmpty ||
        normalized.contains('\u0000') ||
        normalized.startsWith('~') ||
        RegExp(r'^[a-zA-Z]:').hasMatch(normalized)) {
      return const ParsedPsyberLink.invalid();
    }
    final segments = normalized.split('/');
    for (final seg in segments) {
      if (seg.isEmpty || seg == '.' || seg == '..' || seg.startsWith('.')) {
        return const ParsedPsyberLink.invalid();
      }
    }
    return ParsedPsyberLink.deskFile(segments.join('/'));
  }

  if (lower.startsWith('psyber://hub/')) {
    final rawId = trimmed.substring('psyber://hub/'.length).trim();
    final cleanId = rawId.split(RegExp(r'[/?#]')).first.trim();
    if (!_validHubItemIdPattern.hasMatch(cleanId)) {
      return const ParsedPsyberLink.invalid();
    }
    return ParsedPsyberLink.hubItem(cleanId);
  }

  return const ParsedPsyberLink.invalid();
}

const MethodChannel _macLinkChannel = MethodChannel('psyber/desktop_media');
const MethodChannel _iosLinkChannel = MethodChannel('psyber/storage');

/// 使用原生平台能力打开经过校验的 http(s) 外链（零第三方插件依赖）。
Future<bool> openExternalHttpUrl(String url) async {
  final parsed = parsePsyberLink(url);
  if (parsed.kind != PsyberLinkKind.externalUrl || parsed.url == null) {
    return false;
  }
  final safeUrl = parsed.url!;
  if (kIsWeb) return false;
  try {
    if (Platform.isMacOS) {
      final ok = await _macLinkChannel.invokeMethod<bool>(
        'openExternalUrl',
        <String, Object?>{'url': safeUrl},
      );
      return ok == true;
    }
    if (Platform.isIOS) {
      final ok = await _iosLinkChannel.invokeMethod<bool>(
        'openExternalUrl',
        <String, Object?>{'url': safeUrl},
      );
      return ok == true;
    }
    if (Platform.isLinux) {
      final res = await Process.run('xdg-open', <String>[safeUrl]);
      return res.exitCode == 0;
    }
    if (Platform.isWindows) {
      // 直接传参给 rundll32 url.dll,FileProtocolHandler，避免经过 cmd /c 造成 & 截断或命令注入
      final res = await Process.run(
        'rundll32',
        <String>['url.dll,FileProtocolHandler', safeUrl],
      );
      return res.exitCode == 0;
    }
  } catch (_) {
    return false;
  }
  return false;
}

/// 统一执行聊天正文链接跳转：外链调系统浏览器，站内书桌/架子直接打开对应详情页。
Future<void> openPsyberLink(
  BuildContext context,
  AppController controller,
  String rawUrl, {
  Future<bool> Function(String url)? externalLauncher,
}) async {
  final parsed = parsePsyberLink(rawUrl);
  switch (parsed.kind) {
    case PsyberLinkKind.externalUrl:
      final url = parsed.url!;
      final launcher = externalLauncher ?? openExternalHttpUrl;
      final ok = await launcher(url);
      if (!ok && context.mounted) {
        await Clipboard.setData(ClipboardData(text: url));
        if (!context.mounted) return;
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          const SnackBar(
            content: Text('无法直接拉起浏览器，已复制链接到剪贴板'),
            duration: Duration(seconds: 2),
          ),
        );
      }
      return;
    case PsyberLinkKind.deskFile:
      final path = parsed.deskPath!;
      await Navigator.of(context).push<void>(
        MaterialPageRoute<void>(
          builder: (_) => DeskPage(
            controller: controller,
            initialFilePath: path,
          ),
        ),
      );
      return;
    case PsyberLinkKind.hubItem:
      final settings = controller.settingsNotifier.value;
      if (settings != null && !settings.hubEnabled) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          const SnackBar(
            content: Text('架子功能已在设置中关闭'),
            duration: Duration(seconds: 2),
          ),
        );
        return;
      }
      final itemId = parsed.hubItemId!;
      await Navigator.of(context).push<void>(
        MaterialPageRoute<void>(
          builder: (_) => ShelfDetailPage(
            controller: controller,
            itemId: itemId,
          ),
        ),
      );
      return;
    case PsyberLinkKind.invalid:
      return;
  }
}
