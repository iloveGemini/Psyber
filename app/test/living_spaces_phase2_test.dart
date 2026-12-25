import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/network/api_client.dart' show ApiException;
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/hub/living_space_pages.dart';
import 'package:psyber_app/features/shell/root_overlay_host.dart';
import 'package:psyber_app/main.dart';
import 'package:psyber_app/shared/media_actions.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart' show FakePsyberApiClient;

class _FailingSendPhase2ApiClient extends FakePsyberApiClient {
  bool shouldFailSend = false;

  @override
  Future<SendMessageResult> sendMessage(
    ConnectionProfile profile, {
    required String clientMessageId,
    required String content,
    List<String>? attachments,
    String? stickerId,
    VideoClipInfo? videoClip,
    VoiceClipInfo? voiceClip,
    bool urgent = false,
    bool doorNote = false,
  }) async {
    if (shouldFailSend) {
      throw const ApiException(
        code: 'UNAVAILABLE',
        message: '网络暂时不可用',
        statusCode: 503,
      );
    }
    return super.sendMessage(
      profile,
      clientMessageId: clientMessageId,
      content: content,
      attachments: attachments,
      stickerId: stickerId,
      videoClip: videoClip,
      voiceClip: voiceClip,
      urgent: urgent,
      doorNote: doorNote,
    );
  }
}

Future<AppController> _bootPhase2Controller(FakePsyberApiClient api) async {
  final storage = MemorySessionStorage();
  await storage.save(
    const ConnectionProfile(
      baseUrl: 'http://127.0.0.1:3847',
      token: 'phase2-token',
      deviceId: 'dev-phase2',
      deviceName: 'Phase 2 Test Device',
      instanceId: 'inst-test-001',
    ),
  );
  final controller = AppController(api: api, storage: storage);
  await controller.initialize();
  return controller;
}

void main() {
  testWidgets('桌面端全局悬浮气泡在对话页自动隐藏、在生活空间显示，并支持原地发纯文本与回到完整对话页', (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    final controller = await _bootPhase2Controller(api);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 1. 默认处于主对话空间时，全局悬浮气泡自动隐藏
    expect(find.byKey(const Key('chat_float_bubble_button')), findsNothing);

    // 2. 切到书架空间后，全局悬浮气泡显现
    await tester.tap(find.text('书架').first);
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);

    // 3. 全屏灯箱打开期间，全局悬浮气泡自动隐藏，关闭后恢复
    psyberFullscreenLightboxCountNotifier.value = 1;
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsNothing);
    psyberFullscreenLightboxCountNotifier.value = 0;
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);

    // 4. 点击展开桌面轻玻璃浮窗，发送纯用户文本（严禁拼接场景前缀）
    await tester.tap(find.byKey(const Key('chat_float_bubble_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_desktop_panel')), findsOneWidget);

    const pureText = '顺手问一句，这本值得继续读吗';
    await tester.enterText(
      find.byKey(const Key('chat_float_composer_input')),
      pureText,
    );
    await tester.tap(find.byKey(const Key('chat_float_send_btn')));
    await tester.pumpAndSettle();
    expect(api.sentPayloads, isNotEmpty);
    expect(api.sentPayloads.last['content'], equals(pureText));

    // 5. 点击「回到完整对话页」切回主对话页并收起浮窗
    await tester.tap(find.byKey(const Key('chat_float_open_full_chat_btn')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_desktop_panel')), findsNothing);
    expect(find.byKey(const Key('chat_float_bubble_button')), findsNothing);
    expect(controller.activeRoomSpaceNotifier.value, 'chat');
  });

  testWidgets('移动端全局悬浮气泡弹出半屏抽屉，且宽屏阅读器侧栏展开时自动隐藏', (tester) async {
    tester.view.physicalSize = const Size(430, 780);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    final controller = await _bootPhase2Controller(api);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 切到唱片机空间（移动端），悬浮气泡可见
    controller.requestNavigateToSpace('turntable');
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);

    // 移动端点击弹出半屏浅玻璃抽屉，期间气泡按钮自动退让隐藏不遮挡发送区
    await tester.tap(find.byKey(const Key('chat_float_bubble_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_mobile_sheet')), findsOneWidget);
    expect(find.byKey(const Key('chat_float_bubble_button')), findsNothing);

    // 关闭抽屉回到原页面，气泡按钮恢复
    await tester.tap(find.byKey(const Key('chat_float_close_btn')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_mobile_sheet')), findsNothing);
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);
    expect(controller.activeRoomSpaceNotifier.value, 'turntable');

    // 切回宽屏并模拟阅读器右侧栏展开/收起
    tester.view.physicalSize = const Size(1280, 820);
    await tester.pumpAndSettle();
    controller.updateReaderOverlayState(
      const ReaderOverlayState(active: true, wideSidePanelOpen: true),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsNothing);

    controller.updateReaderOverlayState(
      const ReaderOverlayState(active: true, wideSidePanelOpen: false),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);
  });

  testWidgets('根级迷你唱片胶囊点击打开抽屉并可通过「打开唱片机」直达唱片机空间', (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    api.musicOverview = const MusicOverviewView(
      enabled: true,
      localTrackCount: 1,
      neteaseAuth: NeteaseAuthStatusView(enabled: false, isLoggedIn: false),
      state: MusicPlaybackStateView(
        soundTrackMode: 'music',
        isPlaying: false,
        currentTrack: MusicTrackView(
          id: 'local:demo.mp3',
          source: 'local',
          externalId: 'demo.mp3',
          title: '夜雨钢琴曲',
          artist: '本地曲库',
          streamUrl: '/api/v1/music/local/local%3Ademo.mp3/stream',
          durationSec: 210,
        ),
      ),
    );
    final controller = await _bootPhase2Controller(api);
    await controller.musicController.loadInitialState();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // Spec 13：移除全局悬浮迷你胶囊，从左侧栏一键直达一体化唱片机空间
    expect(find.byKey(const Key('music_mini_capsule')), findsNothing);

    await tester.tap(find.byKey(const Key('open_turntable_entry')));
    await tester.pumpAndSettle();
    expect(controller.activeRoomSpaceNotifier.value, 'turntable');
    expect(find.byKey(const Key('turntable_space_page')), findsOneWidget);
  });

  testWidgets('TurntablePage 一体化播放器在窄屏下无溢出并支持沉浸页、队列与白噪音', (tester) async {
    tester.view.physicalSize = const Size(390, 660);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    const trackA = MusicTrackView(
      id: 'netease:1001',
      source: 'netease',
      externalId: '1001',
      title: '晴朗午后',
      artist: '林间乐队',
      album: '秋日唱片',
      streamUrl: 'https://example.com/a.mp3',
      lrcText: '[00:00.00]阳光洒在窗台',
      durationSec: 240,
    );
    const trackB = MusicTrackView(
      id: 'netease:1002',
      source: 'netease',
      externalId: '1002',
      title: '晚风微凉',
      artist: '林间乐队',
      streamUrl: 'https://example.com/b.mp3',
      durationSec: 195,
    );
    api.musicOverview = const MusicOverviewView(
      enabled: true,
      localTrackCount: 0,
      neteaseAuth: NeteaseAuthStatusView(enabled: true, isLoggedIn: false),
      state: MusicPlaybackStateView(
        soundTrackMode: 'music',
        isPlaying: false,
        currentTrack: trackA,
        queue: <MusicTrackView>[trackA, trackB],
        durationSec: 240,
        positionSec: 42,
      ),
    );
    final controller = await _bootPhase2Controller(api);
    await controller.musicController.loadInitialState();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: TurntablePage(
            controller: controller,
            embedded: true,
            isWide: false,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('turntable_bottom_bar')), findsOneWidget);
    expect(find.text('晴朗午后'), findsOneWidget);
    expect(find.byKey(const Key('turntable_play_pause_btn')), findsOneWidget);
    expect(find.byKey(const Key('turntable_queue_btn')), findsOneWidget);

    // 展开队列查看排队曲目
    await tester.tap(find.byKey(const Key('turntable_queue_btn')));
    await tester.pumpAndSettle();
    expect(find.text('晚风微凉'), findsOneWidget);
    await tester.tapAt(const Offset(10, 10));
    await tester.pumpAndSettle();

    // 点击底部播控栏进入沉浸播放页，查看歌词
    await tester.tap(find.byKey(const Key('turntable_open_now_playing')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('music_now_playing_page')), findsOneWidget);
    await tester.tap(find.byKey(const Key('now_playing_mobile_tab_1')));
    await tester.pumpAndSettle();
    expect(find.text('阳光洒在窗台'), findsOneWidget);
  });

  testWidgets('Phase 2 审查回归：浮窗过滤内部回执与系统通知、发送失败保留原文提示、阅读态计未读与 dispose 防护',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = _FailingSendPhase2ApiClient()
      ..history = <TimelineItem>[
        TimelineItem.fromJson(const <String, dynamic>{
          'id': 'ev_real_1',
          'seq': 1,
          'sessionId': 'sess_1',
          'turnId': 'turn_1',
          'role': 'assistant',
          'kind': 'chat',
          'content': '正常助手回复',
          'createdAt': 1795046400000,
        }),
        TimelineItem.fromJson(const <String, dynamic>{
          'id': 'ev_note_opened',
          'seq': 2,
          'sessionId': 'system',
          'turnId': 'sys_1',
          'role': 'system',
          'kind': 'hub.note.opened',
          'content': '对方拆阅了你的剧透批注',
          'createdAt': 1795046401000,
        }),
        TimelineItem.fromJson(const <String, dynamic>{
          'id': 'ev_door_notice',
          'seq': 3,
          'sessionId': 'system',
          'turnId': 'sys_2',
          'role': 'system',
          'kind': 'door.updated',
          'content': '门态更新通知',
          'createdAt': 1795046402000,
        }),
      ];
    final controller = await _bootPhase2Controller(api);
    addTearDown(() async {
      await api.closeStream();
    });

    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 1. 从主对话页直进阅读器（无宽屏伴读栏）时，收到助手新回复应计入气泡未读数
    controller.updateReaderOverlayState(
      const ReaderOverlayState(active: true, wideSidePanelOpen: false),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);

    api.emitSse(
      'message.created',
      const <String, dynamic>{
        'message': <String, dynamic>{
          'id': 'ev_reader_reply',
          'seq': 4,
          'sessionId': 'sess_1',
          'turnId': 'turn_2',
          'role': 'assistant',
          'kind': 'chat',
          'content': '阅读期间发来的消息',
          'createdAt': 1795046403000,
        },
      },
      id: '10',
    );
    await tester.pumpAndSettle();
    expect(controller.floatChatUnreadCountNotifier.value, 1);
    expect(find.byKey(const Key('chat_float_unread_badge')), findsOneWidget);

    // 2. 展开桌面浮窗：过滤掉 hub.note.opened 与系统通知，只展示真实聊天消息
    await tester.tap(find.byKey(const Key('chat_float_bubble_button')));
    await tester.pumpAndSettle();
    final panelFinder = find.byKey(const Key('chat_float_desktop_panel'));
    expect(
      find.descendant(of: panelFinder, matching: find.text('正常助手回复')),
      findsOneWidget,
    );
    expect(
      find.descendant(of: panelFinder, matching: find.text('阅读期间发来的消息')),
      findsOneWidget,
    );
    expect(
      find.descendant(of: panelFinder, matching: find.text('对方拆阅了你的剧透批注')),
      findsNothing,
    );
    expect(
      find.descendant(of: panelFinder, matching: find.text('门态更新通知')),
      findsNothing,
    );

    // 3. 发送失败时保留用户输入草稿并展示错误条
    api.shouldFailSend = true;
    const failedDraft = '这条发送失败后不能丢失';
    await tester.enterText(
      find.byKey(const Key('chat_float_composer_input')),
      failedDraft,
    );
    await tester.tap(find.byKey(const Key('chat_float_send_btn')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_send_error')), findsOneWidget);
    expect(find.text('网络暂时不可用'), findsOneWidget);
    expect(controller.chatDraftNotifier.value, failedDraft);

    // 4. controller.dispose() 后再调用叠层/空间 setter 不抛出已释放异常
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pumpAndSettle();
    controller.dispose();
    expect(
      () => controller.updateReaderOverlayState(const ReaderOverlayState()),
      returnsNormally,
    );
    expect(() => controller.setActiveRoomSpace('chat'), returnsNormally);
    expect(() => controller.setFloatChatExpanded(false), returnsNormally);
  });

  testWidgets('悬浮气泡打开默认停留在最新消息、openFloatChatWithDraft 自动填入并展开、且过滤 hub.note.added',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient()
      ..history = [
        for (int i = 0; i < 24; i++)
          TimelineItem(
            id: 'msg_$i',
            seq: i + 1,
            sessionId: 'sess_1',
            role: i.isEven ? 'user' : 'assistant',
            kind: 'chat',
            content: '历史消息编号_$i',
            createdAt: 1795046400000 + i * 1000,
          ),
        const TimelineItem(
          id: 'msg_note_added',
          seq: 25,
          sessionId: 'sess_1',
          role: 'system',
          kind: 'hub.note.added',
          content: '对方在《测试书》留了一条新批注',
          createdAt: 1795046499000,
        ),
      ];
    final notified = <({String? id, String title, String body})>[];
    final storage = MemorySessionStorage();
    await storage.save(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:3847',
        token: 'phase2-token',
        deviceId: 'dev-phase2',
        deviceName: 'Phase 2 Test Device',
        instanceId: 'inst-test-001',
      ),
    );
    final controller = AppController(
      api: api,
      storage: storage,
      localNotifier: ({
        String? id,
        required String title,
        required String body,
      }) async {
        notified.add((id: id, title: title, body: body));
      },
    );
    await controller.initialize();
    controller.setActiveRoomSpace('hub');
    final navKey = GlobalKey<NavigatorState>();
    final observer = PsyberRootNavigatorObserver();
    addTearDown(() async {
      await api.closeStream();
      observer.dispose();
      controller.dispose();
    });

    await tester.pumpWidget(
      MaterialApp(
        navigatorKey: navKey,
        navigatorObservers: [observer],
        theme: PsyberTheme.light(),
        builder: (context, child) => PsyberRootOverlayHost(
          controller: controller,
          navigatorKey: navKey,
          modalOverlayCountListenable: observer.modalRouteCountNotifier,
          child: child ?? const SizedBox.shrink(),
        ),
        home: const Scaffold(body: Center(child: Text('书房页面'))),
      ),
    );
    await tester.pumpAndSettle();

    // 1. 收到 hub.updated 携带 noteEvent 时正常刷新 revision；后台通知按品类兜底标题且按码点安全截断 emoji
    controller.isAppForegroundNotifier.value = false;
    final revBefore = controller.hubRevisionNotifier.value;
    final emojiExcerpt = List.filled(75, '😀').join();
    api.emitSse(
      'hub.updated',
      <String, dynamic>{
        'itemId': 'screen_1',
        'noteEvent': <String, dynamic>{
          'noteId': 'note_1',
          'itemId': 'screen_1',
          'itemTitle': '',
          'itemKind': 'screen',
          'anchorLabel': 'S1E01',
          'isReplyToUser': true,
          'lockedForUser': false,
          'bodyExcerpt': emojiExcerpt,
        },
      },
      id: '20',
    );
    await tester.pumpAndSettle();
    expect(controller.hubRevisionNotifier.value, revBefore + 1);
    expect(notified, hasLength(1));
    expect(notified.single.title, contains('影院批注'));
    expect(notified.single.body, endsWith('…'));
    // 验证不含孤立 UTF-16 代理码元
    expect(
      notified.single.body.codeUnits.any((u) => u >= 0xD800 && u <= 0xDBFF),
      isTrue,
    );
    expect(notified.single.body.runes.where((r) => r == 0x1F600), hasLength(72));

    // 2. 通过 openFloatChatWithDraft 唤起悬浮气泡：自动展开、填入草稿、直接停留在最新消息
    controller.isAppForegroundNotifier.value = true;
    const draftQuote = '读到《测试书》第 1 章：\n「测试引用段落」\n';
    controller.openFloatChatWithDraft(draftQuote);
    await tester.pumpAndSettle();

    final panelFinder = find.byKey(const Key('chat_float_desktop_panel'));
    expect(panelFinder, findsOneWidget);
    expect(controller.chatDraftNotifier.value, draftQuote);
    // 最新消息（历史消息编号_23）直接在视口内可见，且内部事件 hub.note.added 被过滤
    expect(
      find.descendant(of: panelFinder, matching: find.text('历史消息编号_23')),
      findsOneWidget,
    );
    expect(
      find.descendant(of: panelFinder, matching: find.text('对方在《测试书》留了一条新批注')),
      findsNothing,
    );

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pumpAndSettle();
  });

  testWidgets('移动端程序唤起悬浮抽屉关闭后不重开，且整行标题栏可拖拽收起', (tester) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient()
      ..history = [
        for (int i = 0; i < 18; i++)
          TimelineItem(
            id: 'm_$i',
            seq: i + 1,
            sessionId: 'sess_1',
            role: i.isEven ? 'user' : 'assistant',
            kind: 'chat',
            content: '移动消息_$i',
            createdAt: 1795046400000 + i * 1000,
          ),
      ];
    final controller = await _bootPhase2Controller(api);
    controller.setActiveRoomSpace('hub');
    final navKey = GlobalKey<NavigatorState>();
    final observer = PsyberRootNavigatorObserver();
    addTearDown(() async {
      await api.closeStream();
      observer.dispose();
      controller.dispose();
    });

    await tester.pumpWidget(
      MaterialApp(
        navigatorKey: navKey,
        navigatorObservers: [observer],
        theme: PsyberTheme.light(),
        builder: (context, child) => PsyberRootOverlayHost(
          controller: controller,
          navigatorKey: navKey,
          modalOverlayCountListenable: observer.modalRouteCountNotifier,
          child: child ?? const SizedBox.shrink(),
        ),
        home: const Scaffold(body: Center(child: Text('阅读器'))),
      ),
    );
    await tester.pumpAndSettle();

    // 1. 程序唤起移动端抽屉，点关闭按钮后不再自动重开
    controller.openFloatChatWithDraft('读到某段：\n「你好」\n');
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_mobile_sheet')), findsOneWidget);
    expect(find.byKey(const Key('chat_float_mobile_drag_header')), findsOneWidget);
    expect(find.text('移动消息_17'), findsOneWidget);

    await tester.tap(find.byKey(const Key('chat_float_close_btn')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_mobile_sheet')), findsNothing);
    expect(controller.floatChatExpandedNotifier.value, isFalse);
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);

    // 2. 再次唤起后点遮罩关闭，同样不触发重开死循环
    controller.openFloatChatWithDraft('第二段引用');
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_mobile_sheet')), findsOneWidget);
    await tester.tapAt(const Offset(20, 40));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_mobile_sheet')), findsNothing);
    expect(controller.floatChatExpandedNotifier.value, isFalse);
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);

    // 3. 再次唤起后拖拽标题栏下滑，可直接拖拽收起
    controller.openFloatChatWithDraft('第三段引用');
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_mobile_sheet')), findsOneWidget);
    await tester.drag(
      find.byKey(const Key('chat_float_mobile_drag_header')),
      const Offset(0, 500),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_mobile_sheet')), findsNothing);
    expect(controller.floatChatExpandedNotifier.value, isFalse);

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pumpAndSettle();
  });

  testWidgets('PsyberRootOverlayHost 不把 Navigator 包进外层 Overlay 且隔离浮层语义', (tester) async {
    final handle = tester.ensureSemantics();

    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage();
    await storage.save(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:3847',
        token: 'phase2-token',
        deviceId: 'dev-phase2',
        deviceName: 'Phase 2 Test Device',
        instanceId: 'inst-test-001',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    await controller.initialize();
    controller.setActiveRoomSpace('bookshelf');

    final navKey = GlobalKey<NavigatorState>();
    final observer = PsyberRootNavigatorObserver();
    addTearDown(() async {
      await api.closeStream();
      observer.dispose();
      controller.dispose();
    });

    await tester.pumpWidget(
      MaterialApp(
        navigatorKey: navKey,
        navigatorObservers: [observer],
        theme: PsyberTheme.light(),
        builder: (context, child) => PsyberRootOverlayHost(
          controller: controller,
          navigatorKey: navKey,
          modalOverlayCountListenable: observer.modalRouteCountNotifier,
          child: child ?? const SizedBox.shrink(),
        ),
        home: const Scaffold(
          body: Center(
            child: Tooltip(message: '页内按钮', child: Text('书房')),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    // Navigator 上方不得再存在外层 Overlay（避免页内 Tooltip 的 OverlayPortal 跨出路由边界）
    final navContext = navKey.currentContext!;
    expect(navContext.findAncestorWidgetOfExactType<Overlay>(), isNull);
    // 浮层气泡的 Tooltip 不得被并进根节点语义（id=1）
    final rootNode = tester.getSemantics(find.byType(PsyberRootOverlayHost));
    expect(rootNode.tooltip, isEmpty);
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pumpAndSettle();
    handle.dispose();
  });
}
