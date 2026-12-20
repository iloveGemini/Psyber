import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../core/media/desktop_media.dart';
import '../core/models/models.dart';
import '../core/network/api_client.dart';
import '../core/state/app_controller.dart';
import 'theme.dart';

enum MediaActionKind { image, voice, video }

extension MediaActionKindX on MediaActionKind {
  String get apiKind {
    switch (this) {
      case MediaActionKind.image:
        return 'image';
      case MediaActionKind.voice:
        return 'voice';
      case MediaActionKind.video:
        return 'video';
    }
  }

  String get displayLabel {
    switch (this) {
      case MediaActionKind.image:
        return '图片';
      case MediaActionKind.voice:
        return '语音';
      case MediaActionKind.video:
        return '视频';
    }
  }

  String get defaultTitle {
    switch (this) {
      case MediaActionKind.image:
        return '收藏图片';
      case MediaActionKind.voice:
        return '收藏语音';
      case MediaActionKind.video:
        return '收藏视频';
    }
  }

  IconData get icon {
    switch (this) {
      case MediaActionKind.image:
        return PhosphorIconsLight.image;
      case MediaActionKind.voice:
        return PhosphorIconsLight.waveform;
      case MediaActionKind.video:
        return PhosphorIconsLight.filmStrip;
    }
  }
}

final RegExp _mediaHashInPathRe = RegExp(r'/api/v1/media/([a-fA-F0-9]{64})');
final RegExp _bareMediaHashRe = RegExp(r'^[a-fA-F0-9]{64}$');

/// 从 `/api/v1/media/<hash>`、`media:<hash>` 或纯 64 位 hex 中提取媒体哈希。
String? extractMediaHashFromRef(String? raw) {
  if (raw == null) return null;
  final trimmed = raw.trim();
  if (trimmed.isEmpty) return null;
  if (_bareMediaHashRe.hasMatch(trimmed)) return trimmed.toLowerCase();
  if (trimmed.startsWith('media:')) {
    final rest = trimmed.substring(6).trim();
    if (_bareMediaHashRe.hasMatch(rest)) return rest.toLowerCase();
  }
  final m = _mediaHashInPathRe.firstMatch(trimmed);
  if (m != null) return m.group(1)!.toLowerCase();
  return null;
}

bool isPsyberDesktopPlatform() {
  if (kIsWeb) return false;
  return defaultTargetPlatform == TargetPlatform.macOS ||
      defaultTargetPlatform == TargetPlatform.windows ||
      defaultTargetPlatform == TargetPlatform.linux;
}

Map<String, String>? buildMediaAuthHeaders(
  ConnectionProfile? profile,
  String url,
) {
  if (profile == null) return null;
  final token = profile.token.trim();
  if (token.isEmpty) return null;
  final cleanBase = profile.baseUrl.trim().replaceAll(RegExp(r'/+$'), '');
  if (cleanBase.isEmpty || !url.startsWith('$cleanBase/')) return null;
  return <String, String>{'Authorization': 'Bearer $token'};
}

String _authTokenForUrl(ConnectionProfile profile, String url) {
  final cleanBase = profile.baseUrl.trim().replaceAll(RegExp(r'/+$'), '');
  if (cleanBase.isNotEmpty && url.startsWith('$cleanBase/')) {
    return profile.token.trim();
  }
  return '';
}

@immutable
class MediaActionTarget {
  const MediaActionTarget({
    required this.kind,
    required this.mediaUrl,
    this.mediaHash,
    this.filename,
    this.mimeType,
    this.title,
    this.excerpt = '',
    this.sourceEventId,
    this.sourceSessionId,
    this.sourceAuthor,
    this.sourceCreatedAt,
  });

  final MediaActionKind kind;
  final String mediaUrl;
  final String? mediaHash;
  final String? filename;
  final String? mimeType;
  final String? title;
  final String excerpt;
  final String? sourceEventId;
  final String? sourceSessionId;
  final String? sourceAuthor;
  final int? sourceCreatedAt;

  String? get resolvedMediaHash =>
      extractMediaHashFromRef(mediaHash) ?? extractMediaHashFromRef(mediaUrl);

  bool get canCollect => resolvedMediaHash != null;
}

OverlayEntry? _activeMediaToastEntry;
Timer? _activeMediaToastTimer;

void _dismissMediaToast() {
  _activeMediaToastTimer?.cancel();
  _activeMediaToastTimer = null;
  final entry = _activeMediaToastEntry;
  _activeMediaToastEntry = null;
  if (entry != null && entry.mounted) {
    entry.remove();
  }
}

/// 在根 Overlay 顶部展示轻量反馈条，确保在灯箱（Dialog）或底部弹窗（BottomSheet）
/// 之上依然清晰可见；若无 Overlay（如极简单测环境）则回退到 ScaffoldMessenger。
void _showMediaFeedback(
  BuildContext context, {
  required String message,
  String? actionLabel,
  VoidCallback? onAction,
  Duration duration = const Duration(seconds: 2),
}) {
  final overlay = Overlay.maybeOf(context, rootOverlay: true);
  if (overlay == null) {
    final messenger = ScaffoldMessenger.maybeOf(context);
    messenger
      ?..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(message),
          duration: duration,
          action: (actionLabel != null && onAction != null)
              ? SnackBarAction(label: actionLabel, onPressed: onAction)
              : null,
        ),
      );
    return;
  }

  _dismissMediaToast();

  final entry = OverlayEntry(
    builder: (overlayCtx) => Positioned(
      top: 14,
      left: 16,
      right: 16,
      child: SafeArea(
        bottom: false,
        child: Align(
          alignment: Alignment.topCenter,
          child: Material(
            color: Colors.transparent,
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 460),
              child: GestureDetector(
                onTap: _dismissMediaToast,
                child: Container(
                  padding: EdgeInsets.fromLTRB(
                    14,
                    9,
                    (actionLabel != null && onAction != null) ? 6 : 14,
                    9,
                  ),
                  decoration: BoxDecoration(
                    color: const Color(0xFF1F2326).withValues(alpha: 0.94),
                    borderRadius: BorderRadius.circular(12),
                    border: Border.all(
                      color: Colors.white.withValues(alpha: 0.12),
                    ),
                    boxShadow: [
                      BoxShadow(
                        color: Colors.black.withValues(alpha: 0.24),
                        blurRadius: 16,
                        offset: const Offset(0, 6),
                      ),
                    ],
                  ),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Flexible(
                        child: Text(
                          message,
                          style: const TextStyle(
                            color: Colors.white,
                            fontSize: 13,
                            height: 1.35,
                          ),
                        ),
                      ),
                      if (actionLabel != null && onAction != null) ...[
                        const SizedBox(width: 8),
                        TextButton(
                          style: TextButton.styleFrom(
                            foregroundColor: const Color(0xFF9ED4C2),
                            padding: const EdgeInsets.symmetric(
                              horizontal: 10,
                              vertical: 4,
                            ),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          onPressed: () {
                            _dismissMediaToast();
                            onAction();
                          },
                          child: Text(
                            actionLabel,
                            style: const TextStyle(
                              fontSize: 12.5,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );

  _activeMediaToastEntry = entry;
  overlay.insert(entry);
  _activeMediaToastTimer = Timer(duration, () {
    if (_activeMediaToastEntry == entry) {
      _dismissMediaToast();
    }
  });
}

/// 弹出批注框并将单个媒体条目（图片 / 语音 / 视频）收进「我的抽屉 · 私藏匣」。
Future<void> performCollectMedia(
  BuildContext context, {
  required AppController controller,
  required MediaActionTarget target,
}) async {
  final mediaHash = target.resolvedMediaHash;
  if (mediaHash == null || mediaHash.isEmpty) {
    _showMediaFeedback(context, message: '该媒体暂不支持收进私藏匣');
    return;
  }

  final noteCtrl = TextEditingController();
  final excerptPreview = target.excerpt.trim();
  final note = await showDialog<String>(
    context: context,
    builder: (ctx) {
      final colors = ctx.colors;
      return AlertDialog(
        title: Text('收进私藏匣 · ${target.kind.displayLabel}'),
        content: SizedBox(
          width: 360,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Container(
                padding:
                    const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                decoration: BoxDecoration(
                  color: colors.mineralCanvas,
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: colors.hairline),
                ),
                child: Row(
                  children: [
                    Icon(target.kind.icon, size: 15, color: colors.accent),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        excerptPreview.isNotEmpty
                            ? excerptPreview
                            : (target.title?.trim().isNotEmpty == true
                                ? target.title!.trim()
                                : target.kind.defaultTitle),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12.5, color: colors.inkDeep),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: noteCtrl,
                maxLines: 3,
                autofocus: true,
                decoration: const InputDecoration(
                  labelText: '批注（可选）',
                  hintText: '写一句留给自己的小记…',
                ),
              ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(noteCtrl.text.trim()),
            child: const Text('收进私藏匣'),
          ),
        ],
      );
    },
  );
  noteCtrl.dispose();
  if (note == null || !context.mounted) return;

  try {
    final saved = await controller.createMyCollection(
      kind: target.kind.apiKind,
      title: (target.title?.trim().isNotEmpty == true)
          ? target.title!.trim()
          : target.kind.defaultTitle,
      excerpt: excerptPreview,
      note: note,
      mediaHash: mediaHash,
      sourceEventId: target.sourceEventId,
      sourceSessionId: target.sourceSessionId,
      sourceAuthor: target.sourceAuthor,
      sourceCreatedAt: target.sourceCreatedAt,
    );
    if (!context.mounted) return;
    if (saved != null) {
      _showMediaFeedback(
        context,
        message: '已将${target.kind.displayLabel}收进「我的抽屉 · 私藏匣」',
      );
    }
  } on ApiException catch (e) {
    if (!context.mounted) return;
    _showMediaFeedback(
      context,
      message: e.message,
      duration: const Duration(seconds: 3),
    );
  } catch (_) {
    if (!context.mounted) return;
    _showMediaFeedback(
      context,
      message: '收藏失败，请稍后重试',
      duration: const Duration(seconds: 3),
    );
  }
}

/// 将单个媒体保存到本地（macOS 一键直存「下载」+ 访达显示；iOS 写入相册或拉起分享/文件）。
Future<void> performSaveMedia(
  BuildContext context, {
  required ConnectionProfile profile,
  required MediaActionTarget target,
  String mode = 'auto',
}) async {
  if (!DesktopMediaBridge.supportsSaveMedia) {
    _showMediaFeedback(context, message: '当前平台暂不支持本地保存');
    return;
  }

  final res = await DesktopMediaBridge.saveMedia(
    url: target.mediaUrl,
    token: _authTokenForUrl(profile, target.mediaUrl),
    kind: target.kind.apiKind,
    filename: target.filename,
    mimeType: target.mimeType,
    mode: mode,
  );
  if (!context.mounted) return;

  if (res.ok) {
    if (res.destination == 'downloads') {
      final path = res.savedPath;
      final label = (res.filename?.isNotEmpty == true)
          ? '已保存到「下载」：${res.filename}'
          : '已保存到「下载」文件夹';
      final canReveal = path != null &&
          path.isNotEmpty &&
          DesktopMediaBridge.supportsRevealInFinder;
      _showMediaFeedback(
        context,
        message: label,
        actionLabel: canReveal ? '在访达中显示' : null,
        onAction: canReveal
            ? () => unawaited(DesktopMediaBridge.revealInFinder(path))
            : null,
        duration: const Duration(seconds: 4),
      );
    } else if (res.destination == 'photos') {
      _showMediaFeedback(
        context,
        message: '已将${target.kind.displayLabel}保存到系统相册',
      );
    }
    return;
  }

  _showMediaFeedback(
    context,
    message: res.error ?? '保存失败，请稍后重试',
    duration: const Duration(seconds: 3),
  );
}

Future<void> performCopyImage(
  BuildContext context, {
  required ConnectionProfile profile,
  required MediaActionTarget target,
}) async {
  final ok = await DesktopMediaBridge.copyImage(
    url: target.mediaUrl,
    token: _authTokenForUrl(profile, target.mediaUrl),
  );
  if (!context.mounted) return;
  _showMediaFeedback(
    context,
    message: ok ? '已复制图片到剪贴板' : '复制图片失败',
  );
}

/// 桌面端右键媒体上下文菜单。
Future<void> showDesktopMediaContextMenu(
  BuildContext context, {
  required Offset globalPosition,
  required ConnectionProfile profile,
  required MediaActionTarget target,
  AppController? controller,
  VoidCallback? onMoreMessageActions,
}) async {
  final overlay =
      Overlay.of(context).context.findRenderObject() as RenderBox?;
  if (overlay == null) return;
  final position = RelativeRect.fromRect(
    Rect.fromPoints(globalPosition, globalPosition),
    Offset.zero & overlay.size,
  );

  final items = <PopupMenuEntry<String>>[];
  if (controller != null && target.canCollect) {
    items.add(
      PopupMenuItem<String>(
        value: 'collect',
        child: Row(
          children: [
            const Icon(PhosphorIconsLight.bookmarkSimple, size: 16),
            const SizedBox(width: 8),
            Text('收藏${target.kind.displayLabel}到私藏匣'),
          ],
        ),
      ),
    );
  }
  if (DesktopMediaBridge.supportsSaveMedia) {
    items.add(
      const PopupMenuItem<String>(
        value: 'save',
        child: Row(
          children: [
            Icon(PhosphorIconsLight.downloadSimple, size: 16),
            SizedBox(width: 8),
            Text('保存到「下载」'),
          ],
        ),
      ),
    );
  }
  if (target.kind == MediaActionKind.image &&
      DesktopMediaBridge.supportsCopyImage) {
    items.add(
      const PopupMenuItem<String>(
        value: 'copy',
        child: Row(
          children: [
            Icon(PhosphorIconsLight.copy, size: 16),
            SizedBox(width: 8),
            Text('复制图片'),
          ],
        ),
      ),
    );
  }
  if (onMoreMessageActions != null) {
    if (items.isNotEmpty) items.add(const PopupMenuDivider());
    items.add(
      const PopupMenuItem<String>(
        value: 'more',
        child: Row(
          children: [
            Icon(PhosphorIconsLight.dotsThree, size: 16),
            SizedBox(width: 8),
            Text('更多消息操作…'),
          ],
        ),
      ),
    );
  }
  if (items.isEmpty) return;

  final picked = await showMenu<String>(
    context: context,
    position: position,
    items: items,
  );
  if (picked == null || !context.mounted) return;
  switch (picked) {
    case 'collect':
      if (controller != null) {
        await performCollectMedia(
          context,
          controller: controller,
          target: target,
        );
      }
      break;
    case 'save':
      await performSaveMedia(context, profile: profile, target: target);
      break;
    case 'copy':
      await performCopyImage(context, profile: profile, target: target);
      break;
    case 'more':
      onMoreMessageActions?.call();
      break;
  }
}

/// 移动端长按媒体弹出底部操作菜单。
Future<void> showMobileMediaActionSheet(
  BuildContext context, {
  required ConnectionProfile profile,
  required MediaActionTarget target,
  AppController? controller,
  VoidCallback? onMoreMessageActions,
}) async {
  unawaited(HapticFeedback.selectionClick());
  final action = await showModalBottomSheet<String>(
    context: context,
    showDragHandle: true,
    builder: (ctx) {
      final colors = ctx.colors;
      return SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (controller != null && target.canCollect)
              ListTile(
                key: const Key('media_action_collect'),
                leading: const Icon(PhosphorIconsLight.bookmarkSimple),
                title: Text('收藏${target.kind.displayLabel}到私藏匣'),
                onTap: () => Navigator.of(ctx).pop('collect'),
              ),
            if (DesktopMediaBridge.supportsSaveMedia) ...[
              if (target.kind == MediaActionKind.voice)
                ListTile(
                  key: const Key('media_action_save'),
                  leading: const Icon(PhosphorIconsLight.export),
                  title: const Text('存储到“文件” / 分享'),
                  onTap: () => Navigator.of(ctx).pop('share'),
                )
              else ...[
                ListTile(
                  key: const Key('media_action_save'),
                  leading: const Icon(PhosphorIconsLight.downloadSimple),
                  title: const Text('保存到相册'),
                  onTap: () => Navigator.of(ctx).pop('photos'),
                ),
                ListTile(
                  key: const Key('media_action_share'),
                  leading: const Icon(PhosphorIconsLight.export),
                  title: const Text('分享 / 存储到“文件”'),
                  onTap: () => Navigator.of(ctx).pop('share'),
                ),
              ],
            ],
            if (onMoreMessageActions != null) ...[
              Divider(height: 1, color: colors.hairline),
              ListTile(
                key: const Key('media_action_more'),
                leading: const Icon(PhosphorIconsLight.dotsThree),
                title: const Text('更多消息操作…'),
                onTap: () => Navigator.of(ctx).pop('more'),
              ),
            ],
          ],
        ),
      );
    },
  );
  if (action == null || !context.mounted) return;
  switch (action) {
    case 'collect':
      if (controller != null) {
        await performCollectMedia(
          context,
          controller: controller,
          target: target,
        );
      }
      break;
    case 'photos':
      await performSaveMedia(
        context,
        profile: profile,
        target: target,
        mode: 'photos',
      );
      break;
    case 'share':
      await performSaveMedia(
        context,
        profile: profile,
        target: target,
        mode: 'share',
      );
      break;
    case 'more':
      onMoreMessageActions?.call();
      break;
  }
}

/// 包装图片/视频缩略图：
/// - 桌面端（macOS）：悬浮右上角轻透胶囊（收藏 + 一键存下载）+ 右键菜单；
/// - 移动端（iOS）：长按直出媒体底部菜单（并可穿透进入更多消息操作）。
class MediaHoverOverlay extends StatefulWidget {
  const MediaHoverOverlay({
    super.key,
    required this.profile,
    required this.target,
    required this.child,
    this.controller,
    this.onMoreMessageActions,
    this.showHoverControls = true,
  });

  final ConnectionProfile profile;
  final MediaActionTarget target;
  final Widget child;
  final AppController? controller;
  final VoidCallback? onMoreMessageActions;
  final bool showHoverControls;

  @override
  State<MediaHoverOverlay> createState() => _MediaHoverOverlayState();
}

class _MediaHoverOverlayState extends State<MediaHoverOverlay> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final isDesktop = isPsyberDesktopPlatform();
    final canCollect = widget.controller != null && widget.target.canCollect;
    final canSave = DesktopMediaBridge.supportsSaveMedia;

    Widget content = widget.child;
    if (isDesktop && widget.showHoverControls && (canCollect || canSave)) {
      content = Stack(
        children: [
          content,
          Positioned(
            top: 6,
            right: 6,
            child: AnimatedOpacity(
              duration: const Duration(milliseconds: 140),
              opacity: _hovered ? 1.0 : 0.0,
              child: IgnorePointer(
                ignoring: !_hovered,
                child: Container(
                  padding: const EdgeInsets.symmetric(horizontal: 3, vertical: 2),
                  decoration: BoxDecoration(
                    color: Colors.black.withValues(alpha: 0.56),
                    borderRadius: BorderRadius.circular(14),
                  ),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (canCollect)
                        _OverlayPillIconButton(
                          tooltip: '收进私藏匣',
                          icon: PhosphorIconsLight.bookmarkSimple,
                          onPressed: () => unawaited(
                            performCollectMedia(
                              context,
                              controller: widget.controller!,
                              target: widget.target,
                            ),
                          ),
                        ),
                      if (canSave)
                        _OverlayPillIconButton(
                          tooltip: '保存到「下载」',
                          icon: PhosphorIconsLight.downloadSimple,
                          onPressed: () => unawaited(
                            performSaveMedia(
                              context,
                              profile: widget.profile,
                              target: widget.target,
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ],
      );
    }

    content = GestureDetector(
      behavior: HitTestBehavior.translucent,
      onSecondaryTapUp: isDesktop
          ? (details) => unawaited(
                showDesktopMediaContextMenu(
                  context,
                  globalPosition: details.globalPosition,
                  profile: widget.profile,
                  target: widget.target,
                  controller: widget.controller,
                  onMoreMessageActions: widget.onMoreMessageActions,
                ),
              )
          : null,
      onLongPress: !isDesktop
          ? () => unawaited(
                showMobileMediaActionSheet(
                  context,
                  profile: widget.profile,
                  target: widget.target,
                  controller: widget.controller,
                  onMoreMessageActions: widget.onMoreMessageActions,
                ),
              )
          : null,
      child: content,
    );

    if (isDesktop) {
      content = MouseRegion(
        onEnter: (_) {
          if (!_hovered) setState(() => _hovered = true);
        },
        onExit: (_) {
          if (_hovered) setState(() => _hovered = false);
        },
        child: content,
      );
    }

    return content;
  }
}

class _OverlayPillIconButton extends StatelessWidget {
  const _OverlayPillIconButton({
    required this.tooltip,
    required this.icon,
    required this.onPressed,
  });

  final String tooltip;
  final IconData icon;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      child: InkWell(
        onTap: onPressed,
        borderRadius: BorderRadius.circular(12),
        child: Padding(
          padding: const EdgeInsets.all(5),
          child: Icon(icon, size: 14, color: Colors.white),
        ),
      ),
    );
  }
}

/// 当前处于打开状态的全屏图片灯箱计数（>0 时全局悬浮对话气泡与迷你胶囊自动让位隐藏）。
final ValueNotifier<int> psyberFullscreenLightboxCountNotifier =
    ValueNotifier<int>(0);

/// 包裹任意全屏图片灯箱弹窗，自动维护 [psyberFullscreenLightboxCountNotifier]。
Future<T> runWithPsyberLightboxOverlay<T>(
  Future<T> Function() action,
) async {
  psyberFullscreenLightboxCountNotifier.value += 1;
  try {
    return await action();
  } finally {
    final next = psyberFullscreenLightboxCountNotifier.value - 1;
    psyberFullscreenLightboxCountNotifier.value = next < 0 ? 0 : next;
  }
}

/// 统一全屏图片灯箱（聊天附件、AI 配图、书桌/抽屉/私藏匣图片共用）：
/// - macOS：右上角半透明操作栏（收藏 / 保存到「下载」/ 复制图片 / 关闭）+ 右键菜单；
/// - iOS：底部半透明操作栏（收藏 / 存相册 / 分享）+ 长按菜单。
Future<void> openPsyberImageLightbox(
  BuildContext context, {
  required ConnectionProfile profile,
  required MediaActionTarget target,
  AppController? controller,
}) async {
  final headers = buildMediaAuthHeaders(profile, target.mediaUrl);
  final isDesktop = isPsyberDesktopPlatform();
  final canCollect = controller != null && target.canCollect;
  final canSave = DesktopMediaBridge.supportsSaveMedia;
  final canCopy = DesktopMediaBridge.supportsCopyImage;

  await runWithPsyberLightboxOverlay(
    () => showDialog<void>(
    context: context,
    barrierColor: Colors.black.withValues(alpha: 0.88),
    builder: (ctx) => Stack(
      children: [
        GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: () => Navigator.of(ctx).pop(),
          onSecondaryTapUp: isDesktop
              ? (details) => unawaited(
                    showDesktopMediaContextMenu(
                      ctx,
                      globalPosition: details.globalPosition,
                      profile: profile,
                      target: target,
                      controller: controller,
                    ),
                  )
              : null,
          onLongPress: !isDesktop
              ? () => unawaited(
                    showMobileMediaActionSheet(
                      ctx,
                      profile: profile,
                      target: target,
                      controller: controller,
                    ),
                  )
              : null,
          child: Center(
            child: InteractiveViewer(
              minScale: 0.6,
              maxScale: 4.0,
              child: Image.network(
                target.mediaUrl,
                headers: headers,
                fit: BoxFit.contain,
              ),
            ),
          ),
        ),
        Positioned(
          top: 20,
          right: 20,
          child: SafeArea(
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (isDesktop) ...[
                  if (canCollect) ...[
                    _LightboxActionButton(
                      key: const Key('lightbox_collect_btn'),
                      tooltip: '收进私藏匣',
                      icon: PhosphorIconsLight.bookmarkSimple,
                      onPressed: () => unawaited(
                        performCollectMedia(
                          ctx,
                          controller: controller,
                          target: target,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                  ],
                  if (canSave) ...[
                    _LightboxActionButton(
                      key: const Key('lightbox_save_btn'),
                      tooltip: '保存到「下载」',
                      icon: PhosphorIconsLight.downloadSimple,
                      onPressed: () => unawaited(
                        performSaveMedia(
                          ctx,
                          profile: profile,
                          target: target,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                  ],
                  if (canCopy) ...[
                    _LightboxActionButton(
                      key: const Key('lightbox_copy_btn'),
                      tooltip: '复制图片',
                      icon: PhosphorIconsLight.copy,
                      onPressed: () => unawaited(
                        performCopyImage(
                          ctx,
                          profile: profile,
                          target: target,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                  ],
                ],
                _LightboxActionButton(
                  key: const Key('lightbox_close_btn'),
                  tooltip: '关闭',
                  icon: PhosphorIconsLight.x,
                  onPressed: () => Navigator.of(ctx).pop(),
                ),
              ],
            ),
          ),
        ),
        if (!isDesktop && (canCollect || canSave))
          Positioned(
            left: 0,
            right: 0,
            bottom: 24,
            child: SafeArea(
              child: Center(
                child: Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                  decoration: BoxDecoration(
                    color: Colors.black.withValues(alpha: 0.62),
                    borderRadius: BorderRadius.circular(24),
                  ),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (canCollect)
                        _LightboxMobilePillButton(
                          key: const Key('lightbox_mobile_collect_btn'),
                          icon: PhosphorIconsLight.bookmarkSimple,
                          label: '收藏',
                          onPressed: () => unawaited(
                            performCollectMedia(
                              ctx,
                              controller: controller,
                              target: target,
                            ),
                          ),
                        ),
                      if (canSave) ...[
                        if (canCollect) const SizedBox(width: 6),
                        _LightboxMobilePillButton(
                          key: const Key('lightbox_mobile_save_btn'),
                          icon: PhosphorIconsLight.downloadSimple,
                          label: '存相册',
                          onPressed: () => unawaited(
                            performSaveMedia(
                              ctx,
                              profile: profile,
                              target: target,
                              mode: 'photos',
                            ),
                          ),
                        ),
                        const SizedBox(width: 6),
                        _LightboxMobilePillButton(
                          key: const Key('lightbox_mobile_share_btn'),
                          icon: PhosphorIconsLight.export,
                          label: '分享',
                          onPressed: () => unawaited(
                            performSaveMedia(
                              ctx,
                              profile: profile,
                              target: target,
                              mode: 'share',
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
            ),
          ),
      ],
    ),
  ),
  );
}

class _LightboxActionButton extends StatelessWidget {
  const _LightboxActionButton({
    super.key,
    required this.tooltip,
    required this.icon,
    required this.onPressed,
  });

  final String tooltip;
  final IconData icon;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      child: IconButton(
        style: IconButton.styleFrom(
          backgroundColor: Colors.black54,
          foregroundColor: Colors.white,
        ),
        onPressed: onPressed,
        icon: Icon(icon, size: 18),
      ),
    );
  }
}

class _LightboxMobilePillButton extends StatelessWidget {
  const _LightboxMobilePillButton({
    super.key,
    required this.icon,
    required this.label,
    required this.onPressed,
  });

  final IconData icon;
  final String label;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    return TextButton.icon(
      style: TextButton.styleFrom(
        foregroundColor: Colors.white,
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
        minimumSize: Size.zero,
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
      ),
      onPressed: onPressed,
      icon: Icon(icon, size: 16),
      label: Text(label, style: const TextStyle(fontSize: 13)),
    );
  }
}
