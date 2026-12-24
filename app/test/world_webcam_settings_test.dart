import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/network/api_client.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/settings/settings_panel.dart';
import 'package:psyber_app/shared/theme.dart';

class _StubWorldWebcamApi extends Fake implements PsyberApiClient {
  SettingsSnapshot currentSettings = const SettingsSnapshot(
    worldWebcam: WorldWebcamSettings(windyKeyConfigured: false),
  );
  final List<Map<String, dynamic>> patches = <Map<String, dynamic>>[];
  Object? nextError;

  @override
  Future<SettingsSnapshot> updateSettings(
    ConnectionProfile profile,
    Map<String, dynamic> patch,
  ) async {
    patches.add(patch);
    final err = nextError;
    if (err != null) {
      nextError = null;
      throw err;
    }
    final raw = patch['worldWebcamSecrets'];
    var configured = currentSettings.worldWebcam.windyKeyConfigured;
    if (raw is Map<String, dynamic> && raw.containsKey('windyApiKey')) {
      final key = raw['windyApiKey'];
      configured = key is String && key.trim().isNotEmpty;
    }
    currentSettings = SettingsSnapshot(
      worldWebcam: WorldWebcamSettings(windyKeyConfigured: configured),
    );
    return currentSettings;
  }

  @override
  Future<SettingsSnapshot> getSettings(ConnectionProfile profile) async => currentSettings;

  @override
  Future<List<McpPresetView>> getMcpPresets(ConnectionProfile profile) async =>
      const <McpPresetView>[];
}

void main() {
  AppController createController(_StubWorldWebcamApi api, {bool connected = true}) {
    final controller = AppController(
      api: api,
      storage: MemorySessionStorage(),
    );
    if (connected) {
      controller.profileNotifier.value = ConnectionProfile(
        baseUrl: Uri(scheme: 'http', host: 'localhost', port: 4321).toString(),
        token: 'test-token',
        deviceId: 'dev-1',
        instanceId: 'default',
        deviceName: 'Test Mac',
      );
    }
    controller.settingsNotifier.value = api.currentSettings;
    return controller;
  }

  Widget wrapSettings(
    AppController controller, {
    double textScale = 1.0,
    EdgeInsets viewInsets = EdgeInsets.zero,
  }) {
    return MaterialApp(
      theme: PsyberTheme.light(),
      home: MediaQuery(
        data: MediaQueryData(
          textScaler: TextScaler.linear(textScale),
          viewInsets: viewInsets,
        ),
        child: Scaffold(
          body: SettingsPanelContent(
            controller: controller,
            initialSection: SettingsSection.toolsDevices,
            onClose: () {},
          ),
        ),
      ),
    );
  }

  test('WorldWebcamSettings.fromJson 正确解析 windyKeyConfigured', () {
    expect(WorldWebcamSettings.fromJson(const <String, dynamic>{}).isReady, isFalse);
    expect(
      WorldWebcamSettings.fromJson(const <String, dynamic>{'windyKeyConfigured': true}).isReady,
      isTrue,
    );
    expect(
      WorldWebcamSettings.fromJson(const <String, dynamic>{'windyKeyConfigured': 'yes'}).isReady,
      isFalse,
    );
  });

  testWidgets('Windy API Key 支持保存、清除，以及失败与未连接错误提示', (tester) async {
    final api = _StubWorldWebcamApi();
    final controller = createController(api);
    addTearDown(controller.dispose);

    await tester.pumpWidget(wrapSettings(controller));
    await tester.pumpAndSettle();

    final card = find.byKey(const Key('world_webcam_settings_card'));
    expect(card, findsOneWidget);
    expect(find.descendant(of: card, matching: find.text('未配置密钥')), findsOneWidget);

    // 1. 保存失败时弹出 SnackBar，不抛未捕获异常
    api.nextError = Exception('network down');
    await tester.tap(find.byKey(const Key('world_webcam_configure_key_button')));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const Key('world_webcam_windy_key_input')),
      'windy-fail-key',
    );
    await tester.tap(find.byKey(const Key('world_webcam_save_key_button')));
    await tester.pumpAndSettle();
    expect(find.textContaining('保存 Windy API Key 失败'), findsOneWidget);
    expect(find.descendant(of: card, matching: find.text('未配置密钥')), findsOneWidget);

    // 2. 正常保存（通过回车提交）
    ScaffoldMessenger.of(tester.element(card)).hideCurrentSnackBar();
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('world_webcam_configure_key_button')));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const Key('world_webcam_windy_key_input')),
      '  windy-ok-key  ',
    );
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await tester.pumpAndSettle();
    expect(
      (api.patches.last['worldWebcamSecrets'] as Map<String, dynamic>)['windyApiKey'],
      'windy-ok-key',
    );
    expect(find.descendant(of: card, matching: find.text('已就绪 · 按需调用')), findsOneWidget);

    // 3. 清除密钥
    await tester.tap(find.byKey(const Key('world_webcam_configure_key_button')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('world_webcam_clear_key_button')));
    await tester.pumpAndSettle();
    expect(
      (api.patches.last['worldWebcamSecrets'] as Map<String, dynamic>)['windyApiKey'],
      isNull,
    );
    expect(find.descendant(of: card, matching: find.text('未配置密钥')), findsOneWidget);

    // 4. 未连接服务端时提示错误
    controller.profileNotifier.value = null;
    await tester.tap(find.byKey(const Key('world_webcam_configure_key_button')));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const Key('world_webcam_windy_key_input')),
      'windy-offline-key',
    );
    await tester.tap(find.byKey(const Key('world_webcam_save_key_button')));
    await tester.pumpAndSettle();
    expect(find.text('当前未连接服务端，无法保存 Windy API Key'), findsOneWidget);
  });

  testWidgets('320px 窄屏大字号卡片与软键盘弹出弹窗均无溢出', (tester) async {
    tester.view.physicalSize = const Size(320, 640);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    final api = _StubWorldWebcamApi();
    final controller = createController(api);
    addTearDown(controller.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: MediaQuery(
          data: const MediaQueryData(
            size: Size(320, 640),
            textScaler: TextScaler.linear(1.4),
            viewInsets: EdgeInsets.only(bottom: 320),
          ),
          child: SettingsPage(
            controller: controller,
            initialSection: SettingsSection.toolsDevices,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    if (find.byKey(const Key('world_webcam_settings_card')).evaluate().isEmpty) {
      await tester.scrollUntilVisible(
        find.text('工具与设备'),
        200,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.tap(find.text('工具与设备'));
      await tester.pumpAndSettle();
    }
    await tester.scrollUntilVisible(
      find.byKey(const Key('world_webcam_settings_card')),
      200,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('world_webcam_settings_card')), findsOneWidget);
    expect(tester.takeException(), isNull);

    await tester.scrollUntilVisible(
      find.byKey(const Key('world_webcam_configure_key_button')),
      120,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.tap(find.byKey(const Key('world_webcam_configure_key_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('world_webcam_windy_key_input')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
