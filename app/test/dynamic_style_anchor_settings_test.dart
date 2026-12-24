import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/settings/settings_panel.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart' show FakePsyberApiClient;

class _StyleAnchorFakeApiClient extends FakePsyberApiClient {
  @override
  Future<SettingsSnapshot> updateSettings(
    ConnectionProfile profile,
    Map<String, dynamic> patch,
  ) async {
    if (patch['dynamicStyleAnchor'] is bool) {
      settingsPatches.add(patch);
      settings = SettingsSnapshot(
        timezone: settings.timezone,
        providers: settings.providers,
        chatSlot: settings.chatSlot,
        thinkingEnabled: settings.thinkingEnabled,
        circadian: settings.circadian,
        pulse: settings.pulse,
        systemInfo: settings.systemInfo,
        dynamicStyleAnchor: patch['dynamicStyleAnchor'] as bool,
      );
      return settings;
    }
    return super.updateSettings(profile, patch);
  }
}

void main() {
  test('SettingsSnapshot parses dynamicStyleAnchor and preserves it in copyWith', () {
    final defaults = SettingsSnapshot.fromJson(const <String, dynamic>{});
    expect(defaults.dynamicStyleAnchor, isFalse);

    final enabled = SettingsSnapshot.fromJson(const <String, dynamic>{
      'dynamicStyleAnchor': true,
    });
    expect(enabled.dynamicStyleAnchor, isTrue);

    final copied = enabled.copyWith(userAvatarUrl: '/avatars/u.png');
    expect(copied.dynamicStyleAnchor, isTrue);
  });

  testWidgets('居所与外观页支持切换尾部自然感锚点开关并发送 PATCH', (tester) async {
    final api = _StyleAnchorFakeApiClient();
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
            height: 760,
            child: SettingsPanelContent(
              controller: controller,
              onClose: () {},
              initialSection: SettingsSection.appearance,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    final switchFinder = find.byKey(const Key('dynamic_style_anchor_switch'));
    await tester.scrollUntilVisible(
      switchFinder,
      200,
      scrollable: find.byType(Scrollable).last,
    );
    await tester.pumpAndSettle();
    expect(find.text('对话自然感锚点'), findsOneWidget);
    expect(switchFinder, findsOneWidget);

    await tester.ensureVisible(switchFinder);
    await tester.tap(switchFinder);
    await tester.pumpAndSettle();

    expect(api.settingsPatches.last, <String, dynamic>{
      'dynamicStyleAnchor': true,
    });
    expect(controller.settingsNotifier.value?.dynamicStyleAnchor, isTrue);

    await tester.tap(switchFinder);
    await tester.pumpAndSettle();

    expect(api.settingsPatches.last, <String, dynamic>{
      'dynamicStyleAnchor': false,
    });
    expect(controller.settingsNotifier.value?.dynamicStyleAnchor, isFalse);
  });
}
