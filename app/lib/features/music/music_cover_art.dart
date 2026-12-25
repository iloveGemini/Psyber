import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../shared/theme.dart';

/// 音乐封面展示组件：支持圆形黑胶唱片与圆角方形专辑/歌单封面，
/// 图片缺省、加载中或拉取失败时自动优雅降级为克制暖调占位图标。
class MusicCoverArt extends StatelessWidget {
  const MusicCoverArt({
    super.key,
    required this.coverUrl,
    this.size,
    this.borderRadius = 10,
    this.isCircle = false,
    this.fallbackIcon = PhosphorIconsLight.vinylRecord,
    this.fallbackIconSize,
    this.isActive = false,
    this.showBorder = true,
  });

  final String? coverUrl;
  final double? size;
  final double borderRadius;
  final bool isCircle;
  final IconData fallbackIcon;
  final double? fallbackIconSize;
  final bool isActive;
  final bool showBorder;

  String? get _normalizedUrl {
    final raw = coverUrl?.trim() ?? '';
    if (raw.isEmpty) return null;
    if (!raw.startsWith('http://') && !raw.startsWith('https://')) {
      if (kDebugMode) {
        debugPrint('[MusicCoverArt] ignored non-http coverUrl: $raw');
      }
      return null;
    }
    final uri = Uri.tryParse(raw);
    if (uri == null) return raw;
    // 网易云图床未带 param 时会下发高清原图；按显示尺寸请求缩略图可大幅加快网格加载并降低内存占用
    if (uri.host.toLowerCase().endsWith('.music.126.net') &&
        !uri.queryParameters.containsKey('param')) {
      final px = (size != null && size! > 0 && size! <= 80) ? 200 : 400;
      return uri
          .replace(queryParameters: <String, String>{
            ...uri.queryParameters,
            'param': '${px}y$px',
          })
          .toString();
    }
    return raw;
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final url = _normalizedUrl;
    final iconSize = fallbackIconSize ?? (size != null ? (size! * 0.45).clamp(16.0, 44.0) : 26.0);

    Widget buildFallback() {
      return Container(
        width: size,
        height: size,
        decoration: BoxDecoration(
          shape: isCircle ? BoxShape.circle : BoxShape.rectangle,
          borderRadius: isCircle ? null : BorderRadius.circular(borderRadius),
          gradient: LinearGradient(
            begin: Alignment.topLeft,
            end: Alignment.bottomRight,
            colors: [
              colors.inkDeep.withValues(alpha: 0.08),
              colors.accent.withValues(alpha: isActive ? 0.14 : 0.05),
            ],
          ),
        ),
        child: Center(
          child: Icon(
            fallbackIcon,
            size: iconSize,
            color: isActive ? colors.accent : colors.inkQuiet,
          ),
        ),
      );
    }

    Widget content;
    if (url == null) {
      content = buildFallback();
    } else {
      content = Image.network(
        url,
        width: size,
        height: size,
        fit: BoxFit.cover,
        gaplessPlayback: true,
        errorBuilder: (_, error, __) {
          if (kDebugMode) {
            debugPrint('[MusicCoverArt] load failed: url=$url error=$error');
          }
          return buildFallback();
        },
        loadingBuilder: (ctx, child, progress) {
          if (progress == null) return child;
          return buildFallback();
        },
      );
    }

    if (size == null) {
      content = SizedBox.expand(child: content);
    }

    final clipped = isCircle
        ? ClipOval(child: content)
        : ClipRRect(
            borderRadius: BorderRadius.circular(borderRadius),
            child: content,
          );

    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        shape: isCircle ? BoxShape.circle : BoxShape.rectangle,
        borderRadius: isCircle ? null : BorderRadius.circular(borderRadius),
        border: showBorder
            ? Border.all(
                color: isActive
                    ? colors.accent.withValues(alpha: 0.35)
                    : colors.hairline,
              )
            : null,
      ),
      child: clipped,
    );
  }
}
