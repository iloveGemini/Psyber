import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/chat/widgets/adaptive_composer.dart';
import 'package:psyber_app/features/shell/room_shell.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart' show FakePsyberApiClient;

void main() {
  testWidgets('手机端 RoomShell 激活输入法时，聊天记录随键盘与输入台展开上浮到输入框上方', (tester) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1.0;
    tester.view.viewInsets = FakeViewPadding.zero;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    addTearDown(tester.view.resetViewInsets);

    final api = FakePsyberApiClient();
    api.history = List<TimelineItem>.generate(
      20,
      (i) => TimelineItem(
        id: 'msg-${i + 1}',
        seq: i + 1,
        sessionId: 'sess-1',
        role: i.isEven ? 'user' : 'assistant',
        kind: 'chat',
        content: '这是第 ${i + 1} 条测试消息，用来把聊天记录撑满手机屏幕。',
        createdAt: 1700000000000 + i * 60000,
      ),
    );

    final storage = MemorySessionStorage();
    await storage.save(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:3847',
        token: 'tok-1',
        deviceId: 'dev-mobile',
        deviceName: 'iPhone',
        instanceId: 'inst-test-001',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });
    await controller.initialize();
    await controller.connectAndSync();

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: RoomShell(controller: controller),
      ),
    );
    await tester.pumpAndSettle();

    final lastMsgFinder = find.textContaining('这是第 20 条测试消息');
    final composerFinder = find.byType(AdaptiveComposer);
    expect(lastMsgFinder, findsOneWidget);
    expect(composerFinder, findsOneWidget);

    final beforeMsgRect = tester.getRect(lastMsgFinder);
    final beforeComposerRect = tester.getRect(composerFinder);
    expect(beforeMsgRect.bottom, lessThanOrEqualTo(beforeComposerRect.top));

    // 点击输入框聚焦并模拟移动端软键盘升起（320px）
    await tester.tap(find.byKey(const Key('chat_input_field')));
    await tester.pump();
    tester.view.viewInsets = const FakeViewPadding(bottom: 320);
    await tester.pumpAndSettle();

    final afterMsgRect = tester.getRect(lastMsgFinder);
    final afterComposerRect = tester.getRect(composerFinder);

    // 聊天记录必须显著上移，且最后一条消息底部保持在展开后的输入框上方
    expect(afterMsgRect.bottom, lessThan(beforeMsgRect.bottom - 200));
    expect(afterMsgRect.bottom, lessThanOrEqualTo(afterComposerRect.top));
  });

  testWidgets('点击加载更早消息后保持原有首条可见消息位置连续，不跳到新加载历史顶部', (tester) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1.0;
    tester.view.viewInsets = FakeViewPadding.zero;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    addTearDown(tester.view.resetViewInsets);

    final older = List<TimelineItem>.generate(
      15,
      (i) => TimelineItem(
        id: 'msg-${i + 1}',
        seq: i + 1,
        sessionId: 'sess-1',
        role: i.isEven ? 'user' : 'assistant',
        kind: 'chat',
        content: '这是第 ${i + 1} 条测试消息，用来验证加载更早消息时保持底部连续。',
        createdAt: 1700000000000 + i * 60000,
      ),
    );
    final latest = List<TimelineItem>.generate(
      15,
      (i) => TimelineItem(
        id: 'msg-${i + 16}',
        seq: i + 16,
        sessionId: 'sess-1',
        role: (i + 15).isEven ? 'user' : 'assistant',
        kind: 'chat',
        content: '这是第 ${i + 16} 条测试消息，用来验证加载更早消息时保持底部连续。',
        createdAt: 1700000000000 + (i + 15) * 60000,
      ),
    );
    final api = _PaginatedHistoryFakeApi(latest: latest, older: older);

    final storage = MemorySessionStorage();
    await storage.save(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:3847',
        token: 'tok-1',
        deviceId: 'dev-mobile',
        deviceName: 'iPhone',
        instanceId: 'inst-test-001',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });
    await controller.initialize();
    await controller.connectAndSync();

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: RoomShell(controller: controller),
      ),
    );
    await tester.pumpAndSettle();

    // 滚动到当前列表顶部，露出「加载更早消息」按钮与原有第一条消息 msg-16
    final listFinder = find.byType(ListView);
    final scrollableFinder = find.descendant(
      of: listFinder,
      matching: find.byType(Scrollable),
    );
    final buttonFinder = find.byKey(const Key('load_older_history_button'));
    await tester.scrollUntilVisible(
      buttonFinder,
      -300,
      scrollable: scrollableFinder,
    );
    // scrollUntilVisible 只要按钮进入视口就会停（可能还被顶部悬浮栏挡住），继续贴到最顶让 topListPad 生效
    tester.state<ScrollableState>(scrollableFinder).position.jumpTo(0);
    await tester.pumpAndSettle();

    final anchorFinder = find.textContaining('这是第 16 条测试消息');
    expect(anchorFinder, findsOneWidget);
    final beforeAnchorRect = tester.getRect(anchorFinder);

    await tester.tap(buttonFinder);
    await tester.pumpAndSettle();

    // 加载完成后应仍停留在原有第 16 条附近，而不是跳回第 1 条顶部
    expect(anchorFinder, findsOneWidget);
    final afterAnchorRect = tester.getRect(anchorFinder);
    expect((afterAnchorRect.top - beforeAnchorRect.top).abs(), lessThan(120));
    expect(find.textContaining('这是第 1 条测试消息'), findsNothing);
  });
}

class _PaginatedHistoryFakeApi extends FakePsyberApiClient {
  _PaginatedHistoryFakeApi({
    required this.latest,
    required this.older,
  });

  final List<TimelineItem> latest;
  final List<TimelineItem> older;

  @override
  Future<HistoryPage> getHistory(
    ConnectionProfile profile, {
    String? beforeId,
    int limit = 50,
  }) async {
    historyFetchCount += 1;
    if (beforeId == null) {
      return HistoryPage(
        items: List<TimelineItem>.from(latest),
        hasMore: true,
        nextBefore: latest.first.id,
        latestEventSeq: latest.last.seq,
      );
    }
    return HistoryPage(
      items: List<TimelineItem>.from(older),
      hasMore: false,
      latestEventSeq: latest.last.seq,
    );
  }
}
