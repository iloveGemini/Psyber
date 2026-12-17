import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/network/api_client.dart';
import 'package:psyber_app/core/perception/perception_reporter.dart';

class _StubPerceptionApiClient extends Fake implements PsyberApiClient {
  final List<Map<String, dynamic>> reported = <Map<String, dynamic>>[];

  @override
  Future<void> reportPerception(
    ConnectionProfile profile,
    Map<String, dynamic> payload,
  ) async {
    reported.add(Map<String, dynamic>.from(payload));
  }
}

class _StubPerceptionBridge implements PerceptionPlatformBridge {
  NativeDesktopPerceptionSample? nextSample;

  @override
  bool get supportsDesktopSampling => true;

  @override
  bool get supportsIosGeofence => false;

  @override
  String get platformLabel => 'macos';

  @override
  Future<NativeDesktopPerceptionSample?> sampleDesktop() async => nextSample;

  @override
  Future<String?> getTimeZone() async => 'Asia/Shanghai';

  @override
  Future<void> syncIosNativeConfig({
    required String? baseUrl,
    List<String> backupUrls = const <String>[],
    required String? token,
    required bool placeEnabled,
    required bool ambientEnabled,
  }) async {}

  @override
  Future<IosGeofenceState?> getIosGeofenceState() async => null;

  @override
  Future<IosGeofenceActionResult> markCurrentPlaceAsGeofence({
    required String value,
    required String label,
    int radiusMeters = 150,
  }) async =>
      const IosGeofenceActionResult(ok: false);

  @override
  Future<IosGeofenceState?> removeIosGeofence(String id) async => null;

  @override
  Future<IosGeofenceState?> clearIosGeofences() async => null;
}

void main() {
  test('PerceptionLedgerView 与 UnclassifiedDeskAppView 正确解析服务端毫秒时间戳与 ISO 回退', () {
    final ledger = PerceptionLedgerView.fromJson(<String, dynamic>{
      'enabled': true,
      'sources': <String, dynamic>{'desk': true},
      'counts': <String, dynamic>{'desk': 3},
      'recentEvents': const <dynamic>[],
      'unclassifiedDeskApps': <Map<String, dynamic>>[
        <String, dynamic>{
          'appName': 'MyNicheCAD',
          'count': 4,
          'lastSeenAt': 1785564060000,
        },
        <String, dynamic>{
          'appName': 'LegacyIsoApp',
          'count': 2,
          'lastSeenAt': '2026-08-01T06:00:00.000Z',
        },
      ],
    });

    expect(ledger.unclassifiedDeskApps, hasLength(2));
    expect(ledger.unclassifiedDeskApps[0].appName, 'MyNicheCAD');
    expect(ledger.unclassifiedDeskApps[0].count, 4);
    expect(ledger.unclassifiedDeskApps[0].lastSeenAt, 1785564060000);
    expect(ledger.unclassifiedDeskApps[1].appName, 'LegacyIsoApp');
    expect(
      ledger.unclassifiedDeskApps[1].lastSeenAt,
      DateTime.parse('2026-08-01T06:00:00.000Z').millisecondsSinceEpoch,
    );
  });

  test('ClientPerceptionReporter 仅在活跃态收集本地未分类应用，并在归类或清空后同步移除', () async {
    final api = _StubPerceptionApiClient();
    const profile = ConnectionProfile(
      baseUrl: '',
      token: 'tok-test',
      instanceId: 'inst-test',
      deviceId: 'dev-mac',
      deviceName: 'Mac',
    );
    var settings = const PerceptionSettings(
      enabled: true,
      deskEnabled: true,
      deskIdleThresholdMin: 5,
    );
    var now = DateTime.utc(2026, 12, 17, 5, 0, 0);
    final bridge = _StubPerceptionBridge();

    final reporter = ClientPerceptionReporter(
      api: api,
      bridge: bridge,
      getProfile: () => profile,
      getSettings: () => settings,
      getSendAppName: () => false,
      getClientId: () async => 'cid_test',
      now: () => now,
    );
    addTearDown(reporter.dispose);

    // 系统进程与空闲态样本均不进入待分类清单
    bridge.nextSample = const NativeDesktopPerceptionSample(
      idleSec: 0,
      locked: false,
      appName: 'Finder',
    );
    await reporter.pollOnce();
    await reporter.pollOnce();

    bridge.nextSample = const NativeDesktopPerceptionSample(
      idleSec: 360, // >= 5 分钟空闲门槛
      locked: false,
      appName: 'IdleOnlyApp',
    );
    await reporter.pollOnce();
    await reporter.pollOnce();

    expect(reporter.localUnclassifiedDeskAppsNotifier.value, isEmpty);

    // 活跃态未知应用命中 1 次不展示，命中 2 次才进入待分类列表，且 lastSeenAt 为毫秒时间戳
    bridge.nextSample = const NativeDesktopPerceptionSample(
      idleSec: 10,
      locked: false,
      appName: 'MyNicheCAD',
    );
    await reporter.pollOnce();
    expect(reporter.localUnclassifiedDeskAppsNotifier.value, isEmpty);

    now = now.add(const Duration(minutes: 1));
    await reporter.pollOnce();
    final items = reporter.localUnclassifiedDeskAppsNotifier.value;
    expect(items, hasLength(1));
    expect(items.first.appName, 'MyNicheCAD');
    expect(items.first.count, 2);
    expect(items.first.lastSeenAt, now.millisecondsSinceEpoch);

    // 用户自定义归类后，刷新即从待分类列表消失，且后续上报按自定义分类发出
    settings = const PerceptionSettings(
      enabled: true,
      deskEnabled: true,
      deskIdleThresholdMin: 5,
      deskAppCategories: <String, String>{'MyNicheCAD': 'coding'},
    );
    reporter.refreshLocalUnclassifiedApps();
    expect(reporter.localUnclassifiedDeskAppsNotifier.value, isEmpty);

    api.reported.clear();
    await reporter.pollOnce();
    expect(api.reported.single['category'], 'coding');

    // 清空本地未分类记录
    settings = const PerceptionSettings(
      enabled: true,
      deskEnabled: true,
      deskIdleThresholdMin: 5,
    );
    reporter.refreshLocalUnclassifiedApps();
    expect(reporter.localUnclassifiedDeskAppsNotifier.value, hasLength(1));
    reporter.clearLocalUnclassifiedApps();
    expect(reporter.localUnclassifiedDeskAppsNotifier.value, isEmpty);
  });
}
