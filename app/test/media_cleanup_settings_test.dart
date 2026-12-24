import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/settings/settings_panel.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart' show FakePsyberApiClient;

class _MediaCleanupFakeApiClient extends FakePsyberApiClient {
  @override
  Future<SettingsSnapshot> updateSettings(
    ConnectionProfile profile,
    Map<String, dynamic> patch,
  ) async {
    final rawCleanup = patch['mediaCleanup'];
    if (rawCleanup is Map<String, dynamic>) {
      settingsPatches.add(patch);
      final cur = settings.mediaCleanup;
      settings = SettingsSnapshot(
        timezone: settings.timezone,
        providers: settings.providers,
        chatSlot: settings.chatSlot,
        thinkingEnabled: settings.thinkingEnabled,
        circadian: settings.circadian,
        pulse: settings.pulse,
        systemInfo: settings.systemInfo,
        mediaCleanup: MediaCleanupSettings(
          enabled: rawCleanup['enabled'] is bool
              ? rawCleanup['enabled'] as bool
              : cur.enabled,
          transientTtlHours: (rawCleanup['transientTtlHours'] as num?)?.toInt() ??
              cur.transientTtlHours,
          chatMediaTtlDays: (rawCleanup['chatMediaTtlDays'] as num?)?.toInt() ??
              cur.chatMediaTtlDays,
        ),
      );
      return settings;
    }
    return super.updateSettings(profile, patch);
  }
}

void main() {
  test('MediaCleanupSettings.fromJson parses defaults, zero, and bounds', () {
    final defaults = MediaCleanupSettings.fromJson(const <String, dynamic>{});
    expect(defaults.enabled, isTrue);
    expect(defaults.transientTtlHours, 24);
    expect(defaults.chatMediaTtlDays, 30);

    final custom = MediaCleanupSettings.fromJson(const <String, dynamic>{
      'enabled': false,
      'transientTtlHours': 0,
      'chatMediaTtlDays': 90,
    });
    expect(custom.enabled, isFalse);
    expect(custom.transientTtlHours, 0);
    expect(custom.chatMediaTtlDays, 90);

    final outOfRange = MediaCleanupSettings.fromJson(const <String, dynamic>{
      'enabled': true,
      'transientTtlHours': -5,
      'chatMediaTtlDays': 99999,
    });
    expect(outOfRange.transientTtlHours, 24);
    expect(outOfRange.chatMediaTtlDays, 30);
  });

  test('SettingsSnapshot parses and preserves mediaCleanup across copyWith', () {
    final snap = SettingsSnapshot.fromJson(const <String, dynamic>{
      'mediaCleanup': <String, dynamic>{
        'enabled': true,
        'transientTtlHours': 48,
        'chatMediaTtlDays': 14,
      },
    });
    expect(snap.mediaCleanup.enabled, isTrue);
    expect(snap.mediaCleanup.transientTtlHours, 48);
    expect(snap.mediaCleanup.chatMediaTtlDays, 14);

    final copied = snap.copyWith(userAvatarUrl: '/avatars/u.png');
    expect(copied.mediaCleanup.transientTtlHours, 48);
    expect(copied.mediaCleanup.chatMediaTtlDays, 14);
  });

  testWidgets('关于与数据页支持媒体清理开关、预设档位与自定义天数调节', (tester) async {
    final api = _MediaCleanupFakeApiClient();
    final storage = MemorySessionStorage();
    final controller = AppController(api: api, storage: storage);
    controller.profileNotifier.value = const ConnectionProfile(
      baseUrl: 'http://127.0.0.1:3847',
      token: 'tok',
      deviceId: 'dev_1',
      instanceId: 'inst_1',
      deviceName: 'Mac',
    );
    controller.settingsNotifier.value = api.settings;
    addTearDown(controller.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: SizedBox(
            width: 820,
            height: 700,
            child: SettingsPanelContent(
              controller: controller,
              onClose: () {},
              initialSection: SettingsSection.about,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('媒体缓存与自动清理'), findsOneWidget);
    expect(find.byKey(const Key('media_cleanup_enabled_switch')), findsOneWidget);
    expect(
      tester.widget<Text>(find.byKey(const Key('media_cleanup_chat_days_value'))).data,
      '30 天',
    );
    expect(
      tester.widget<Text>(find.byKey(const Key('media_cleanup_transient_hours_value'))).data,
      '24 小时',
    );

    // 1. 点击 14 天预设
    await tester.ensureVisible(find.byKey(const Key('media_cleanup_chat_days_14')));
    await tester.tap(find.byKey(const Key('media_cleanup_chat_days_14')));
    await tester.pumpAndSettle();

    expect(api.settingsPatches.last, <String, dynamic>{
      'mediaCleanup': <String, dynamic>{'chatMediaTtlDays': 14},
    });
    expect(
      tester.widget<Text>(find.byKey(const Key('media_cleanup_chat_days_value'))).data,
      '14 天',
    );

    // 2. 自定义天数输入（越界校验不发请求）
    final chatDaysInput = find.byKey(const Key('media_cleanup_chat_days_input'));
    final chatDaysApply = find.byKey(const Key('media_cleanup_chat_days_apply'));
    await tester.ensureVisible(chatDaysInput);
    await tester.pumpAndSettle();
    await tester.enterText(chatDaysInput, '9999');
    await tester.ensureVisible(chatDaysApply);
    await tester.pumpAndSettle();
    await tester.tap(chatDaysApply);
    await tester.pumpAndSettle();

    expect(api.settingsPatches.length, 1);
    expect(
      tester.widget<Text>(find.byKey(const Key('media_cleanup_status_text'))).data,
      contains('0–3650'),
    );

    // 3. 自定义天数输入（有效值 45 天）
    await tester.enterText(chatDaysInput, '45');
    await tester.ensureVisible(chatDaysApply);
    await tester.pumpAndSettle();
    await tester.tap(chatDaysApply);
    await tester.pumpAndSettle();

    expect(api.settingsPatches.last, <String, dynamic>{
      'mediaCleanup': <String, dynamic>{'chatMediaTtlDays': 45},
    });
    expect(
      tester.widget<Text>(find.byKey(const Key('media_cleanup_chat_days_value'))).data,
      '45 天',
    );

    // 4. 点击伴看/瞬态媒体 48 小时预设
    await tester.ensureVisible(find.byKey(const Key('media_cleanup_transient_hours_48')));
    await tester.tap(find.byKey(const Key('media_cleanup_transient_hours_48')));
    await tester.pumpAndSettle();

    expect(api.settingsPatches.last, <String, dynamic>{
      'mediaCleanup': <String, dynamic>{'transientTtlHours': 48},
    });
    expect(
      tester.widget<Text>(find.byKey(const Key('media_cleanup_transient_hours_value'))).data,
      '48 小时',
    );

    // 5. 关闭总开关后隐藏保留时长配置项
    final enabledSwitch = find.byKey(const Key('media_cleanup_enabled_switch'));
    await tester.ensureVisible(enabledSwitch);
    await tester.pumpAndSettle();
    await tester.tap(enabledSwitch);
    await tester.pumpAndSettle();

    expect(api.settingsPatches.last, <String, dynamic>{
      'mediaCleanup': <String, dynamic>{'enabled': false},
    });
    expect(find.byKey(const Key('media_cleanup_chat_days_value')), findsNothing);
    expect(find.byKey(const Key('media_cleanup_transient_hours_value')), findsNothing);
  });
}
