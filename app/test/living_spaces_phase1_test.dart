import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/hub/book_reader_page.dart';
import 'package:psyber_app/features/hub/hub_models.dart';
import 'package:psyber_app/features/hub/shelf_detail_page.dart';
import 'package:psyber_app/features/shell/room_shell.dart';
import 'package:psyber_app/features/space/space_models.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart' show FakePsyberApiClient;

class _RecordingLivingSpaceApiClient extends FakePsyberApiClient {
  final List<({String itemId, Map<String, Object?> patch})> participantPatches =
      <({String itemId, Map<String, Object?> patch})>[];
  int myDrawerNotesCalls = 0;
  int residentDrawerCalls = 0;

  @override
  Future<HubParticipantRecord> updateHubUserParticipant(
    ConnectionProfile profile,
    String itemId,
    Map<String, Object?> patch,
  ) async {
    participantPatches.add((
      itemId: itemId,
      patch: Map<String, Object?>.from(patch),
    ));
    return super.updateHubUserParticipant(profile, itemId, patch);
  }

  @override
  Future<List<UserDrawerNoteSummary>> listMyDrawerNotes(
    ConnectionProfile profile, {
    String? kind,
    String? query,
  }) {
    myDrawerNotesCalls += 1;
    return super.listMyDrawerNotes(profile, kind: kind, query: query);
  }

  @override
  Future<List<ResidentDrawerEntrySummary>> listResidentDrawer(
    ConnectionProfile profile,
  ) {
    residentDrawerCalls += 1;
    return super.listResidentDrawer(profile);
  }
}

void main() {
  test('SpaceUnseenSummary 与 decodeScreenProgress 解析 Spec 12 Phase 1 字段', () {
    final unseen = SpaceUnseenSummary.fromJson(const <String, dynamic>{
      'deskCount': 2,
      'hubCount': 6,
      'bookUnseen': 1,
      'musicUnseen': 2,
      'screenUnseen': 3,
      'deskPaths': <String>['a.md', 'b.md'],
      'hubItemIds': <String>['b1', 'm1', 'm2', 's1', 's2', 's3'],
    });
    expect(unseen.deskCount, 2);
    expect(unseen.hubCount, 6);
    expect(unseen.bookUnseen, 1);
    expect(unseen.musicUnseen, 2);
    expect(unseen.screenUnseen, 3);

    final decoded = decodeScreenProgress(2 * 1000000 + 7 * 10000 + 320);
    expect(decoded.season, 2);
    expect(decoded.episode, 7);
    expect(decoded.sec, 320);

    final withLabelPct = HubItemSummary(
      item: const HubItemRecord(
        id: 'b_pct',
        kind: 'book',
        title: '按字数进度',
        bookHasContent: true,
        chapterCount: 10,
      ),
      userParticipant: HubParticipantRecord(
        itemId: 'b_pct',
        actor: 'user',
        status: 'doing',
        progressValue: encodeBookProgress(2, 1),
        progressLabel: '第 2 / 10 章 · 15%',
      ),
    );
    expect(estimateBookProgressFraction(withLabelPct), closeTo(0.15, 0.0001));

    final fallbackChapter = HubItemSummary(
      item: const HubItemRecord(
        id: 'b_ch',
        kind: 'book',
        title: '章节兜底进度',
        bookHasContent: true,
        chapterCount: 10,
      ),
      userParticipant: HubParticipantRecord(
        itemId: 'b_ch',
        actor: 'user',
        status: 'doing',
        progressValue: encodeBookProgress(2, 1),
      ),
    );
    expect(estimateBookProgressFraction(fallbackChapter), closeTo(0.10, 0.0001));
  });

  testWidgets(
    'Spec 12 Phase 1：五空间独立未看角标、书架直进阅读器与阅读器内手账闭环、最近活动直进在读书与影院 +1 集',
    (tester) async {
      tester.view.physicalSize = const Size(1280, 860);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = _RecordingLivingSpaceApiClient();
      api.spaceUnseen = const SpaceUnseenSummary(
        deskCount: 1,
        hubCount: 6,
        bookUnseen: 2,
        musicUnseen: 3,
        screenUnseen: 1,
        deskPaths: <String>['todo.md'],
        hubItemIds: <String>['book_recent', 'book_old', 'm1', 'm2', 'm3', 'drama_1'],
      );
      api.deskOverview = const DeskOverview(unseenCount: 1);
      api.drawerRequests = const DrawerRequestsBundle(
        incoming: <DrawerAccessRequestItem>[
          DrawerAccessRequestItem(
            id: 'req_1',
            requester: 'resident',
            targetOwner: 'user',
            targetId: 'secret.md',
            targetTitle: '私密小记',
            reason: '好奇想看',
            status: 'pending',
            replyNote: '',
            createdAt: 1000,
          ),
        ],
      );

      final bookWant = const HubItemSummary(
        item: HubItemRecord(
          id: 'book_want',
          kind: 'book',
          title: '想读的书',
          bookHasContent: true,
          bookFormat: 'epub',
          chapterCount: 5,
          updatedAt: 9000,
        ),
        userParticipant: HubParticipantRecord(
          itemId: 'book_want',
          actor: 'user',
          status: 'want',
          updatedAt: 9000,
        ),
      );
      final bookRecent = HubItemSummary(
        item: const HubItemRecord(
          id: 'book_recent',
          kind: 'book',
          title: '最近在读电子书',
          creator: '测试作者',
          bookHasContent: true,
          bookFormat: 'epub',
          chapterCount: 10,
          updatedAt: 5000,
        ),
        userParticipant: HubParticipantRecord(
          itemId: 'book_recent',
          actor: 'user',
          status: 'doing',
          progressValue: encodeBookProgress(2, 1),
          progressLabel: '第 2 / 10 章 · 15%',
          updatedAt: 8000,
        ),
      );
      const bookResidentOnly = HubItemSummary(
        item: HubItemRecord(
          id: 'book_resident_only',
          kind: 'book',
          title: '仅居民在读的书',
          bookHasContent: true,
          bookFormat: 'epub',
          chapterCount: 8,
          updatedAt: 8500,
        ),
        userParticipant: HubParticipantRecord(
          itemId: 'book_resident_only',
          actor: 'user',
          status: 'want',
          updatedAt: 8500,
        ),
        residentParticipant: HubParticipantRecord(
          itemId: 'book_resident_only',
          actor: 'resident',
          status: 'doing',
          updatedAt: 8500,
        ),
      );
      const bookPaper = HubItemSummary(
        item: HubItemRecord(
          id: 'book_paper',
          kind: 'book',
          title: '纯纸质书手账',
          bookHasContent: false,
          updatedAt: 7000,
        ),
        userParticipant: HubParticipantRecord(
          itemId: 'book_paper',
          actor: 'user',
          status: 'doing',
          updatedAt: 7500,
        ),
      );
      const dramaItem = HubItemSummary(
        item: HubItemRecord(
          id: 'drama_1',
          kind: 'screen',
          title: '漫长的季节',
          mediaType: 'tv',
          episodes: 12,
          updatedAt: 6000,
        ),
        userParticipant: HubParticipantRecord(
          itemId: 'drama_1',
          actor: 'user',
          status: 'doing',
          progressValue: 1 * 1000000 + 4 * 10000,
          progressLabel: 'S1E04',
          updatedAt: 6000,
        ),
      );

      api.hubItems = <HubItemSummary>[
        bookWant,
        bookRecent,
        bookResidentOnly,
        bookPaper,
        dramaItem,
      ];
      api.hubDetails = <String, HubItemDetail>{
        'book_recent': HubItemDetail(
          item: bookRecent.item,
          userParticipant: bookRecent.userParticipant,
        ),
        'book_paper': HubItemDetail(
          item: bookPaper.item,
          userParticipant: bookPaper.userParticipant,
        ),
        'drama_1': HubItemDetail(
          item: dramaItem.item,
          userParticipant: dramaItem.userParticipant,
        ),
      };
      api.hubBookTocs['book_recent'] = const HubBookTocView(
        itemId: 'book_recent',
        title: '最近在读电子书',
        format: 'epub',
        hasContent: true,
        chapterCount: 10,
        chapters: <HubBookChapterSummary>[
          HubBookChapterSummary(chapterIndex: 1, title: '第一章', charCount: 100, paraCount: 2),
          HubBookChapterSummary(chapterIndex: 2, title: '第二章 续读定位', charCount: 120, paraCount: 3),
        ],
      );
      api.hubBookChapters['book_recent'] = <int, HubBookChapterDetail>{
        2: const HubBookChapterDetail(
          itemId: 'book_recent',
          chapterIndex: 2,
          title: '第二章 续读定位',
          totalChapters: 10,
          paragraphs: <String>['第一段引子。', '第二段续读正文。', '第三段收尾。'],
        ),
      };

      final storage = MemorySessionStorage();
      await storage.save(
        const ConnectionProfile(
          baseUrl: 'http://127.0.0.1:3847',
          token: 'tok-living',
          deviceId: 'dev-1',
          deviceName: 'Mac',
          instanceId: 'inst-test-001',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });
      await controller.initialize();

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: RoomShell(controller: controller),
        ),
      );
      await tester.pumpAndSettle();

      // 1. 左侧栏 5 个一级空间与聚合/分品类角标正确显示
      // 书桌角标 = deskCount(1) + pendingDrawerRequest(1) = 2
      expect(
        find.descendant(
          of: find.byKey(const Key('open_desk_entry')),
          matching: find.text('2'),
        ),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: find.byKey(const Key('open_bookshelf_entry')),
          matching: find.text('2'),
        ),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: find.byKey(const Key('open_turntable_entry')),
          matching: find.text('3'),
        ),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: find.byKey(const Key('open_cinema_entry')),
          matching: find.text('1'),
        ),
        findsOneWidget,
      );

      // 2. 右上角「最近活动」Popover 展示「最近在读」（仅含用户在读且可读电子书，过滤纯纸质书与仅居民在读书），点击直进阅读器第 2 章
      await tester.tap(find.byKey(const Key('right_drawer_button')));
      await tester.pumpAndSettle();
      expect(find.text('最近活动'), findsOneWidget);
      expect(find.byKey(const Key('recent_reading_section')), findsOneWidget);
      expect(find.byKey(const Key('recent_reading_book_book_recent')), findsOneWidget);
      expect(find.byKey(const Key('recent_reading_book_book_paper')), findsNothing);
      expect(find.byKey(const Key('recent_reading_book_book_resident_only')), findsNothing);

      await tester.tap(find.byKey(const Key('recent_reading_book_book_recent')));
      await tester.pumpAndSettle();
      expect(find.byType(BookReaderPage), findsOneWidget);
      expect(find.textContaining('第二段续读正文'), findsOneWidget);

      // 3. 阅读器顶栏点击「书籍手账与批注」直达 ShelfDetailPage，点「继续阅读」应复用原阅读器而非套娃压栈
      await tester.tap(find.byKey(const Key('reader_book_detail_button')));
      await tester.pumpAndSettle();
      expect(find.byType(ShelfDetailPage), findsOneWidget);
      await tester.tap(find.byKey(const Key('hub_book_open_reader_button')));
      await tester.pumpAndSettle();
      expect(find.byType(ShelfDetailPage), findsNothing);
      expect(find.byType(BookReaderPage), findsOneWidget);
      Navigator.of(tester.element(find.byType(BookReaderPage))).pop();
      await tester.pumpAndSettle();
      expect(find.byType(BookReaderPage), findsNothing);

      // 4. 切到「书架」：在读书自动置顶、带进度条；点纸质书进详情；点电子书右侧手账图标进详情
      await tester.tap(find.byKey(const Key('open_bookshelf_entry')));
      await tester.pumpAndSettle();
      final recentY = tester.getTopLeft(find.byKey(const Key('hub_item_card_book_recent'))).dy;
      final wantY = tester.getTopLeft(find.byKey(const Key('hub_item_card_book_want'))).dy;
      expect(recentY, lessThan(wantY));
      expect(find.byKey(const Key('hub_book_progress_book_recent')), findsOneWidget);

      await tester.tap(find.byKey(const Key('hub_book_detail_book_recent')));
      await tester.pumpAndSettle();
      expect(find.byType(ShelfDetailPage), findsOneWidget);
      await tester.tap(find.byKey(const Key('shelf_detail_back_button')));
      await tester.pumpAndSettle();

      // 点纯纸质书主体直接进详情页（不进阅读器）
      await tester.tap(find.byKey(const Key('hub_item_card_book_paper')));
      await tester.pumpAndSettle();
      expect(find.byType(ShelfDetailPage), findsOneWidget);
      expect(find.byType(BookReaderPage), findsNothing);
      await tester.tap(find.byKey(const Key('shelf_detail_back_button')));
      await tester.pumpAndSettle();

      // 5. 切到「影院」：在看剧集点击 +1 集，提交 season=1, episode=5
      await tester.tap(find.byKey(const Key('open_cinema_entry')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('hub_screen_next_ep_drama_1')));
      await tester.pumpAndSettle();
      final dramaPatches =
          api.participantPatches.where((p) => p.itemId == 'drama_1').toList();
      expect(dramaPatches.length, 1);
      expect(dramaPatches.first.patch['season'], 1);
      expect(dramaPatches.first.patch['episode'], 5);

      // 6. 切到「书桌」：myOnly / residentOnly 双抽屉实例各自按范围加载，不重复双倍请求
      await tester.tap(find.byKey(const Key('open_desk_entry')));
      await tester.pumpAndSettle();
      expect(api.myDrawerNotesCalls, 1);
      expect(api.residentDrawerCalls, 1);
    },
  );
}
