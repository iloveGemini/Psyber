import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/chat/widgets/desk_card.dart';
import 'package:psyber_app/features/hub/book_reader_page.dart';
import 'package:psyber_app/features/hub/hub_models.dart';
import 'package:psyber_app/features/hub/shelf_detail_page.dart';
import 'package:psyber_app/features/space/desk_page.dart';
import 'package:psyber_app/features/space/drawer_page.dart';
import 'package:psyber_app/features/space/space_models.dart';
import 'package:psyber_app/features/space/space_widgets.dart';
import 'package:psyber_app/shared/rich_message_text.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart' show FakePsyberApiClient;

const ConnectionProfile _testProfile = ConnectionProfile(
  baseUrl: 'http://127.0.0.1:3721',
  token: 'tok-test',
  deviceId: 'dev-test',
  deviceName: 'TestMac',
  instanceId: 'inst-test',
);

void main() {
  testWidgets('1. RichMessageText 正文直接渲染 media:<hash> 图文混排并支持去重提取', (tester) async {
    final hash1 = 'a' * 64;
    final hash2 = 'b' * 64;
    final markdown = '第一段睡前故事\n![小猪插画](media:$hash1)\n中段文字\n[image:media:$hash2|涂鸦本]\n晚安';

    expect(extractInlineMediaHashes(markdown), <String>{hash1, hash2});

    // 无 mediaProfile 时优雅降级为本地插画占位卡
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: SingleChildScrollView(
            child: RichMessageText(text: markdown),
          ),
        ),
      ),
    );
    expect(find.byKey(Key('rich_media_placeholder_$hash1')), findsOneWidget);
    expect(find.byKey(Key('rich_media_placeholder_$hash2')), findsOneWidget);
    expect(find.text('小猪插画'), findsOneWidget);
    expect(find.text('涂鸦本'), findsOneWidget);

    // 传入 mediaProfile 时渲染内联插画卡
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: SingleChildScrollView(
            child: RichMessageText(text: markdown, mediaProfile: _testProfile),
          ),
        ),
      ),
    );
    expect(find.byKey(Key('rich_media_image_$hash1')), findsOneWidget);
    expect(find.byKey(Key('rich_media_image_$hash2')), findsOneWidget);
    expect(find.text('小猪插画'), findsOneWidget);
    expect(find.text('涂鸦本'), findsOneWidget);
  });

  testWidgets('2. 书架/影院两层批注分组接茬 + 阅读器读过章节新贴纸条轻提醒胶囊', (tester) async {
    final fakeApi = FakePsyberApiClient();
    const item = HubItemRecord(
      id: 'book-stranger',
      kind: 'book',
      title: '局外人',
      creator: '加缪',
      bookHasContent: true,
      bookTotalChars: 200,
    );
    const rootNote = HubNoteView(
      id: 'n-root',
      itemId: 'book-stranger',
      actor: 'resident',
      noteType: 'note',
      anchorOrder: 10000,
      anchorLabel: '第 1 章 · 第 1 段',
      body: '太阳太烈了。',
      createdAt: 1000,
    );
    const childReply = HubNoteView(
      id: 'n-reply',
      itemId: 'book-stranger',
      actor: 'user',
      noteType: 'note',
      anchorOrder: 10000,
      anchorLabel: '第 1 章 · 第 1 段',
      body: '简直晒到头晕。',
      replyToNoteId: 'n-root',
      createdAt: 2000,
    );

    final grouped = groupHubNotesTwoLevel(const <HubNoteView>[rootNote, childReply]);
    expect(grouped, hasLength(1));
    expect(grouped.first.root.id, 'n-root');
    expect(grouped.first.replies.map((r) => r.id).toList(), <String>['n-reply']);

    fakeApi.hubItems = const <HubItemSummary>[
      HubItemSummary(item: item, noteCount: 2),
    ];
    fakeApi.hubDetails['book-stranger'] = const HubItemDetail(
      item: item,
      notes: <HubNoteView>[rootNote, childReply],
    );
    fakeApi.hubBookTocs['book-stranger'] = const HubBookTocView(
      itemId: 'book-stranger',
      title: '局外人',
      hasContent: true,
      chapterCount: 2,
      totalChars: 200,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章', charCount: 100, paraCount: 2),
        HubBookChapterSummary(chapterIndex: 2, title: '第二章', charCount: 100, paraCount: 2),
      ],
      recentNoteHint: HubRecentNoteHint(
        noteId: 'n-root',
        anchorOrder: 10000,
        anchorLabel: '第 1 章 · 第 1 段',
        chapterIndex: 1,
        paraIndex: 0,
        isReplyToUser: false,
        inReadRange: true,
      ),
    );
    fakeApi.hubBookChapters['book-stranger'] = const <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: 'book-stranger',
        chapterIndex: 1,
        title: '第一章',
        charCount: 100,
        paraCount: 1,
        totalChapters: 2,
        paragraphs: <String>['今天，妈妈死了。'],
        notes: <HubNoteView>[rootNote, childReply],
      ),
    };

    final controller = AppController(
      api: fakeApi,
      storage: MemorySessionStorage(),
    );
    addTearDown(controller.dispose);
    controller.profileNotifier.value = _testProfile;

    // 验证 ShelfDetailPage 渲染两层纸条与「接茬」按钮并可贴回复
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: ShelfDetailPage(controller: controller, itemId: 'book-stranger'),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('太阳太烈了。'), findsOneWidget);
    expect(find.text('简直晒到头晕。'), findsOneWidget);
    expect(find.byKey(const Key('reply_note_n-root')), findsOneWidget);

    await tester.tap(find.byKey(const Key('reply_note_n-root')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('hub_note_reply_field')), '我也补一句！');
    await tester.tap(find.byKey(const Key('hub_note_reply_submit')));
    await tester.pumpAndSettle();

    expect(
      fakeApi.hubDetails['book-stranger']!.notes.any(
        (n) => n.replyToNoteId == 'n-root' && n.body == '我也补一句！',
      ),
      isTrue,
    );

    // 验证 BookReaderPage 不再展示顶部浮动胶囊，改为批注栏未读入口 + 批注红点并可忽略
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: BookReaderPage(
          controller: controller,
          itemId: 'book-stranger',
          bookTitle: '局外人',
          initialChapter: 1,
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_recent_note_hint_pill')), findsNothing);
    expect(find.byKey(const Key('reader_mobile_notes_tab_unread_dot')), findsOneWidget);
    await tester.tap(find.byKey(const Key('reader_tab_notes')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_unread_notes_banner')), findsOneWidget);
    expect(find.textContaining('新批注/接茬'), findsOneWidget);
    await tester.tap(find.byKey(const Key('reader_unread_notes_dismiss')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_unread_notes_banner')), findsNothing);
    expect(find.byKey(const Key('reader_mobile_notes_tab_unread_dot')), findsNothing);
  });

  testWidgets('3. 书桌置顶便利贴墙支持「粘一张」/「回粘一张」与 DeskCard 置顶徽章', (tester) async {
    final fakeApi = FakePsyberApiClient();
    fakeApi.deskOverview = const DeskOverview(
      items: <DeskNoteSummary>[
        DeskNoteSummary(
          path: 'sticky-from-ta.md',
          title: '地狱笑话一条',
          kind: 'note',
          author: 'resident',
          pinned: true,
          excerpt: '今天早上咖啡机罢工了。',
          createdAt: 1000,
          updatedAt: 2000,
        ),
      ],
    );
    final controller = AppController(
      api: fakeApi,
      storage: MemorySessionStorage(),
    );
    addTearDown(controller.dispose);
    controller.profileNotifier.value = _testProfile;

    // 书桌卡置顶便利贴文案
    final pinnedCard = DeskCardItem.fromJson(const <String, dynamic>{
      'path': 'sticky-from-ta.md',
      'title': '地狱笑话一条',
      'action': 'created',
      'pinned': true,
      'excerpt': '今天早上咖啡机罢工了。',
    });
    expect(pinnedCard.pinned, isTrue);
    expect(pinnedCard.actionLabel, '粘了张便利贴');

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: DeskCard(card: pinnedCard, controller: controller),
        ),
      ),
    );
    expect(find.text('粘了张便利贴 · 点开看'), findsOneWidget);

    // 书桌页展示置顶区「粘一张」与「回粘一张」按钮
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: DeskPage(controller: controller),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('desk_pin_new_sticky_btn')), findsOneWidget);
    expect(find.byKey(const Key('desk_pinned_reply_sticky-from-ta.md')), findsOneWidget);
    expect(find.text('地狱笑话一条'), findsOneWidget);
  });

  test('4. PerceptionSettings 正确解析独立可选 housePresence 开关与 door_note.opened 过滤标记', () {
    final p = PerceptionSettings.fromJson(const <String, dynamic>{
      'enabled': false,
      'housePresence': <String, dynamic>{'enabled': true},
    });
    expect(p.enabled, isFalse);
    expect(p.housePresenceEnabled, isTrue);

    final receiptItem = TimelineItem.fromJson(const <String, dynamic>{
      'id': 'ev-1',
      'seq': 1,
      'role': 'system',
      'kind': 'door_note.opened',
      'content': '拆阅了你留在门缝下的纸条',
      'createdAt': 1700000000000,
    });
    expect(receiptItem.isDoorNoteOpened, isTrue);
  });

  testWidgets('5. Review 修复回归：阅读器轻提醒避让顶部安全区、插图 helper 无多余空行、门缝纸条失败回滚与弹窗状态同步', (tester) async {
    // 5a) insertInlineMediaRef 不产生多余空行
    final ctrl = TextEditingController();
    addTearDown(ctrl.dispose);
    final ref = 'media:${'c' * 64}';
    insertInlineMediaRef(ctrl, ref);
    expect(ctrl.text, '![插画]($ref)');

    ctrl.value = const TextEditingValue(
      text: '第一行\n第二行',
      selection: TextSelection.collapsed(offset: 3),
    );
    insertInlineMediaRef(ctrl, ref);
    expect(ctrl.text, '第一行\n![插画]($ref)\n第二行');

    ctrl.value = const TextEditingValue(
      text: '开头结尾',
      selection: TextSelection.collapsed(offset: 2),
    );
    insertInlineMediaRef(ctrl, ref);
    expect(ctrl.text, '开头\n![插画]($ref)\n结尾');

    // 5b) BookReaderPage 不再渲染顶部浮动胶囊，改为批注 Tab 红点 + 目录/进度条微点
    final fakeApi = _ToggleFailDoorNoteApiClient();
    fakeApi.hubBookTocs['book-safe'] = const HubBookTocView(
      itemId: 'book-safe',
      title: '测试书',
      hasContent: true,
      chapterCount: 1,
      totalChars: 100,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章', charCount: 100, paraCount: 1),
      ],
      recentNoteHint: HubRecentNoteHint(
        noteId: 'n-1',
        anchorOrder: 10000,
        anchorLabel: '第 1 章 · 第 1 段',
        chapterIndex: 1,
        paraIndex: 0,
        inReadRange: true,
      ),
    );
    fakeApi.hubBookChapters['book-safe'] = const <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: 'book-safe',
        chapterIndex: 1,
        title: '第一章',
        charCount: 100,
        paraCount: 1,
        totalChapters: 1,
        paragraphs: <String>['正文段落。'],
        notes: <HubNoteView>[],
      ),
    };
    final controller = AppController(api: fakeApi, storage: MemorySessionStorage());
    addTearDown(controller.dispose);
    controller.profileNotifier.value = _testProfile;

    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: MediaQuery(
          data: const MediaQueryData(
            size: Size(390, 844),
            padding: EdgeInsets.only(top: 59),
          ),
          child: BookReaderPage(
            controller: controller,
            itemId: 'book-safe',
            bookTitle: '测试书',
            initialChapter: 1,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_recent_note_hint_pill')), findsNothing);
    expect(find.byKey(const Key('reader_mobile_notes_tab_unread_dot')), findsOneWidget);
    await tester.tap(find.byKey(const Key('reader_tab_toc')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_toc_unread_dot_1')), findsOneWidget);
    await tester.tap(find.byKey(const Key('reader_tab_progress')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_progress_unread_dot_1')), findsOneWidget);

    // 5c) AppController.openDoorNote 失败回滚本地 openedAt；移动端 DrawerPage 弹窗仅在成功后变为「已拆阅」
    controller.timelineNotifier.value = <TimelineItem>[
      TimelineItem.fromJson(const <String, dynamic>{
        'id': 'dn-fail',
        'seq': 1,
        'role': 'assistant',
        'kind': 'door_note',
        'content': '早安纸条',
        'createdAt': 1700000000000,
      }),
    ];
    fakeApi.failOpenDoorNote = true;
    final failedRes = await controller.openDoorNote('dn-fail');
    expect(failedRes, isNull);
    expect(controller.timelineNotifier.value.first.openedAt, isNull);

    fakeApi.deskOverview = const DeskOverview(
      doorNotes: <DeskDoorNoteItem>[
        DeskDoorNoteItem(
          id: 'dn-drawer',
          role: 'assistant',
          content: '抽屉里的未拆阅纸条',
          createdAt: 1700000000000,
        ),
      ],
    );
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: DrawerPage(controller: controller),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('纸条'));
    await tester.pumpAndSettle();
    expect(find.text('未拆阅'), findsOneWidget);

    // 失败时弹窗内仍保持「未拆阅」，不提前锁死
    await tester.tap(find.textContaining('抽屉里的未拆阅纸条'));
    await tester.pumpAndSettle();
    expect(find.text('未拆阅'), findsNWidgets(2));
    await tester.tapAt(const Offset(10, 10));
    await tester.pumpAndSettle();

    // 恢复网络后再次点开，弹窗内即时翻为「已拆阅」
    fakeApi.failOpenDoorNote = false;
    await tester.tap(find.textContaining('抽屉里的未拆阅纸条'));
    await tester.pumpAndSettle();
    expect(find.text('已拆阅'), findsNWidgets(2));
  });
}

class _ToggleFailDoorNoteApiClient extends FakePsyberApiClient {
  bool failOpenDoorNote = false;

  @override
  Future<int?> openDoorNote(ConnectionProfile profile, String messageId) async {
    if (failOpenDoorNote) {
      throw Exception('offline');
    }
    return super.openDoorNote(profile, messageId);
  }
}
