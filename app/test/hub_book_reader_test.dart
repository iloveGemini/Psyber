import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/activities/activity_banner_slot.dart';
import 'package:psyber_app/features/hub/book_file_picker.dart';
import 'package:psyber_app/features/hub/book_reader_page.dart';
import 'package:psyber_app/features/hub/hub_models.dart';
import 'package:psyber_app/features/hub/shelf_page.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart' show FakePsyberApiClient;

Future<AppController> _bootTestController(FakePsyberApiClient api) async {
  final storage = MemorySessionStorage();
  await storage.save(
    const ConnectionProfile(
      baseUrl: 'http://127.0.0.1:3847',
      token: 'book-test-token',
      deviceId: 'dev-book',
      deviceName: 'BookTest',
      instanceId: 'inst-book-test',
    ),
  );
  final controller = AppController(api: api, storage: storage);
  await controller.initialize();
  return controller;
}

void main() {
  testWidgets('书架子 Phase 2a+2b：切换书分栏、导入电子书、进详情与暖纸阅读器、选段操作与一起读切换',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    final controller = await _bootTestController(api);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: ShelfPage(
          controller: controller,
          bookFilePicker: () async => PickedBookFile(
            bytes: utf8.encode('第一章 启程\n测试内容'),
            filename: '星海漫游.epub',
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 1. 切换到「书」分栏
    expect(find.text('书'), findsOneWidget);
    await tester.tap(find.text('书'));
    await tester.pumpAndSettle();
    expect(find.text('书架上还是空的'), findsOneWidget);

    // 2. 点击「+」导入一本 EPUB 电子书
    await tester.tap(find.byKey(const Key('add_hub_item_button')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('hub_pick_book_file_button')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('hub_confirm_add_book_button')));
    await tester.pumpAndSettle();

    // 3. 列表中出现新书，带 EPUB 与 2 章标签
    expect(find.text('星海漫游'), findsOneWidget);
    expect(find.text('EPUB'), findsOneWidget);
    expect(find.text('2 章'), findsOneWidget);

    // 4. 点进详情页并点击「开始阅读」进入暖纸阅读器
    await tester.tap(find.text('星海漫游'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('hub_book_open_reader_button')), findsOneWidget);
    await tester.tap(find.byKey(const Key('hub_book_open_reader_button')));
    await tester.pumpAndSettle();

    // 5. 阅读器展示第 1 章正文，点段落展示摘录/批注/带这段去聊
    expect(find.byType(BookReaderPage), findsOneWidget);
    expect(find.text('第一章 启程'), findsWidgets);
    expect(find.textContaining('窗外的雨敲在老旧舷窗上'), findsOneWidget);

    await tester.tap(find.textContaining('窗外的雨敲在老旧舷窗上'));
    await tester.pumpAndSettle();
    expect(find.text('摘录'), findsOneWidget);
    expect(find.text('写批注'), findsOneWidget);
    expect(find.text('带这段去聊'), findsOneWidget);

    // 6. 开启并关闭「一起读」
    await tester.tap(find.byKey(const Key('reader_coread_toggle')));
    await tester.pumpAndSettle();
    expect(api.readingStartCalls, 1);
    expect(find.text('一起读中'), findsOneWidget);

    await tester.tap(find.byKey(const Key('reader_coread_toggle')));
    await tester.pumpAndSettle();
    expect(api.readingEndCalls, 1);
    expect(find.text('一起读'), findsOneWidget);
  });

  testWidgets('ActivityBannerSlot 兼容 reading 伴读会话：显示回到书页与结束共读', (tester) async {
    var resumed = false;
    var ended = false;
    final nowMs = DateTime.now().millisecondsSinceEpoch;
    final session = ActivitySessionView(
      id: 'read_1',
      slug: 'reading',
      title: '星海漫游手记',
      topicHint: '共读《星海漫游手记》',
      status: 'active',
      startedAt: nowMs,
      lastHeartbeatAt: nowMs,
      metadata: const <String, Object?>{
        'itemId': 'book_1',
        'chapterIndex': 2,
        'chapterTitle': '第二章 轨道灯塔',
        'progressLabel': '第 2 章 · 50%',
      },
    );

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: ActivityBannerSlot(
            session: session,
            profile: null,
            onEndActivity: () async {
              ended = true;
            },
            onResumeReading: () {
              resumed = true;
            },
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('正在一起读：星海漫游手记'), findsOneWidget);
    expect(find.textContaining('第二章 轨道灯塔'), findsOneWidget);
    expect(find.text('回到书页'), findsOneWidget);
    expect(find.text('结束共读'), findsOneWidget);

    await tester.tap(find.byKey(const Key('reading_banner_resume_button')));
    await tester.pump();
    expect(resumed, isTrue);

    await tester.tap(find.byKey(const Key('end_activity_button')));
    await tester.pump();
    expect(ended, isTrue);
  });

  test('书房进度坐标编解码边界与正文插图标记解析正确', () {
    expect(encodeBookProgress(0, 0), 0);
    expect(encodeBookProgress(1, 0), 100000);
    expect(encodeBookProgress(3, 12), 300012);
    expect(decodeBookProgress(0), (chapterIndex: 0, paraIndex: 0));
    expect(decodeBookProgress(300012), (chapterIndex: 3, paraIndex: 12));

    final hash = 'A' * 64;
    final withAlt = parseBookImageToken('[image:media:$hash|星图示意]');
    expect(withAlt, isNotNull);
    expect(withAlt!.hash, 'a' * 64);
    expect(withAlt.alt, '星图示意');

    final withoutAlt = parseBookImageToken('[image:media:${'b' * 64}]');
    expect(withoutAlt, isNotNull);
    expect(withoutAlt!.hash, 'b' * 64);
    expect(withoutAlt.alt, isNull);

    expect(parseBookImageToken('[image:media:short]'), isNull);
    expect(parseBookImageToken('普通正文段落'), isNull);
  });

  testWidgets('BookReaderPage 无感连续切章与正文插图渲染', (tester) async {
    tester.view.physicalSize = const Size(1280, 720);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    final controller = await _bootTestController(api);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    final imgHash = 'c' * 64;
    const bookId = 'book_seamless_1';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '星海图鉴',
      hasContent: true,
      format: 'epub',
      chapterCount: 2,
      totalChars: 600,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章 轨道星图', charCount: 300, paraCount: 8),
        HubBookChapterSummary(chapterIndex: 2, title: '第二章 远航灯塔', charCount: 300, paraCount: 3),
      ],
    );
    api.hubBookChapters[bookId] = <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        totalChapters: 2,
        title: '第一章 轨道星图',
        paragraphs: <String>[
          '飞船在 10² 千米高度滑行，舱内空气里混着 H₂O 凝结的微凉气息。',
          '[image:media:$imgHash|星图示意]',
          '第一段长文用于撑开视口高度，让连续向下滚动可以自然跨入下一章。' * 4,
          '第二段长文用于撑开视口高度，记录舷窗外的星云与低轨航标。' * 4,
          '第三段长文用于撑开视口高度，确认翻页过程中无需点击下一章按钮。' * 4,
          '第四段长文用于撑开视口高度，继续向下滑行即可无缝衔接。' * 4,
          '第五段长文用于撑开视口高度，保持暖纸排版的安静阅读节奏。' * 4,
          '第六段长文用于撑开视口高度，即将抵达第一章末尾分隔线。' * 4,
        ],
      ),
      2: const HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 2,
        totalChapters: 2,
        title: '第二章 远航灯塔',
        paragraphs: <String>[
          '远航灯塔的微光在视野尽头亮起，无需点击按钮便已滑入第二章。',
          '甲板上的时钟走过午夜，航线继续向深空延伸。',
          '全书至此收束。',
        ],
      ),
    };

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '星海图鉴',
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 1. 初始位于第 1 章，上下标与正文插图正常渲染（不露出原始 [image:media:...] 文本）
    expect(find.textContaining('第 1 / 2 章'), findsOneWidget);
    expect(find.textContaining('10²'), findsOneWidget);
    expect(find.textContaining('H₂O'), findsOneWidget);
    expect(find.byKey(const Key('book_inline_image_1_1')), findsOneWidget);
    expect(find.text('星图示意'), findsOneWidget);
    expect(find.textContaining('[image:media:'), findsNothing);

    // 2. 点击插图卡片的「批注 / 聊聊」弹出操作条（隐藏文本「摘录」，显示「写批注」与「带这段去聊」）
    await tester.tap(find.text('批注 / 聊聊'));
    await tester.pumpAndSettle();
    expect(find.text('写批注'), findsOneWidget);
    expect(find.text('带这段去聊'), findsOneWidget);
    expect(find.text('摘录'), findsNothing);

    // 3. 不点任何「下一章」按钮，直接向下滚动：自然滑过章末分隔线并进入第二章，顶栏同步更新为第 2 / 2 章
    final readerScrollable = find.descendant(
      of: find.byType(CustomScrollView),
      matching: find.byType(Scrollable),
    );
    await tester.scrollUntilVisible(
      find.text('· 第 1 章完 ·'),
      300,
      scrollable: readerScrollable,
    );
    await tester.pumpAndSettle();
    expect(find.text('· 第 1 章完 ·'), findsOneWidget);

    await tester.scrollUntilVisible(
      find.text('读完了 · 标记读过'),
      300,
      scrollable: readerScrollable,
    );
    await tester.pumpAndSettle();
    expect(find.text('第二章 远航灯塔'), findsOneWidget);
    expect(find.textContaining('第 2 / 2 章'), findsOneWidget);
    expect(find.text('读完了 · 标记读过'), findsOneWidget);
  });

  testWidgets('BookReaderPage 向上无感拼章顺序正确且长章中段不会提前跳章', (tester) async {
    tester.view.physicalSize = const Size(1280, 720);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    final controller = await _bootTestController(api);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    const bookId = 'book_upward_scroll';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '逆向拼章测试集',
      hasContent: true,
      format: 'epub',
      chapterCount: 3,
      totalChars: 1200,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章 起点', charCount: 400, paraCount: 4),
        HubBookChapterSummary(chapterIndex: 2, title: '第二章 过渡', charCount: 400, paraCount: 4),
        HubBookChapterSummary(chapterIndex: 3, title: '第三章 锚点', charCount: 400, paraCount: 4),
      ],
    );
    api.hubBookChapters[bookId] = <int, HubBookChapterDetail>{
      1: const HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        totalChapters: 3,
        title: '第一章 起点',
        paragraphs: <String>[
          '第一章第一段内容，用于校验向上连载两章后仍位于最顶部。',
          '第一章第二段内容，保持足够高度便于视口定位。',
          '第一章第三段内容，确认顺序严格递增。',
          '第一章第四段内容，紧邻第一章完分隔线。',
        ],
      ),
      2: const HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 2,
        totalChapters: 3,
        title: '第二章 过渡',
        paragraphs: <String>[
          '第二章第一段内容，应紧跟在第一章之后、第三章之前。',
          '第二章第二段内容，确认不会被顶部加载按钮插队隔开。',
          '第二章第三段内容，继续向上滚动将触发第一章加载。',
          '第二章第四段内容，紧邻第二章完分隔线。',
        ],
      ),
      3: const HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 3,
        totalChapters: 3,
        title: '第三章 锚点',
        paragraphs: <String>[
          '第三章第一段内容，作为初始打开的锚点章。',
          '第三章第二段内容。',
          '第三章第三段内容。',
          '第三章第四段内容。',
        ],
      ),
    };

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '逆向拼章测试集',
          initialChapter: 3,
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.textContaining('第 3 / 3 章'), findsOneWidget);

    // 向上滚动加载第 2 章与第 1 章
    final readerScrollable = find.descendant(
      of: find.byType(CustomScrollView),
      matching: find.byType(Scrollable),
    );
    await tester.scrollUntilVisible(
      find.text('第二章 过渡'),
      -260,
      scrollable: readerScrollable,
    );
    await tester.pumpAndSettle();
    expect(find.text('第二章 过渡'), findsOneWidget);

    // 此时「继续上滑载入第 1 章」应在第二章上方，绝不能夹在第二章和第三章之间
    if (find.text('继续上滑载入第 1 章').evaluate().isNotEmpty &&
        find.text('第三章 锚点').evaluate().isNotEmpty) {
      final topBtnY = tester.getTopLeft(find.text('继续上滑载入第 1 章')).dy;
      final ch2Y = tester.getTopLeft(find.text('第二章 过渡')).dy;
      final ch3Y = tester.getTopLeft(find.text('第三章 锚点')).dy;
      expect(topBtnY, lessThan(ch2Y));
      expect(ch2Y, lessThan(ch3Y));
    }

    await tester.scrollUntilVisible(
      find.text('第一章 起点'),
      -260,
      scrollable: readerScrollable,
    );
    await tester.pumpAndSettle();
    expect(find.text('第一章 起点'), findsOneWidget);
    expect(find.textContaining('第 1 / 3 章'), findsOneWidget);

    // 校验视觉纵坐标：第一章在第二章上方
    if (find.text('第二章 过渡').evaluate().isNotEmpty) {
      expect(
        tester.getTopLeft(find.text('第一章 起点')).dy,
        lessThan(tester.getTopLeft(find.text('第二章 过渡')).dy),
      );
    }
  });
}
