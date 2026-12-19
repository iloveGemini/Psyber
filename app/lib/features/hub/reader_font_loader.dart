import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import '../../core/storage/session_storage.dart';

/// 阅读器中文字体运行时解析与 iOS 系统按需字体下载管理器（零第三方依赖）。
///
/// iOS 默认仅预装 `PingFang SC`（黑体），`Songti SC`（宋体）与 `Kaiti SC`（楷体）
/// 属于 Apple 系统按需下载字体；且 Flutter 在 iOS 上若不显式指定 `fontFamily`，
/// 会先落入系统 `.SF UI Text` 的 CoreText 级联（直接映射到 PingFang SC），导致
/// `fontFamilyFallback` 完全失效。
///
/// 本管理器在 iOS 上通过原生 `psyber/fonts` 通道触发 CoreText 按需下载并在确认
/// 就绪后才对外返回对应 `fontFamily` 名称，避免 Flutter 引擎提前缓存字体缺失结果。
class ReaderFontManager {
  ReaderFontManager._();

  static final ReaderFontManager instance = ReaderFontManager._();

  static const MethodChannel _channel = MethodChannel('psyber/fonts');

  final ValueNotifier<int> revision = ValueNotifier<int>(0);
  final Map<ReaderFontFamily, String> _resolvedIosFamily = <ReaderFontFamily, String>{};
  final Set<ReaderFontFamily> _loadingFonts = <ReaderFontFamily>{};
  final Set<ReaderFontFamily> _failedFonts = <ReaderFontFamily>{};
  final Map<ReaderFontFamily, Future<bool>> _inFlight = <ReaderFontFamily, Future<bool>>{};

  bool isLoading(ReaderFontFamily font) => _loadingFonts.contains(font);

  bool isReady(ReaderFontFamily font) {
    if (!Platform.isIOS || font == ReaderFontFamily.sans) return true;
    return _resolvedIosFamily.containsKey(font);
  }

  /// 返回当前平台下应显式传入 `TextStyle.fontFamily` 的主字族名。
  String? primaryFontFamily(ReaderFontFamily font) {
    if (Platform.isIOS) {
      switch (font) {
        case ReaderFontFamily.sans:
          return 'PingFang SC';
        case ReaderFontFamily.serif:
          final resolved = _resolvedIosFamily[font];
          if (resolved != null) return resolved;
          // 离线或模拟器下载失败时，降级到 iOS 预装的明朝体，仍保持与黑体的视觉区分
          if (_failedFonts.contains(font)) return 'Hiragino Mincho ProN';
          // 下载完成前暂用苹方，避免提前向 Skia/Impeller 查询 Songti SC 导致缓存 miss
          return 'PingFang SC';
        case ReaderFontFamily.kai:
          final resolved = _resolvedIosFamily[font];
          if (resolved != null) return resolved;
          return 'PingFang SC';
      }
    }
    if (Platform.isMacOS) {
      return switch (font) {
        ReaderFontFamily.serif => 'Songti SC',
        ReaderFontFamily.sans => 'PingFang SC',
        ReaderFontFamily.kai => 'Kaiti SC',
      };
    }
    if (Platform.isWindows) {
      return switch (font) {
        ReaderFontFamily.serif => 'SimSun',
        ReaderFontFamily.sans => 'Microsoft YaHei',
        ReaderFontFamily.kai => 'KaiTi',
      };
    }
    return switch (font) {
      ReaderFontFamily.serif => 'Noto Serif CJK SC',
      ReaderFontFamily.sans => 'Noto Sans CJK SC',
      ReaderFontFamily.kai => 'LXGW WenKai',
    };
  }

  /// 返回与 `primaryFontFamily` 配套的回退字族链。
  List<String> fontFamilyFallback(ReaderFontFamily font) {
    if (Platform.isIOS) {
      switch (font) {
        case ReaderFontFamily.sans:
          return const <String>['PingFang SC', 'sans-serif'];
        case ReaderFontFamily.serif:
          final resolved = _resolvedIosFamily[font];
          if (resolved != null) {
            return <String>[resolved, 'Hiragino Mincho ProN', 'PingFang SC'];
          }
          if (_failedFonts.contains(font)) {
            return const <String>['Hiragino Mincho ProN', 'PingFang SC'];
          }
          return const <String>['PingFang SC'];
        case ReaderFontFamily.kai:
          final resolved = _resolvedIosFamily[font];
          if (resolved != null) {
            return <String>[resolved, 'PingFang SC'];
          }
          return const <String>['PingFang SC'];
      }
    }
    return font.fontFamilyFallback;
  }

  /// 在 iOS 上确保所选系统字体已下载就绪；非 iOS 或黑体立即返回 true。
  Future<bool> ensureFontReady(ReaderFontFamily font) {
    if (!Platform.isIOS || font == ReaderFontFamily.sans) {
      return Future<bool>.value(true);
    }
    if (_resolvedIosFamily.containsKey(font)) {
      return Future<bool>.value(true);
    }
    final existing = _inFlight[font];
    if (existing != null) return existing;

    final postScriptName = switch (font) {
      ReaderFontFamily.serif => 'STSongti-SC-Regular',
      ReaderFontFamily.kai => 'STKaitiSC-Regular',
      ReaderFontFamily.sans => 'PingFangSC-Regular',
    };

    _loadingFonts.add(font);
    _failedFonts.remove(font);
    _bumpRevision();

    final future = _ensureIosSystemFont(font, postScriptName).whenComplete(() {
      _loadingFonts.remove(font);
      _inFlight.remove(font);
      _bumpRevision();
    });
    _inFlight[font] = future;
    return future;
  }

  Future<bool> _ensureIosSystemFont(
    ReaderFontFamily font,
    String postScriptName,
  ) async {
    try {
      final resp = await _channel.invokeMapMethod<String, dynamic>(
        'ensureSystemFont',
        <String, Object?>{'postScriptName': postScriptName},
      );
      final ok = resp?['ok'] == true;
      final family = (resp?['family'] as String?)?.trim();
      if (ok && family != null && family.isNotEmpty) {
        _resolvedIosFamily[font] = family;
        _failedFonts.remove(font);
        return true;
      }
      _failedFonts.add(font);
      return false;
    } catch (_) {
      _failedFonts.add(font);
      return false;
    }
  }

  void _bumpRevision() {
    revision.value = revision.value + 1;
  }
}
