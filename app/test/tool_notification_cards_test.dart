import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/media/desktop_media.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/network/api_client.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/activities/cinema_character_proposals.dart';
import 'package:psyber_app/features/chat/widgets/tool_notification_cards.dart';
import 'package:psyber_app/features/hub/hub_models.dart';
import 'package:psyber_app/features/space/space_models.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart';

class _RecordingWatchInviteApiClient extends FakePsyberApiClient {
  String? lastResolveItemId;
  String? lastResolvePath;
  String? lastResolveEpisodePath;
  bool failStartCinema = false;

  @override
  Future<HubOpenListPlayback> resolveHubOpenListPlayback(
    ConnectionProfile profile, {
    String? itemId,
    String? path,
    bool? isDir,
    String? episodePath,
    int? season,
    int? episode,
    bool? recordLastFile,
  }) async {
    lastResolveItemId = itemId;
    lastResolvePath = path;
    lastResolveEpisodePath = episodePath;
    return super.resolveHubOpenListPlayback(
      profile,
      itemId: itemId,
      path: path,
      isDir: isDir,
      episodePath: episodePath,
      season: season,
      episode: episode,
      recordLastFile: recordLastFile,
    );
  }

  @override
  Future<CinemaStartResult> startCinemaActivity(
    ConnectionProfile profile, {
    String? title,
    String mode = 'together',
  }) async {
    if (failStartCinema) {
      throw const ApiException(
        statusCode: 500,
        code: 'CINEMA_FAILED',
        message: '伴看服务暂不可用',
      );
    }
    return super.startCinemaActivity(profile, title: title, mode: mode);
  }
}

void main() {
  group('TimelineItem 通知卡片字段解析', () {
    test('解析 drawerRequests / scheduleCards / cinemaProposals 并在撤回时清空', () {
      final raw = <String, dynamic>{
        'id': 'ev_1',
        'seq': 10,
        'sessionId': 'sess_1',
        'role': 'assistant',
        'kind': 'chat',
        'content': '已处理',
        'createdAt': 1766800000000,
        'drawerRequests': [
          {
            'id': 'dreq_1',
            'requester': 'resident',
            'targetOwner': 'user',
            'targetId': 'note_1',
            'targetTitle': '年末计划',
            'reason': '想看看你写了什么',
            'status': 'pending',
            'replyNote': '',
            'createdAt': 1766800000000,
          },
        ],
        'scheduleCards': [
          {
            'kind': 'add_alarm',
            'alarmId': 'alm_1',
            'atText': '2026-12-27 21:00',
            'mode': 'solitude',
            'note': '半小时后安静看会书',
            'updatedAt': 1766800000000,
          },
        ],
        'cinemaProposals': [
          {
            'id': 'prop_1',
            'kind': 'create',
            'drama': '繁花',
            'name': '玲子',
            'aliases': '',
            'visualTraits': '短发',
            'currentOutfit': '',
            'speechRelations': '',
            'createdAt': 1766800000000,
          },
        ],
        'watchInvites': [
          {
            'id': 'winv_1',
            'itemId': 'hub_1',
            'title': '花样年华',
            'year': 2000,
            'mediaType': 'movie',
            'creator': '王家卫',
            'note': '今晚一起看？',
            'watchSource': {
              'kind': 'openlist',
              'openlistPath': '/电影/花样年华.mkv',
              'openlistIsDir': false,
            },
            'createdAt': 1766800000000,
          },
        ],
      };

      final parsed = TimelineItem.fromJson(raw);
      expect(parsed.drawerRequests, hasLength(1));
      expect(parsed.drawerRequests.first.id, 'dreq_1');
      expect(parsed.drawerRequests.first.targetTitle, '年末计划');

      expect(parsed.scheduleCards, hasLength(1));
      expect(parsed.scheduleCards.first.isAddAlarm, isTrue);
      expect(parsed.scheduleCards.first.isSolitude, isTrue);

      expect(parsed.cinemaProposals, hasLength(1));
      expect(parsed.cinemaProposals.first.name, '玲子');

      expect(parsed.watchInvites, hasLength(1));
      expect(parsed.watchInvites.first.title, '花样年华');
      expect(parsed.watchInvites.first.isOpenList, isTrue);
      expect(parsed.watchInvites.first.watchSource?.badgeLabel, 'IINA · OpenList');

      final retracted = TimelineItem.fromJson(<String, dynamic>{
        ...raw,
        'retracted': true,
      });
      expect(retracted.drawerRequests, isEmpty);
      expect(retracted.scheduleCards, isEmpty);
      expect(retracted.cinemaProposals, isEmpty);
      expect(retracted.watchInvites, isEmpty);
    });
  });

  group('聊天内嵌三类工具通知卡片渲染', () {
    Future<AppController> createController(WidgetTester tester) async {
      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage();
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });
      return controller;
    }

    testWidgets('ChatDrawerRequestCard 展示待回应三态按钮，婉拒卡不展示操作按钮',
        (tester) async {
      final controller = await createController(tester);

      const pendingReq = DrawerAccessRequestItem(
        id: 'dreq_in_1',
        requester: 'resident',
        targetOwner: 'user',
        targetId: 'note_1',
        targetTitle: '旅行清单',
        reason: '想参考一下路线',
        status: 'pending',
        replyNote: '',
        createdAt: 1766800000000,
      );

      const declinedReq = DrawerAccessRequestItem(
        id: 'dreq_out_1',
        requester: 'user',
        targetOwner: 'resident',
        targetId: 'note_2',
        targetTitle: '未完草稿',
        reason: '想看看',
        status: 'declined',
        replyNote: '这篇还没写完呢',
        createdAt: 1766800000000,
      );

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: Column(
              children: [
                ChatDrawerRequestCard(
                  request: pendingReq,
                  controller: controller,
                ),
                ChatDrawerRequestCard(
                  request: declinedReq,
                  controller: controller,
                ),
              ],
            ),
          ),
        ),
      );

      expect(find.byKey(const Key('drawer_req_approve_dreq_in_1')), findsOneWidget);
      expect(find.byKey(const Key('drawer_req_move_dreq_in_1')), findsOneWidget);
      expect(find.byKey(const Key('drawer_req_decline_dreq_in_1')), findsOneWidget);
      expect(find.text('《旅行清单》'), findsOneWidget);

      expect(find.text('《未完草稿》'), findsOneWidget);
      expect(find.text('这篇还没写完呢'), findsOneWidget);
      expect(find.byKey(const Key('drawer_req_approve_dreq_out_1')), findsNothing);
    });

    testWidgets('ChatScheduleCard 渲染临时闹钟与作息更新摘要', (tester) async {
      final controller = await createController(tester);

      const alarmCard = ScheduleCardItem(
        kind: 'add_alarm',
        alarmId: 'alm_1',
        atText: '2026-12-27 21:00',
        mode: 'solitude',
        note: '提醒自己休息',
        updatedAt: 1766800000000,
      );

      const scheduleCard = ScheduleCardItem(
        kind: 'update_schedule',
        why: '调整为每晚九点半问候',
        summaryLines: ['每天定点：21:30 睡前问候', '勿扰时段：00:30–08:00 夜间休息'],
        dailyCount: 1,
        dndCount: 1,
        updatedAt: 1766800001000,
      );

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: Column(
              children: [
                ChatScheduleCard(card: alarmCard, controller: controller),
                ChatScheduleCard(card: scheduleCard, controller: controller),
              ],
            ),
          ),
        ),
      );

      expect(find.text('2026-12-27 21:00'), findsOneWidget);
      expect(find.text('提醒自己休息'), findsOneWidget);
      expect(find.text('独处'), findsOneWidget);
      expect(find.text('调整为每晚九点半问候'), findsOneWidget);
      expect(find.text('定点 1'), findsOneWidget);
      expect(find.text('勿扰 1'), findsOneWidget);
    });

    testWidgets('ChatCinemaProposalCard 在待确认时复用 CinemaProposalCard，处理后收敛为只读摘要',
        (tester) async {
      final controller = await createController(tester);

      const proposal = CinemaCharacterProposal(
        id: 'prop_live_1',
        kind: 'rename',
        drama: '繁花',
        oldName: '阿宝',
        name: '宝总',
        createdAt: 1766800000000,
      );
      controller.cinemaProposalsNotifier.value = const [proposal];

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: ChatCinemaProposalCard(
              proposal: proposal,
              controller: controller,
            ),
          ),
        ),
      );

      expect(find.byKey(const Key('chat_cinema_proposal_live_prop_live_1')), findsOneWidget);
      expect(find.byType(CinemaProposalCard), findsOneWidget);

      // 模拟提案已处理并从待确认队列移除
      controller.cinemaProposalsNotifier.value = const [];
      await tester.pump();

      expect(find.byKey(const Key('chat_cinema_proposal_resolved_prop_live_1')), findsOneWidget);
      expect(find.text('角色改名 · 阿宝 → 宝总'), findsOneWidget);
      expect(find.text('已处理'), findsOneWidget);
    });

    testWidgets('ChatDrawerRequestCard 在外部状态变更后自动更新并隐藏操作按钮',
        (tester) async {
      final controller = await createController(tester);

      const pendingReq = DrawerAccessRequestItem(
        id: 'dreq_sync_1',
        requester: 'resident',
        targetOwner: 'user',
        targetId: 'note_sync',
        targetTitle: '周记',
        reason: '想看看',
        status: 'pending',
        replyNote: '',
        createdAt: 1766800000000,
      );
      const approvedReq = DrawerAccessRequestItem(
        id: 'dreq_sync_1',
        requester: 'resident',
        targetOwner: 'user',
        targetId: 'note_sync',
        targetTitle: '周记',
        reason: '想看看',
        status: 'approved_once',
        replyNote: '',
        createdAt: 1766800000000,
      );

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: ChatDrawerRequestCard(
              request: pendingReq,
              controller: controller,
            ),
          ),
        ),
      );
      expect(find.byKey(const Key('drawer_req_approve_dreq_sync_1')), findsOneWidget);
      expect(find.text('等待回应'), findsOneWidget);

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: ChatDrawerRequestCard(
              request: approvedReq,
              controller: controller,
            ),
          ),
        ),
      );
      expect(find.byKey(const Key('drawer_req_approve_dreq_sync_1')), findsNothing);
      expect(find.text('已给看这一次'), findsOneWidget);
    });

    testWidgets('ChatScheduleCard 同毫秒多条作息更新卡 Key 不冲突', (tester) async {
      final controller = await createController(tester);

      const cardA = ScheduleCardItem(
        kind: 'update_schedule',
        why: '第一次更新',
        updatedAt: 1766800001000,
      );
      const cardB = ScheduleCardItem(
        kind: 'update_schedule',
        why: '第二次更新',
        updatedAt: 1766800001000,
      );

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: Column(
              children: [
                ChatScheduleCard(card: cardA, controller: controller, itemIndex: 0),
                ChatScheduleCard(card: cardB, controller: controller, itemIndex: 1),
              ],
            ),
          ),
        ),
      );
      expect(
        find.byKey(const Key('chat_schedule_card_update_schedule_1766800001000_0')),
        findsOneWidget,
      );
      expect(
        find.byKey(const Key('chat_schedule_card_update_schedule_1766800001000_1')),
        findsOneWidget,
      );
    });

    testWidgets('ChatCinemaProposalCard 伴看激活且提案尚未加载完成时显示同步中',
        (tester) async {
      final controller = await createController(tester);

      const proposal = CinemaCharacterProposal(
        id: 'prop_cold_1',
        kind: 'create',
        drama: '繁花',
        name: '玲子',
        createdAt: 1766800000000,
      );
      controller.activeActivityNotifier.value = const ActivitySessionView(
        id: 'act_1',
        slug: 'cinema',
        title: '一起看',
        topicHint: '',
        status: 'active',
        startedAt: 1766800000000,
        lastHeartbeatAt: 1766800000000,
      );
      controller.cinemaProposalsLoadedNotifier.value = false;
      controller.cinemaProposalsNotifier.value = const [];

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: ChatCinemaProposalCard(
              proposal: proposal,
              controller: controller,
            ),
          ),
        ),
      );
      expect(find.byKey(const Key('chat_cinema_proposal_syncing_prop_cold_1')), findsOneWidget);
      expect(find.text('同步中'), findsOneWidget);

      controller.cinemaProposalsLoadedNotifier.value = true;
      await tester.pump();
      expect(find.byKey(const Key('chat_cinema_proposal_resolved_prop_cold_1')), findsOneWidget);
      expect(find.text('已处理'), findsOneWidget);
    });

    testWidgets('ChatWatchInviteCard 根据是否附带 OpenList 片源展示对应徽标与按钮', (tester) async {
      final controller = await createController(tester);

      const openlistInvite = WatchInviteCardItem(
        id: 'winv_ol_1',
        itemId: 'hub_1',
        title: '花样年华',
        year: 2000,
        mediaType: 'movie',
        creator: '王家卫',
        note: '今晚一起重温？',
        watchSource: WatchInviteSource(
          kind: 'openlist',
          openlistPath: '/电影/花样年华.mkv',
        ),
        createdAt: 1766800000000,
      );

      const plainInvite = WatchInviteCardItem(
        id: 'winv_plain_1',
        title: '重庆森林',
        note: '先开一起看模式聊两句',
        createdAt: 1766800001000,
      );

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: Column(
              children: [
                ChatWatchInviteCard(
                  invite: openlistInvite,
                  controller: controller,
                ),
                ChatWatchInviteCard(
                  invite: plainInvite,
                  controller: controller,
                ),
              ],
            ),
          ),
        ),
      );

      expect(find.byKey(const Key('chat_watch_invite_card_winv_ol_1')), findsOneWidget);
      expect(find.text('《花样年华》'), findsOneWidget);
      expect(find.text('IINA · OpenList'), findsOneWidget);
      expect(find.text('IINA 一起看'), findsOneWidget);
      expect(find.byKey(const Key('watch_invite_play_only_winv_ol_1')), findsOneWidget);

      expect(find.byKey(const Key('chat_watch_invite_card_winv_plain_1')), findsOneWidget);
      expect(find.text('《重庆森林》'), findsOneWidget);
      expect(find.text('一起看'), findsOneWidget);
      expect(find.byKey(const Key('watch_invite_play_only_winv_plain_1')), findsNothing);
    });

    testWidgets('ChatWatchInviteCard 不传旧 openlistLastFile、如实反馈伴看失败并在切卡时清空反馈', (tester) async {
      debugDefaultTargetPlatformOverride = TargetPlatform.macOS;
      DesktopMediaBridge.openIinaUrlOverride = (_) async =>
          const OpenAppResult(ok: true, appName: 'IINA');
      addTearDown(() {
        debugDefaultTargetPlatformOverride = null;
        DesktopMediaBridge.openIinaUrlOverride = null;
        DesktopMediaBridge.openExternalUrlOverride = null;
      });

      final api = _RecordingWatchInviteApiClient();
      api.failStartCinema = true;
      final storage = MemorySessionStorage();
      await storage.save(
        const ConnectionProfile(
          baseUrl: 'http://127.0.0.1:3721',
          token: 'tok-test',
          instanceId: 'inst-test',
          deviceId: 'dev-test',
          deviceName: 'Test Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      await controller.initialize();
      addTearDown(controller.dispose);

      const invite1 = WatchInviteCardItem(
        id: 'winv_stale_1',
        itemId: 'hub_tv_1',
        title: '繁花',
        watchSource: WatchInviteSource(
          kind: 'openlist',
          openlistPath: '/剧集/繁花',
          openlistIsDir: true,
          openlistLastFile: '/剧集/繁花/S01E01.mkv',
        ),
        createdAt: 1766800000000,
      );
      const invite2 = WatchInviteCardItem(
        id: 'winv_stale_2',
        itemId: 'hub_tv_2',
        title: '漫长的季节',
        watchSource: WatchInviteSource(
          kind: 'openlist',
          openlistPath: '/剧集/漫长的季节',
          openlistIsDir: true,
        ),
        createdAt: 1766800001000,
      );

      final inviteNotifier = ValueNotifier<WatchInviteCardItem>(invite1);
      addTearDown(inviteNotifier.dispose);

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: ValueListenableBuilder<WatchInviteCardItem>(
              valueListenable: inviteNotifier,
              builder: (_, inv, __) => ChatWatchInviteCard(
                invite: inv,
                controller: controller,
              ),
            ),
          ),
        ),
      );

      await tester.tap(find.byKey(const Key('watch_invite_together_winv_stale_1')));
      await tester.pumpAndSettle();

      // 已关联 itemId 时不能把卡片上的陈旧 openlistLastFile 快照传给服务端
      expect(api.lastResolveItemId, 'hub_tv_1');
      expect(api.lastResolveEpisodePath, isNull);
      // 伴看启动失败时不得误报「已在 IINA 打开并开启一起看」
      expect(find.textContaining('但未能开启一起看'), findsOneWidget);
      expect(find.text('已在 IINA 打开并开启一起看'), findsNothing);

      // 切到另一张卡片时（模拟消息版本切换 / 复用 State），旧反馈必须清空
      inviteNotifier.value = invite2;
      await tester.pumpAndSettle();
      expect(find.textContaining('但未能开启一起看'), findsNothing);

      // 非 macOS 且带备用 url 回退时，不应误报「已在 IINA 打开」
      debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
      DesktopMediaBridge.openExternalUrlOverride = (_) async => true;
      api.failStartCinema = false;
      const fallbackInvite = WatchInviteCardItem(
        id: 'winv_fb_1',
        itemId: 'hub_1',
        title: '花样年华',
        watchSource: WatchInviteSource(
          kind: 'openlist',
          openlistPath: '/电影/花样年华.mkv',
          url: 'https://example.com/watch',
        ),
      );
      inviteNotifier.value = fallbackInvite;
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('watch_invite_together_winv_fb_1')));
      await tester.pumpAndSettle();
      expect(find.textContaining('已在 IINA 打开'), findsNothing);
      expect(find.textContaining('https://example.com/watch'), findsOneWidget);
    });
  });
}
