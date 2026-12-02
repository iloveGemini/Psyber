import 'dart:collection';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// 苹果原生翻译异常（用于向 UI 透出温和的人话提示）。
class TranslationFailure implements Exception {
  const TranslationFailure(this.message, {this.code});

  final String message;
  final String? code;

  @override
  String toString() => message;
}

/// 跨端本地翻译抽象（默认走 Apple 原生 Translation 框架，单测可注入内存实现）。
abstract class TranslationBridge {
  bool get isSupported;

  Future<String> translate(
    String text, {
    String targetLocale = 'zh-Hans',
  });
}

/// 零第三方依赖的 Apple 原生离线翻译桥接（iOS 18+ / macOS 15+ 复用 `psyber/translation` 通道）。
class NativeTranslationBridge implements TranslationBridge {
  NativeTranslationBridge._();

  static final NativeTranslationBridge _singleton = NativeTranslationBridge._();

  /// 单测可覆写此字段以注入内存假实现，避免改动多层组件构造签名。
  static TranslationBridge? debugOverride;

  static TranslationBridge get instance => debugOverride ?? _singleton;

  static const MethodChannel _channel = MethodChannel('psyber/translation');
  static const int _maxCacheEntries = 64;

  // 内存 LRU 缓存：同一段思考在开关弹窗或切换「原文/译文」时秒切，不重复触发原生翻译。
  final LinkedHashMap<String, String> _cache = LinkedHashMap<String, String>();

  @override
  bool get isSupported =>
      !kIsWeb &&
      (defaultTargetPlatform == TargetPlatform.iOS ||
          defaultTargetPlatform == TargetPlatform.macOS);

  String? cachedTranslation(String text, {String targetLocale = 'zh-Hans'}) {
    final key = _cacheKey(text, targetLocale);
    return _cache[key];
  }

  void clearCache() => _cache.clear();

  String _cacheKey(String text, String targetLocale) => '$targetLocale\u0000$text';

  void _putCache(String key, String value) {
    _cache.remove(key);
    _cache[key] = value;
    while (_cache.length > _maxCacheEntries) {
      _cache.remove(_cache.keys.first);
    }
  }

  @override
  Future<String> translate(
    String text, {
    String targetLocale = 'zh-Hans',
  }) async {
    final trimmed = text.trim();
    if (trimmed.isEmpty) return text;

    final key = _cacheKey(text, targetLocale);
    final cached = _cache[key];
    if (cached != null) {
      // 命中后移至队尾保持 LRU 顺序
      _putCache(key, cached);
      return cached;
    }

    if (!isSupported) {
      throw const TranslationFailure(
        '当前平台暂不支持苹果原生翻译',
        code: 'UNSUPPORTED_PLATFORM',
      );
    }

    try {
      final res = await _channel.invokeMethod<dynamic>('translate', {
        'text': text,
        'target': targetLocale,
      });
      if (res is String && res.isNotEmpty) {
        _putCache(key, res);
        return res;
      }
      throw const TranslationFailure('未获取到翻译结果，请稍后再试', code: 'EMPTY_RESULT');
    } on PlatformException catch (e) {
      throw TranslationFailure(_friendlyErrorMessage(e), code: e.code);
    } on MissingPluginException {
      throw const TranslationFailure(
        '当前运行环境未启用系统翻译通道',
        code: 'MISSING_PLUGIN',
      );
    }
  }

  String _friendlyErrorMessage(PlatformException e) {
    final msg = (e.message ?? '').trim();
    switch (e.code) {
      case 'UNSUPPORTED_OS':
        return msg.isNotEmpty ? msg : '需要 iOS 18 或 macOS 15 及以上系统才支持苹果原生翻译';
      case 'SIMULATOR_UNSUPPORTED':
        return msg.isNotEmpty ? msg : '苹果原生翻译需要在真机上使用';
      case 'UNSUPPORTED_LANGUAGE':
        return msg.isNotEmpty ? msg : '系统暂不支持该语种的本地翻译，或文本已是目标语言';
      case 'CANCELLED':
        return '已取消翻译';
      default:
        return msg.isNotEmpty ? msg : '系统翻译暂时不可用，请稍后再试';
    }
  }
}
