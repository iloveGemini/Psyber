import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/network/api_client.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/space/window_page.dart';
import 'package:psyber_app/shared/theme.dart';

class _StubWindowApi extends Fake implements PsyberApiClient {
  int getCount = 0;
  int openCount = 0;
  WebcamWindowState nextState = const WebcamWindowState(keyConfigured: false);
  Completer<WebcamWindowState>? pendingGet;
  Completer<WebcamWindowState>? pendingOpen;
  Object? nextGetError;
  Object? nextOpenError;
  String nextSnapshotMime = 'image/jpeg';
  final List<({String? category, String? country})> openCalls =
      <({String? category, String? country})>[];

  @override
  Future<WebcamWindowState> getWebcamWindow(ConnectionProfile profile) async {
    getCount += 1;
    final err = nextGetError;
    if (err != null) {
      nextGetError = null;
      throw err;
    }
    final pending = pendingGet;
    if (pending != null) {
      pendingGet = null;
      return pending.future;
    }
    return nextState;
  }

  @override
  Future<WebcamWindowState> openWebcamWindow(
    ConnectionProfile profile, {
    String? webcamId,
    String? country,
    String? category,
    double? lat,
    double? lng,
    int? radiusKm,
  }) async {
    openCount += 1;
    openCalls.add((category: category, country: country));
    final err = nextOpenError;
    if (err != null) {
      nextOpenError = null;
      throw err;
    }
    final pending = pendingOpen;
    if (pending != null) {
      pendingOpen = null;
      return pending.future;
    }
    return nextState;
  }

  @override
  Future<WebcamSnapshotResult> snapshotWebcamToMedia(
    ConnectionProfile profile,
    String webcamId,
  ) async {
    return WebcamSnapshotResult(
      mediaHash: 'a' * 64,
      mimeType: nextSnapshotMime,
    );
  }

  @override
  Future<List<WebcamFavoriteItem>> addWebcamFavorite(
    ConnectionProfile profile, {
    required String webcamId,
    String? title,
    String? location,
    String? detailUrl,
  }) async {
    return <WebcamFavoriteItem>[
      WebcamFavoriteItem(
        webcamId: webcamId,
        title: title ?? 'Cam $webcamId',
        location: location ?? '',
        detailUrl: detailUrl ?? '',
        savedAtMs: 1,
      ),
    ];
  }

  @override
  Future<List<WebcamFavoriteItem>> removeWebcamFavorite(
    ConnectionProfile profile,
    String webcamId,
  ) async {
    return const <WebcamFavoriteItem>[];
  }
}

WebcamWindowSnapshot _sampleCam(
  String id,
  String title, {
  String openedBy = 'user',
}) {
  return WebcamWindowSnapshot(
    webcamId: id,
    title: title,
    city: 'Reykjavik',
    country: 'Iceland',
    categories: const <String>['harbor'],
    detailUrl: 'https://www.windy.com/webcams/$id',
    openedBy: openedBy,
    openedAtMs: DateTime.now().millisecondsSinceEpoch,
  );
}

ConnectionProfile _profile(String host, String token) {
  return ConnectionProfile(
    baseUrl: Uri(scheme: 'http', host: host, port: 4321).toString(),
    token: token,
    deviceId: 'dev-$host',
    instanceId: 'inst-$host',
    deviceName: 'Test Mac',
  );
}

Widget _wrapWindow(
  AppController controller, {
  required bool active,
  Size size = const Size(360, 800),
}) {
  return MaterialApp(
    theme: PsyberTheme.light(),
    home: MediaQuery(
      data: MediaQueryData(size: size),
      child: Scaffold(
        body: WindowPage(
          controller: controller,
          active: active,
          isWide: size.width >= 760,
        ),
      ),
    ),
  );
}

void main() {
  testWidgets('隐藏态不吞掉未读角标且不后台拉图，切回可见态后按脏标记刷新一次', (tester) async {
    final api = _StubWindowApi()
      ..nextState = WebcamWindowState(
        keyConfigured: true,
        window: _sampleCam('101', 'Oslo Fjord', openedBy: 'resident'),
      );
    final controller = AppController(
      api: api,
      storage: MemorySessionStorage(),
    );
    controller.profileNotifier.value = _profile('localhost', 'tok-1');
    addTearDown(controller.dispose);

    // 1) 初始隐藏挂载不拉取窗台数据
    await tester.pumpWidget(_wrapWindow(controller, active: false));
    await tester.pumpAndSettle();
    expect(api.getCount, 0);

    // 2) 模拟收到居民换窗 SSE：隐藏态必须保留未读角标，且不发起后台 HTTP 拉取
    controller.webcamWindowUnseenNotifier.value = true;
    controller.webcamWindowRevisionNotifier.value += 1;
    await tester.pumpAndSettle();
    expect(controller.webcamWindowUnseenNotifier.value, isTrue);
    expect(api.getCount, 0);

    // 3) 切回可见态：立即消除未读角标并拉取最新窗台一次
    await tester.pumpWidget(_wrapWindow(controller, active: true));
    await tester.pumpAndSettle();
    expect(controller.webcamWindowUnseenNotifier.value, isFalse);
    expect(api.getCount, 1);
    expect(find.text('Oslo Fjord'), findsOneWidget);
  });

  testWidgets('断线清空旧状态、ApiException 剥离异常前缀、乱序响应不覆盖新窗', (tester) async {
    tester.view.physicalSize = const Size(800, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final api = _StubWindowApi()
      ..nextState = WebcamWindowState(
        keyConfigured: true,
        window: _sampleCam('201', 'Kyoto River'),
      );
    final controller = AppController(
      api: api,
      storage: MemorySessionStorage(),
    );
    controller.profileNotifier.value = _profile('localhost', 'tok-1');
    addTearDown(controller.dispose);

    await tester.pumpWidget(_wrapWindow(controller, active: true, size: const Size(800, 900)));
    await tester.pumpAndSettle();
    expect(find.text('Kyoto River'), findsOneWidget);

    // 1) ApiException(429, WINDY_RATE_LIMIT): ... 仅展示可读消息
    api.nextOpenError = const ApiException(
      statusCode: 429,
      code: 'WINDY_RATE_LIMIT',
      message: '请求过于频繁，请稍后再试',
    );
    await tester.ensureVisible(find.text('换一扇窗'));
    await tester.tap(find.text('换一扇窗'));
    await tester.pumpAndSettle();
    expect(find.text('请求过于频繁，请稍后再试'), findsOneWidget);
    expect(find.textContaining('ApiException('), findsNothing);

    // 2) 乱序响应：先触发慢 _load，再触发快 _openWindow，慢响应不得盖掉新窗
    final slowGet = Completer<WebcamWindowState>();
    api.pendingGet = slowGet;
    controller.webcamWindowRevisionNotifier.value += 1;
    await tester.pump();

    api.nextState = WebcamWindowState(
      keyConfigured: true,
      window: _sampleCam('202', 'Hallstatt Lake'),
    );
    await tester.tap(find.text('换一扇窗'));
    await tester.pumpAndSettle();
    expect(find.text('Hallstatt Lake'), findsOneWidget);

    slowGet.complete(
      WebcamWindowState(
        keyConfigured: true,
        window: _sampleCam('999', 'Stale Window'),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Hallstatt Lake'), findsOneWidget);
    expect(find.text('Stale Window'), findsNothing);

    // 3) 断开连接后清空旧窗台并展示未连接提示
    controller.profileNotifier.value = null;
    await tester.pumpAndSettle();
    expect(find.text('Hallstatt Lake'), findsNothing);
    expect(find.text('尚未连接到 Psyber 服务端'), findsOneWidget);
  });

  testWidgets('360px 窄屏无溢出，收藏与发图交互正常', (tester) async {
    tester.view.physicalSize = const Size(360, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final api = _StubWindowApi()
      ..nextState = WebcamWindowState(
        keyConfigured: true,
        window: _sampleCam('301', 'Lisbon Tramway View'),
      );
    final controller = AppController(
      api: api,
      storage: MemorySessionStorage(),
    );
    controller.profileNotifier.value = _profile('localhost', 'tok-1');
    addTearDown(controller.dispose);

    await tester.pumpWidget(_wrapWindow(controller, active: true, size: const Size(360, 800)));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);

    await tester.ensureVisible(find.text('收藏'));
    await tester.tap(find.text('收藏'));
    await tester.pumpAndSettle();
    expect(find.text('已收藏到常看窗台'), findsOneWidget);
    expect(find.text('收藏的窗（1）'), findsOneWidget);

    api.nextSnapshotMime = 'image/png';
    await tester.ensureVisible(find.textContaining('带去和'));
    await tester.tap(find.textContaining('带去和'));
    await tester.pumpAndSettle();
    final staged = controller.pendingComposerAttachmentNotifier.value;
    expect(staged, isNotNull);
    expect(staged!.mediaHash, 'a' * 64);
    expect(staged.filename, 'Lisbon Tramway View.png');
    expect(staged.draftText, contains('Lisbon Tramway View'));
    expect(controller.navigateToSpaceRequestNotifier.value?.space, 'chat');
    expect(tester.takeException(), isNull);
  });

  testWidgets('换窗期间收到自己触发的 SSE 不卡死遮罩，且下拉刷新失败会弹提示', (tester) async {
    tester.view.physicalSize = const Size(800, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final api = _StubWindowApi()
      ..nextState = WebcamWindowState(
        keyConfigured: true,
        window: _sampleCam('501', 'Bergen Wharf'),
      );
    final controller = AppController(
      api: api,
      storage: MemorySessionStorage(),
    );
    controller.profileNotifier.value = _profile('localhost', 'tok-1');
    addTearDown(controller.dispose);

    await tester.pumpWidget(_wrapWindow(controller, active: true, size: const Size(800, 900)));
    await tester.pumpAndSettle();
    expect(find.text('Bergen Wharf'), findsOneWidget);

    // 1) 模拟 _openWindow 等待 HTTP 响应期间，先收到自己触发的 SSE 刷新并成功返回
    final openCompleter = Completer<WebcamWindowState>();
    api.pendingOpen = openCompleter;
    await tester.tap(find.text('换一扇窗'));
    await tester.pump();
    expect(find.text('换窗中…'), findsOneWidget);

    api.nextState = WebcamWindowState(
      keyConfigured: true,
      window: _sampleCam('502', 'Tromso Bay'),
    );
    controller.webcamWindowUnseenNotifier.value = true;
    controller.webcamWindowRevisionNotifier.value += 1;
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.text('Tromso Bay'), findsOneWidget);
    expect(controller.webcamWindowUnseenNotifier.value, isFalse);

    openCompleter.complete(
      WebcamWindowState(
        keyConfigured: true,
        window: _sampleCam('502', 'Tromso Bay'),
      ),
    );
    await tester.pumpAndSettle();
    // 遮罩与禁用状态必须已复位
    expect(find.text('换一扇窗'), findsOneWidget);
    expect(find.text('换窗中…'), findsNothing);

    // 2) SSE 静默刷新若先失败，不应丢弃在途 _openWindow 的成功结果
    final open2 = Completer<WebcamWindowState>();
    api.pendingOpen = open2;
    await tester.tap(find.text('换一扇窗'));
    await tester.pump();
    api.nextGetError = const ApiException(
      statusCode: 502,
      code: 'WINDY_NETWORK_ERROR',
      message: '短暂网络抖动',
    );
    controller.webcamWindowRevisionNotifier.value += 1;
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    open2.complete(
      WebcamWindowState(
        keyConfigured: true,
        window: _sampleCam('503', 'Zermatt Ridge'),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Zermatt Ridge'), findsOneWidget);
    expect(find.text('换一扇窗'), findsOneWidget);

    // 3) 已有窗台状态时下拉刷新失败，应弹 SnackBar 而不是静默吞错
    api.nextGetError = const ApiException(
      statusCode: 502,
      code: 'WINDY_NETWORK_ERROR',
      message: '刷新窗台失败了',
    );
    await tester.fling(find.byType(ListView), const Offset(0, 320), 1000);
    await tester.pumpAndSettle();
    expect(find.text('刷新窗台失败了'), findsOneWidget);
  });

  test('disconnect 会清空待发附件与引用草稿，防止跨服残留', () async {
    final controller = AppController(
      api: _StubWindowApi(),
      storage: MemorySessionStorage(),
    );
    addTearDown(controller.dispose);
    controller.stageComposerAttachment(
      mediaHash: 'b' * 64,
      filename: 'old.png',
      draftText: '看看旧服窗外',
    );
    controller.stageComposerQuote('旧服摘录');
    expect(controller.pendingComposerAttachmentNotifier.value, isNotNull);
    expect(controller.pendingComposerQuoteNotifier.value, isNotNull);

    await controller.disconnect(notifyServer: false);
    expect(controller.pendingComposerAttachmentNotifier.value, isNull);
    expect(controller.pendingComposerQuoteNotifier.value, isNull);
  });

  testWidgets('分类筛选胶囊点选后呈高对比选中态，并透传给推窗接口', (tester) async {
    tester.view.physicalSize = const Size(800, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final api = _StubWindowApi()
      ..nextState = WebcamWindowState(
        keyConfigured: true,
        window: _sampleCam('401', 'Shanghai Bund'),
      );
    final controller = AppController(
      api: api,
      storage: MemorySessionStorage(),
    );
    controller.profileNotifier.value = _profile('localhost', 'tok-1');
    addTearDown(controller.dispose);

    await tester.pumpWidget(_wrapWindow(controller, active: true, size: const Size(800, 900)));
    await tester.pumpAndSettle();

    final cityChipFinder = find.widgetWithText(ChoiceChip, '城市');
    final randomChipFinder = find.widgetWithText(ChoiceChip, '随机');
    expect(tester.widget<ChoiceChip>(randomChipFinder).selected, isTrue);
    expect(tester.widget<ChoiceChip>(cityChipFinder).selected, isFalse);

    await tester.ensureVisible(cityChipFinder);
    await tester.tap(cityChipFinder);
    await tester.pumpAndSettle();

    final cityChip = tester.widget<ChoiceChip>(cityChipFinder);
    expect(cityChip.selected, isTrue);
    expect(cityChip.selectedColor, PsyberColors.light.accent);
    expect(cityChip.labelStyle?.color, PsyberColors.light.onAccent);
    expect(tester.widget<ChoiceChip>(randomChipFinder).selected, isFalse);

    await tester.tap(find.text('推开'));
    await tester.pumpAndSettle();
    expect(api.openCalls.last.category, 'city');

    // 再次点击已选分类应回退到「随机」（category=null）
    await tester.tap(cityChipFinder);
    await tester.pumpAndSettle();
    expect(tester.widget<ChoiceChip>(cityChipFinder).selected, isFalse);
    expect(tester.widget<ChoiceChip>(randomChipFinder).selected, isTrue);

    // 「港口」应透传 Windy 官方枚举 port（而非旧 harbor）
    final portChipFinder = find.widgetWithText(ChoiceChip, '港口');
    await tester.ensureVisible(portChipFinder);
    await tester.tap(portChipFinder);
    await tester.pumpAndSettle();
    await tester.tap(find.text('推开'));
    await tester.pumpAndSettle();
    expect(api.openCalls.last.category, 'port');
    expect(find.widgetWithText(ChoiceChip, '日落'), findsNothing);
    expect(find.widgetWithText(ChoiceChip, '雪景'), findsNothing);
  });
}
