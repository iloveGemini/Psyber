import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/network/api_client.dart' show ApiException;
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/activities/activity_banner_slot.dart';
import 'package:psyber_app/features/chat/chat_page.dart';
import 'package:psyber_app/features/hub/book_file_picker.dart';
import 'package:psyber_app/features/hub/book_reader_page.dart';
import 'package:psyber_app/features/hub/hub_models.dart';
import 'package:psyber_app/features/hub/reader_panels.dart';
import 'package:psyber_app/features/hub/shelf_page.dart';
import 'package:psyber_app/features/shell/root_overlay_host.dart';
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

    // 4. Spec 12 Phase 1：有正文电子书点击卡片主体直接进入暖纸阅读器，跳过详情页
    await tester.tap(find.text('星海漫游'));
    await tester.pumpAndSettle();

    // 5. 阅读器展示第 1 章正文（带自由划词 SelectionArea），进入多选段落可复选并展示摘录/批注/带这段去聊
    expect(find.byType(BookReaderPage), findsOneWidget);
    expect(find.byKey(const Key('reader_book_detail_button')), findsOneWidget);
    expect(find.byType(SelectionArea), findsOneWidget);
    expect(find.text('第一章 启程'), findsWidgets);
    expect(find.textContaining('窗外的雨敲在老旧舷窗上'), findsOneWidget);

    await tester.tap(find.byKey(const Key('reader_multiselect_toggle')));
    await tester.pumpAndSettle();
    await tester.tap(find.textContaining('窗外的雨敲在老旧舷窗上'));
    await tester.pumpAndSettle();
    expect(find.text('已选 1 段'), findsOneWidget);
    expect(find.text('摘录'), findsOneWidget);
    expect(find.text('写批注'), findsOneWidget);
    expect(find.text('带这段去聊'), findsOneWidget);
    await tester.tap(find.byKey(const Key('reader_multiselect_done')));
    await tester.pumpAndSettle();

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

    // 2. 插图卡片已精简为点图放大 + 「聊聊」（不再展示「批注 / 聊聊」或展开「写批注」）
    expect(find.text('批注 / 聊聊'), findsNothing);
    expect(find.text('聊聊'), findsOneWidget);
    expect(find.text('写批注'), findsNothing);
    expect(find.text('带这段去聊'), findsNothing);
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

  testWidgets('书架导入电子书支持多选批量导入与列表移除', (tester) async {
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

    var pickCall = 0;
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: ShelfPage(
          controller: controller,
          bookFilesPicker: () async {
            pickCall += 1;
            if (pickCall == 1) {
              return <PickedBookFile>[
                PickedBookFile(
                  bytes: utf8.encode('第一章\n内容一'),
                  filename: '三体.epub',
                  localPath: '/tmp/三体.epub',
                ),
                PickedBookFile(
                  bytes: utf8.encode('第一章\n内容二'),
                  filename: '流浪地球.txt',
                  localPath: '/tmp/流浪地球.txt',
                ),
                PickedBookFile(
                  bytes: utf8.encode('第一章\n内容三'),
                  filename: '球状闪电.md',
                  localPath: '/tmp/球状闪电.md',
                ),
              ];
            }
            // 二次点击「继续添加」返回重复文件 + 1 个新文件，验证去重与追加
            return <PickedBookFile>[
              PickedBookFile(
                bytes: utf8.encode('第一章\n内容一'),
                filename: '三体.epub',
                localPath: '/tmp/三体.epub',
              ),
              PickedBookFile(
                bytes: utf8.encode('第一章\n内容四'),
                filename: '乡村教师.epub',
                localPath: '/tmp/乡村教师.epub',
              ),
            ];
          },
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 1. 切换到「书」分栏并打开导入弹窗
    await tester.tap(find.text('书'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('add_hub_item_button')));
    await tester.pumpAndSettle();

    // 2. 一次多选 3 本，弹窗显示文件列表与「导入全部（3）」，隐藏单本自定义书名输入框
    await tester.tap(find.byKey(const Key('hub_pick_book_file_button')));
    await tester.pumpAndSettle();
    expect(find.text('三体.epub'), findsOneWidget);
    expect(find.text('流浪地球.txt'), findsOneWidget);
    expect(find.text('球状闪电.md'), findsOneWidget);
    expect(find.text('导入全部（3）'), findsOneWidget);
    expect(find.text('自定义书名（留空自动读取）'), findsNothing);

    // 3. 从待导入列表移除第 2 本（流浪地球.txt）
    await tester.tap(find.byKey(const Key('hub_remove_picked_book_1')));
    await tester.pumpAndSettle();
    expect(find.text('流浪地球.txt'), findsNothing);
    expect(find.text('导入全部（2）'), findsOneWidget);

    // 4. 点「继续添加」：重复的三体.epub 自动去重，新书乡村教师.epub 追加进去
    await tester.tap(find.byKey(const Key('hub_pick_book_file_button')));
    await tester.pumpAndSettle();
    expect(find.text('乡村教师.epub'), findsOneWidget);
    expect(find.text('导入全部（3）'), findsOneWidget);

    // 5. 确认批量导入，三本书全部上架且提示批量结果
    await tester.tap(find.byKey(const Key('hub_confirm_add_book_button')));
    await tester.pumpAndSettle();

    expect(find.text('三体'), findsOneWidget);
    expect(find.text('球状闪电'), findsOneWidget);
    expect(find.text('乡村教师'), findsOneWidget);
    expect(find.text('流浪地球'), findsNothing);
  });

  testWidgets('书架批量导入支持清空列表与部分失败保留重试', (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = _FlakyBookImportApiClient(failOnceFilenames: <String>{'坏档.epub'});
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
          bookFilesPicker: () async => <PickedBookFile>[
            PickedBookFile(
              bytes: utf8.encode('第一章\n内容一'),
              filename: '好书.epub',
              localPath: '/tmp/好书.epub',
            ),
            PickedBookFile(
              bytes: utf8.encode('第一章\n坏档内容'),
              filename: '坏档.epub',
              localPath: '/tmp/坏档.epub',
            ),
          ],
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 1. 切到书分栏并打开弹窗
    await tester.tap(find.text('书'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('add_hub_item_button')));
    await tester.pumpAndSettle();

    // 2. 先选 2 本再点「清空」，确认列表清空后重新选择
    await tester.tap(find.byKey(const Key('hub_pick_book_file_button')));
    await tester.pumpAndSettle();
    expect(find.text('导入全部（2）'), findsOneWidget);
    await tester.tap(find.byKey(const Key('hub_clear_picked_books_button')));
    await tester.pumpAndSettle();
    expect(find.text('好书.epub'), findsNothing);
    expect(find.text('坏档.epub'), findsNothing);

    // 3. 重新选择 2 本并提交：1 本成功、1 本失败，弹窗停留在失败书并显示「关闭」
    await tester.tap(find.byKey(const Key('hub_pick_book_file_button')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('hub_confirm_add_book_button')));
    await tester.pumpAndSettle();

    expect(find.textContaining('已导入 1 本，1 本失败'), findsOneWidget);
    expect(find.text('好书.epub'), findsNothing);
    expect(find.text('坏档.epub'), findsOneWidget);
    expect(find.text('关闭'), findsOneWidget);
    expect(find.text('导入上架'), findsOneWidget);

    // 4. 再次点击确认重试剩余 1 本，成功后自动关闭弹窗且两本书均上架
    await tester.tap(find.byKey(const Key('hub_confirm_add_book_button')));
    await tester.pumpAndSettle();

    expect(find.text('好书'), findsOneWidget);
    expect(find.text('坏档'), findsOneWidget);
    expect(find.text('已导入 2 本书到书架'), findsOneWidget);
  });

  testWidgets('BookReaderPage 进度条按全书字数加权而非按章数均分', (tester) async {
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

    const bookId = 'book_weighted_progress';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '短序长正文示例',
      hasContent: true,
      format: 'epub',
      chapterCount: 5,
      totalChars: 10000,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '封面', charCount: 20, paraCount: 1),
        HubBookChapterSummary(chapterIndex: 2, title: '版权', charCount: 20, paraCount: 1),
        HubBookChapterSummary(chapterIndex: 3, title: '制作说明', charCount: 20, paraCount: 1),
        HubBookChapterSummary(chapterIndex: 4, title: '序', charCount: 40, paraCount: 1),
        HubBookChapterSummary(chapterIndex: 5, title: '第一部', charCount: 9900, paraCount: 10),
      ],
    );
    api.hubBookChapters[bookId] = const <int, HubBookChapterDetail>{
      5: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 5,
        totalChapters: 5,
        title: '第一部',
        paragraphs: <String>[
          '正文第一段，前四章合计仅占全书 1% 字数。',
          '正文第二段。',
        ],
      ),
    };

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '短序长正文示例',
          initialChapter: 5,
          initialPara: 0,
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 若按章数均分会显示 80% / 100%，按全书字数加权应为 1%
    expect(find.textContaining('第 5 / 5 章 · 1%'), findsOneWidget);
  });

  testWidgets('BookReaderPage 滑动隐藏顶栏单击唤出、多段复选与已保存摘录划线高亮', (tester) async {
    tester.view.physicalSize = const Size(430, 780);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    final controller = await _bootTestController(api);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    const bookId = 'book_immersive_highlight';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '沉浸阅读测试',
      hasContent: true,
      format: 'epub',
      chapterCount: 1,
      totalChars: 2000,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章 晨光', charCount: 2000, paraCount: 6),
      ],
    );
    api.hubBookChapters[bookId] = <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        totalChapters: 1,
        title: '第一章 晨光',
        paragraphs: <String>[
          '太阳的图案就在那里，要是担心的话，摸摸那里就会有力气。',
          '第二段用于测试多段复选与合并摘录，保留干净的暖纸段落间距。',
          '第三段长文用于撑开滚动高度，确保滑动阅读时能够超过隐藏顶栏的阈值。' * 4,
          '第四段长文用于撑开滚动高度，确认滑动后顶栏平滑收起且正文不跳动。' * 4,
          '第五段长文用于撑开滚动高度，方便测试轻点正文重新唤出顶栏。' * 4,
          '第六段长文用于撑开滚动高度。' * 4,
        ],
        notes: const <HubNoteView>[
          HubNoteView(
            id: 'note_hl_1',
            itemId: bookId,
            actor: 'user',
            noteType: 'excerpt',
            anchorOrder: 100000,
            quoteText: '太阳的图案就在那里',
            body: '很温柔的一句',
            locked: false,
          ),
        ],
      ),
    };

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '沉浸阅读测试',
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 1. 初始顶栏与移动端轻量页眉/页脚均可见，已保存的摘录在正文中以 Text.rich 划线高亮
    AnimatedSlide topChrome() => tester.widget<AnimatedSlide>(find.byKey(const Key('reader_top_chrome')));
    expect(topChrome().offset, Offset.zero);
    expect(find.byKey(const Key('reader_mobile_header')), findsOneWidget);
    expect(find.byKey(const Key('reader_mobile_footer')), findsOneWidget);
    expect(find.byType(SelectionArea), findsOneWidget);
    final highlightedText = tester.widget<Text>(find.textContaining('太阳的图案就在那里'));
    expect(highlightedText.textSpan, isNotNull);

    // 2. 向下滑动阅读后，顶栏自动隐藏，但移动端轻量页眉/页脚常驻保留
    await tester.drag(find.byType(CustomScrollView), const Offset(0, -180));
    await tester.pumpAndSettle();
    expect(topChrome().offset, const Offset(0, -1));
    expect(find.byKey(const Key('reader_mobile_header')), findsOneWidget);
    expect(find.byKey(const Key('reader_mobile_footer')), findsOneWidget);

    // 3. 单击正文区域，顶栏重新唤出
    await tester.tap(find.byKey(const Key('reader_body_tap_area')));
    await tester.pumpAndSettle();
    expect(topChrome().offset, Offset.zero);

    // 4. 滑回顶部后进入多选段落模式（多选时隐藏轻量页脚），连选两段验证「已选 2 段」与「带这 2 段去聊」
    await tester.drag(find.byType(CustomScrollView), const Offset(0, 220));
    await tester.pumpAndSettle();
    if (topChrome().offset != Offset.zero) {
      await tester.tap(find.byKey(const Key('reader_body_tap_area')));
      await tester.pumpAndSettle();
    }
    await tester.tap(find.byKey(const Key('reader_multiselect_toggle')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_mobile_footer')), findsNothing);
    await tester.tap(find.textContaining('太阳的图案就在那里'));
    await tester.tap(find.textContaining('第二段用于测试多段复选'));
    await tester.pumpAndSettle();
    expect(find.text('已选 2 段'), findsOneWidget);
    expect(find.text('带这 2 段去聊'), findsOneWidget);

    // 5. 清空并退出多选模式，轻量页脚恢复显示
    await tester.tap(find.byKey(const Key('reader_multiselect_clear')));
    await tester.pumpAndSettle();
    expect(find.text('已选 0 段'), findsOneWidget);
    await tester.tap(find.byKey(const Key('reader_multiselect_done')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_multiselect_bar')), findsNothing);
    expect(find.byKey(const Key('reader_mobile_footer')), findsOneWidget);
  });

  testWidgets('BookReaderPage 已取名时显示居民名，未取名时回退显示 Psyber', (tester) async {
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

    const bookId = 'book_resident_name_test';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '月亮和六便士',
      hasContent: true,
      format: 'epub',
      chapterCount: 7,
      totalChars: 700,
      residentCoord: HubBookParticipantCoord(
        status: 'doing',
        chapterIndex: 7,
        paraIndex: 1,
      ),
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 7, title: '四', charCount: 100, paraCount: 2),
      ],
    );
    api.hubBookChapters[bookId] = const <int, HubBookChapterDetail>{
      7: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 7,
        totalChapters: 7,
        title: '四',
        paragraphs: <String>[
          '四',
          '她既有男性的才智又有女人的怪脾气。',
        ],
        notes: <HubNoteView>[
          HubNoteView(
            id: 'note_res_1',
            itemId: bookId,
            actor: 'resident',
            noteType: 'excerpt',
            anchorOrder: 700001,
            anchorLabel: '第 7 章 · 第 2 段',
            quoteText: '她既有男性的才智又有女人的怪脾气。',
            body: '毛姆这老头真是一张嘴就暴露百年出厂设置。',
            locked: false,
          ),
        ],
      ),
    };

    // 1. 未取名时回退显示 Psyber
    controller.identityNotifier.value = IdentityInfo.empty;
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '月亮和六便士',
          initialChapter: 7,
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('Psyber 第 7 章'), findsOneWidget);
    expect(find.text('Psyber'), findsOneWidget);

    // 2. 取名后实时切换为居民名（Nova），不再出现 Psyber
    controller.identityNotifier.value = const IdentityInfo(
      residentName: 'Nova',
      named: true,
    );
    await tester.pumpAndSettle();

    expect(find.text('Nova 第 7 章'), findsOneWidget);
    expect(find.text('Nova'), findsOneWidget);
    expect(find.text('Psyber 第 7 章'), findsNothing);
    expect(find.text('Psyber'), findsNothing);
  });

  testWidgets('BookReaderPage 正文角标可点击弹出注释提示卡', (tester) async {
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

    const bookId = 'book_footnote_popup_test';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '月亮和六便士',
      hasContent: true,
      format: 'epub',
      chapterCount: 1,
      totalChars: 300,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '四', charCount: 300, paraCount: 3),
      ],
    );
    api.hubBookChapters[bookId] = const <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        totalChapters: 1,
        title: '四',
        paragraphs: <String>[
          '他谈到了委拉斯凯兹[1]和格列柯[2]的画作。',
          '[1]迪埃戈·罗德里盖斯·德·西尔瓦·委拉斯凯兹（1599—1660），参见注释[2]的背景。\n[2]埃尔·格列柯（1541？—1614？），西班牙画家，生于克里特岛。',
        ],
        notes: <HubNoteView>[
          HubNoteView(
            id: 'note_across_fn',
            itemId: bookId,
            actor: 'user',
            noteType: 'note',
            anchorOrder: 100000,
            anchorLabel: '第 1 章 · 第 1 段',
            // 模拟用户跨越角标划词保存的不含 [1]/[2] 的原文引用
            quoteText: '委拉斯凯兹和格列柯的画作',
            body: '这两位画家的对比很妙。',
            locked: false,
          ),
        ],
      ),
    };

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '月亮和六便士',
          initialChapter: 1,
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('footnote_ref_1')), findsOneWidget);
    expect(find.byKey(const Key('footnote_ref_2')), findsOneWidget);

    // 跨越角标的不含 [1]/[2] 的 quoteText 依然能命中高亮（下划线装饰）
    final highlightedRichText = tester
        .widgetList<RichText>(find.byType(RichText))
        .any((rt) {
      bool foundUnderline = false;
      rt.text.visitChildren((span) {
        if (span is TextSpan && span.style?.decoration == TextDecoration.underline) {
          foundUnderline = true;
        }
        return !foundUnderline;
      });
      return foundUnderline;
    });
    expect(highlightedRichText, isTrue);

    await tester.tap(find.byKey(const Key('footnote_ref_1')));
    await tester.pumpAndSettle();

    expect(find.text('注释 [1]'), findsOneWidget);
    expect(
      find.text('迪埃戈·罗德里盖斯·德·西尔瓦·委拉斯凯兹（1599—1660），参见注释[2]的背景。'),
      findsOneWidget,
    );
  });

  testWidgets('BookReaderPage 宽屏顶栏滚动与点击均不隐藏，且播放中可见音乐胶囊', (tester) async {
    tester.view.physicalSize = const Size(1280, 800);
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
          id: 'local:rain.mp3',
          source: 'local',
          externalId: 'rain.mp3',
          title: '夜雨伴读',
          artist: '本地曲库',
          streamUrl: '/api/v1/music/local/local%3Arain.mp3/stream',
          durationSec: 180,
        ),
      ),
    );
    final controller = await _bootTestController(api);
    await controller.musicController.loadInitialState();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    const bookId = 'book_wide_chrome_and_music';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '宽屏常驻顶栏测试',
      hasContent: true,
      format: 'epub',
      chapterCount: 1,
      totalChars: 2000,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章 书桌前', charCount: 2000, paraCount: 6),
      ],
    );
    api.hubBookChapters[bookId] = <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        totalChapters: 1,
        title: '第一章 书桌前',
        paragraphs: <String>[
          '第一段长文用于撑开滚动高度，确认宽屏向下滚动时顶栏不会收起。' * 4,
          '第二段长文用于撑开滚动高度，确认宽屏点击正文也不会隐藏顶栏。' * 4,
          '第三段长文用于撑开滚动高度。' * 4,
          '第四段长文用于撑开滚动高度。' * 4,
          '第五段长文用于撑开滚动高度。' * 4,
          '第六段长文用于撑开滚动高度。' * 4,
        ],
      ),
    };

    final navKey = GlobalKey<NavigatorState>();
    await tester.pumpWidget(
      MaterialApp(
        navigatorKey: navKey,
        theme: PsyberTheme.light(),
        builder: (context, child) => PsyberRootOverlayHost(
          controller: controller,
          navigatorKey: navKey,
          child: child ?? const SizedBox.shrink(),
        ),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '宽屏常驻顶栏测试',
        ),
      ),
    );
    await tester.pumpAndSettle();

    AnimatedSlide topChrome() =>
        tester.widget<AnimatedSlide>(find.byKey(const Key('reader_top_chrome')));

    // 1. Spec 13 移除悬浮胶囊以保持阅读面纯净，且宽屏不挂载移动端轻量页眉/页脚
    expect(find.byKey(const Key('music_mini_capsule')), findsNothing);
    expect(find.byKey(const Key('reader_mobile_header')), findsNothing);
    expect(find.byKey(const Key('reader_mobile_footer')), findsNothing);

    // 2. 宽屏下滚动与轻点正文均不隐藏顶栏
    expect(topChrome().offset, Offset.zero);
    await tester.drag(find.byType(CustomScrollView), const Offset(0, -240));
    await tester.pumpAndSettle();
    expect(topChrome().offset, Offset.zero);

    await tester.tap(find.byKey(const Key('reader_body_tap_area')));
    await tester.pumpAndSettle();
    expect(topChrome().offset, Offset.zero);
  });

  testWidgets('BookReaderPage 移动端多选模式自动顶起音乐胶囊且退出后回落', (tester) async {
    tester.view.physicalSize = const Size(430, 780);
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
          id: 'local:rain.mp3',
          source: 'local',
          externalId: 'rain.mp3',
          title: '夜雨伴读',
          artist: '本地曲库',
          streamUrl: '/api/v1/music/local/local%3Arain.mp3/stream',
          durationSec: 180,
        ),
      ),
    );
    final controller = await _bootTestController(api);
    await controller.musicController.loadInitialState();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    const bookId = 'book_mobile_music_clearance';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '移动端胶囊避让测试',
      hasContent: true,
      format: 'epub',
      chapterCount: 1,
      totalChars: 600,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章 细雨', charCount: 600, paraCount: 2),
      ],
    );
    api.hubBookChapters[bookId] = const <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        totalChapters: 1,
        title: '第一章 细雨',
        paragraphs: <String>[
          '第一段正文用于验证移动端音乐胶囊与多选条的避让关系。',
          '第二段正文。',
        ],
      ),
    };

    final navKey = GlobalKey<NavigatorState>();
    await tester.pumpWidget(
      MaterialApp(
        navigatorKey: navKey,
        theme: PsyberTheme.light(),
        builder: (context, child) => PsyberRootOverlayHost(
          controller: controller,
          navigatorKey: navKey,
          child: child ?? const SizedBox.shrink(),
        ),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '移动端胶囊避让测试',
        ),
      ),
    );
    await tester.pumpAndSettle();

    // Spec 13 移除悬浮迷你胶囊，移动端多选模式自动顶起悬浮对话气泡并退出回落
    expect(find.byKey(const Key('music_mini_capsule')), findsNothing);
    final bubbleFinder = find.byKey(const Key('chat_float_bubble_button'));
    expect(bubbleFinder, findsOneWidget);
    final normalTop = tester.getTopLeft(bubbleFinder).dy;

    // 进入多选模式后，浮窗气泡应自动上移避让底部多选条
    await tester.tap(find.byKey(const Key('reader_multiselect_toggle')));
    await tester.pumpAndSettle();
    final multiSelectTop = tester.getTopLeft(bubbleFinder).dy;
    expect(multiSelectTop, lessThan(normalTop));

    // 退出多选模式后，气泡回落到常态位置
    await tester.tap(find.byKey(const Key('reader_multiselect_done')));
    await tester.pumpAndSettle();
    expect(tester.getTopLeft(bubbleFinder).dy, closeTo(normalTop, 0.5));
  });

  test('ReaderPreferences 序列化与越界钳制正确', () {
    const custom = ReaderPreferences(
      themePreset: ReaderThemePreset.vintagePaper,
      fontFamily: ReaderFontFamily.kai,
      fontSize: 20.5,
      lineHeight: 2.0,
      letterSpacing: 0.8,
      marginPreset: ReaderMarginPreset.wide,
      firstLineIndent: false,
      justifyAlign: false,
    );
    final decoded = ReaderPreferences.fromJson(custom.toJson());
    expect(decoded, custom);

    final clamped = ReaderPreferences.fromJson(const <String, Object?>{
      'themePreset': 'unknown',
      'fontFamily': 'unknown',
      'fontSize': 99.0,
      'lineHeight': 0.5,
      'letterSpacing': -3.0,
      'marginPreset': 'unknown',
    });
    expect(clamped.themePreset, ReaderThemePreset.followApp);
    expect(clamped.fontFamily, ReaderFontFamily.serif);
    expect(clamped.fontSize, 24.0);
    expect(clamped.lineHeight, 1.5);
    expect(clamped.letterSpacing, 0.0);
    expect(clamped.marginPreset, ReaderMarginPreset.medium);
  });

  testWidgets('BookReaderPage 中文阅读主题、字体与排版控制及持久化生效', (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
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
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    const bookId = 'book_zh_theme_prefs';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '中文纸张排版测试',
      hasContent: true,
      format: 'epub',
      chapterCount: 1,
      totalChars: 400,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章 静室读卷', charCount: 400, paraCount: 2),
      ],
    );
    api.hubBookChapters[bookId] = const <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        totalChapters: 1,
        title: '第一章 静室读卷',
        paragraphs: <String>[
          '窗外松风拂过瓦檐，案上摊开一卷“旧书”（也是老友所赠），墨色温润而不刺眼。',
          '短行',
        ],
      ),
    };

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '中文纸张排版测试',
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 1. 默认启用首行缩进、两端对齐与引号括号着墨，章标题居中显示
    final chapterTitle = tester.widget<Text>(find.text('第一章 静室读卷').last);
    expect(chapterTitle.textAlign, TextAlign.center);
    final initialPara = tester.widget<Text>(find.textContaining('窗外松风拂过瓦檐'));
    expect(initialPara.textAlign, TextAlign.justify);
    expect(initialPara.textSpan, isNotNull);
    var foundQuoteAccent = false;
    var foundParenAccent = false;
    initialPara.textSpan!.visitChildren((span) {
      if (span is TextSpan) {
        if (span.text == '“旧书”' && span.style?.color == const Color(0xFF9E5A42)) {
          foundQuoteAccent = true;
        }
        if (span.text == '（也是老友所赠）' && span.style?.color == const Color(0xFF9E5A42)) {
          foundParenAccent = true;
        }
      }
      return true;
    });
    expect(foundQuoteAccent, isTrue);
    expect(foundParenAccent, isTrue);

    // 2. 打开阅读主题与排版面板，切换到「古籍」纸张、「楷体」、关闭首行缩进、两端对齐与引号括号着墨
    await tester.tap(find.byKey(const Key('reader_typography_button')));
    await tester.pumpAndSettle();
    expect(find.text('阅读主题与排版'), findsOneWidget);

    await tester.tap(find.byKey(const Key('reader_theme_vintagePaper')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('reader_font_kai')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('reader_toggle_indent')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('reader_toggle_justify')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('reader_toggle_accent_punctuation')));
    await tester.pumpAndSettle();

    expect(controller.readerPreferencesNotifier.value.themePreset, ReaderThemePreset.vintagePaper);
    expect(controller.readerPreferencesNotifier.value.fontFamily, ReaderFontFamily.kai);
    expect(controller.readerPreferencesNotifier.value.firstLineIndent, isFalse);
    expect(controller.readerPreferencesNotifier.value.justifyAlign, isFalse);
    expect(controller.readerPreferencesNotifier.value.accentPunctuation, isFalse);

    final persisted = await storage.loadReaderPreferences();
    expect(persisted.themePreset, ReaderThemePreset.vintagePaper);
    expect(persisted.fontFamily, ReaderFontFamily.kai);

    // 校验阅读器 Scaffold 背景已切为「古籍」暖纸色 #EFE6D5
    final readerScaffold = tester.widget<Scaffold>(
      find.descendant(of: find.byType(BookReaderPage), matching: find.byType(Scaffold)),
    );
    expect(readerScaffold.backgroundColor, const Color(0xFFEFE6D5));

    // 3. 点击「恢复默认」回到默认配置
    await tester.tap(find.byKey(const Key('reader_prefs_reset')));
    await tester.pumpAndSettle();
    expect(controller.readerPreferencesNotifier.value, const ReaderPreferences());
  });

  testWidgets('hub.note.opened 内部回执不渲染在聊天时间线', (tester) async {
    final api = FakePsyberApiClient()
      ..history = <TimelineItem>[
        TimelineItem.fromJson(const <String, dynamic>{
          'id': 'ev_chat_1',
          'seq': 1,
          'sessionId': 'sess_1',
          'turnId': 'turn_1',
          'role': 'assistant',
          'kind': 'chat',
          'content': '最近在看这本书',
          'createdAt': 1795046400000,
        }),
        TimelineItem.fromJson(const <String, dynamic>{
          'id': 'ev_hub_note_open_1',
          'seq': 2,
          'sessionId': 'system',
          'turnId': 'sys_1',
          'role': 'system',
          'kind': 'hub.note.opened',
          'content': '对方拆阅了你在《测试书籍》（第 3 章）的剧透折叠批注',
          'createdAt': 1795046405000,
        }),
      ];
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });
    await controller.initialize();

    expect(api.history[1].isHubNoteOpened, isTrue);

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: ChatPage(controller: controller),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(controller.timelineNotifier.value.length, 2);
    expect(find.text('最近在看这本书', findRichText: true), findsOneWidget);
    expect(find.textContaining('拆阅了你在', findRichText: true), findsNothing);
  });

  testWidgets('BookReaderPage 移动端 5-Tab 底部统一面板、主题/排版拆分与返回原进度胶囊', (tester) async {
    tester.view.physicalSize = const Size(430, 820);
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
          id: 'local:rain.mp3',
          source: 'local',
          externalId: 'rain.mp3',
          title: '夜雨伴读',
          artist: '本地曲库',
          streamUrl: '/api/v1/music/local/local%3Arain.mp3/stream',
          durationSec: 180,
        ),
      ),
    );
    final controller = await _bootTestController(api);
    await controller.musicController.loadInitialState();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    const bookId = 'book_mobile_dock_step1';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '局外人',
      hasContent: true,
      format: 'epub',
      chapterCount: 3,
      totalChars: 3000,
      residentCoord: HubBookParticipantCoord(
        status: 'doing',
        chapterIndex: 2,
        paraIndex: 0,
      ),
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章 养老院', charCount: 1000, paraCount: 3),
        HubBookChapterSummary(chapterIndex: 2, title: '第二章 海滩', charCount: 1000, paraCount: 3),
        HubBookChapterSummary(chapterIndex: 3, title: '第三章 审判', charCount: 1000, paraCount: 3),
      ],
    );
    api.hubBookChapters[bookId] = const <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        totalChapters: 3,
        title: '第一章 养老院',
        paragraphs: <String>[
          '第一章第一段正文内容，用于验证移动端上轻下重五栏底座。',
          '第一章第二段正文内容。',
          '第一章第三段正文内容。',
        ],
      ),
      2: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 2,
        totalChapters: 3,
        title: '第二章 海滩',
        paragraphs: <String>[
          '第二章第一段正文内容，阳光与海面一片刺眼。',
          '第二章第二段正文内容。',
          '第二章第三段正文内容。',
        ],
      ),
      3: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 3,
        totalChapters: 3,
        title: '第三章 审判',
        paragraphs: <String>[
          '第三章第一段正文内容，庭审即将开始。',
          '第三章第二段正文内容。',
          '第三章第三段正文内容。',
        ],
      ),
    };

    final navKey = GlobalKey<NavigatorState>();
    await tester.pumpWidget(
      MaterialApp(
        navigatorKey: navKey,
        theme: PsyberTheme.light(),
        builder: (context, child) => PsyberRootOverlayHost(
          controller: controller,
          navigatorKey: navKey,
          child: child ?? const SizedBox.shrink(),
        ),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '局外人',
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 1. 移动端顶栏精简：不放桌面排版按钮与手账按钮，底部 5-Tab 统一底座可见
    expect(find.byKey(const Key('reader_typography_button')), findsNothing);
    expect(find.byKey(const Key('reader_book_detail_button')), findsNothing);
    expect(find.byKey(const Key('reader_mobile_bottom_dock')), findsOneWidget);
    expect(find.byKey(const Key('reader_tab_toc')), findsOneWidget);
    expect(find.byKey(const Key('reader_tab_notes')), findsOneWidget);
    expect(find.byKey(const Key('reader_tab_progress')), findsOneWidget);
    expect(find.byKey(const Key('reader_tab_theme')), findsOneWidget);
    expect(find.byKey(const Key('reader_tab_typography')), findsOneWidget);
    expect(controller.readerOverlayNotifier.value.bottomBarVisible, isTrue);
    expect(controller.readerOverlayNotifier.value.bottomPanelOpen, isFalse);

    // 2. 切到「主题」低矮面板：切换「古籍」暖纸并确认全局浮层上报 bottomPanelOpen = true
    await tester.tap(find.byKey(const Key('reader_tab_theme')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_mobile_panel_theme')), findsOneWidget);
    expect(controller.readerOverlayNotifier.value.bottomPanelOpen, isTrue);

    await tester.tap(find.byKey(const Key('reader_theme_vintagePaper')));
    await tester.pumpAndSettle();
    expect(controller.readerPreferencesNotifier.value.themePreset, ReaderThemePreset.vintagePaper);
    expect(find.byKey(const Key('reader_prefs_reset')), findsOneWidget);

    // 3. 切到「排版」低矮面板：调整边距、字体与首行缩进后恢复默认
    await tester.tap(find.byKey(const Key('reader_tab_typography')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_mobile_panel_typography')), findsOneWidget);
    await tester.tap(find.byKey(const Key('reader_margin_wide')));
    await tester.tap(find.byKey(const Key('reader_font_kai')));
    await tester.tap(find.byKey(const Key('reader_toggle_indent')));
    await tester.pumpAndSettle();
    expect(controller.readerPreferencesNotifier.value.marginPreset, ReaderMarginPreset.wide);
    expect(controller.readerPreferencesNotifier.value.fontFamily, ReaderFontFamily.kai);
    expect(controller.readerPreferencesNotifier.value.firstLineIndent, isFalse);
    await tester.tap(find.byKey(const Key('reader_prefs_reset')));
    await tester.pumpAndSettle();
    expect(controller.readerPreferencesNotifier.value, const ReaderPreferences());

    // 4. 切到「进度」面板：点击下一章跳到第 2 章，弹出「返回原进度 · 第 1 章」胶囊，点按回跳第 1 章
    await tester.tap(find.byKey(const Key('reader_tab_progress')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_mobile_panel_progress')), findsOneWidget);
    expect(find.byKey(const Key('reader_progress_slider')), findsOneWidget);

    await tester.tap(find.byKey(const Key('reader_next_chapter_button')));
    await tester.pumpAndSettle();
    expect(find.textContaining('第二章第一段正文内容'), findsOneWidget);
    expect(find.byKey(const Key('reader_return_origin_pill')), findsOneWidget);
    expect(find.text('返回原进度 · 第 1 章'), findsOneWidget);

    await tester.tap(find.text('返回原进度 · 第 1 章'));
    await tester.pumpAndSettle();
    expect(find.textContaining('第一章第一段正文内容'), findsOneWidget);
    expect(find.byKey(const Key('reader_return_origin_pill')), findsNothing);

    // 5. 切到「目录」面板：含「去底部」悬浮胶囊，跳到第 3 章后出现「返回原进度」并可手动关闭
    await tester.tap(find.byKey(const Key('reader_tab_toc')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_mobile_panel_toc')), findsOneWidget);
    expect(find.byKey(const Key('reader_toc_jump_pill')), findsOneWidget);
    await tester.tap(
      find.descendant(
        of: find.byKey(const Key('reader_mobile_panel_toc')),
        matching: find.text('第三章 审判'),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.textContaining('第三章第一段正文内容'), findsOneWidget);
    expect(find.byKey(const Key('reader_return_origin_pill')), findsOneWidget);
    await tester.tap(find.byKey(const Key('reader_return_origin_dismiss')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_return_origin_pill')), findsNothing);

    // 6. 切到「批注」面板：顶部书籍概览卡内包含「书籍手账」入口，点击遮罩关闭面板
    await tester.tap(find.byKey(const Key('reader_tab_notes')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_mobile_panel_notes')), findsOneWidget);
    expect(find.byKey(const Key('reader_book_detail_button')), findsOneWidget);

    await tester.tapAt(const Offset(215, 140));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_mobile_panel_notes')), findsNothing);
    expect(controller.readerOverlayNotifier.value.bottomPanelOpen, isFalse);
  });

  testWidgets('BookReaderPage: 点击划线批注弹出浮层叠卡（含原文引用、4 动作栏、双方批注与底部关闭钮）', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(430, 860);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    final api = FakePsyberApiClient();
    final controller = await _bootTestController(api);
    await controller.musicController.loadInitialState();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    const bookId = 'book_highlight_stack_step2';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '局外人',
      hasContent: true,
      format: 'epub',
      chapterCount: 2,
      totalChars: 2000,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章 海滩', charCount: 1000, paraCount: 2),
        HubBookChapterSummary(chapterIndex: 2, title: '第二章 审判', charCount: 1000, paraCount: 2),
      ],
    );
    api.hubBookChapters[bookId] = <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        totalChapters: 2,
        title: '第一章 海滩',
        paragraphs: const <String>[
          '这时候，周围只有阳光、寂静、泉水轻微的流动声和那三个音了。',
          '海面在烈日下泛起刺眼的银光。',
        ],
        notes: <HubNoteView>[
          HubNoteView(
            id: 'note_user_1',
            itemId: bookId,
            actor: 'user',
            noteType: 'note',
            quoteText: '阳光、寂静、泉水',
            body: '这一句非常有画面感',
            anchorOrder: encodeBookProgress(1, 0),
          ),
          HubNoteView(
            id: 'note_res_locked_1',
            itemId: bookId,
            actor: 'resident',
            noteType: 'note',
            quoteText: null,
            body: null,
            locked: true,
            anchorOrder: encodeBookProgress(1, 0),
          ),
          HubNoteView(
            id: 'note_user_other_sentence',
            itemId: bookId,
            actor: 'user',
            noteType: 'note',
            quoteText: '流动声和那三个音',
            body: '同段另一句的独立批注',
            anchorOrder: encodeBookProgress(1, 0),
          ),
          HubNoteView(
            id: 'note_user_other_para_short',
            itemId: bookId,
            actor: 'user',
            noteType: 'note',
            quoteText: '光',
            body: '跨段短词批注不应串入',
            anchorOrder: encodeBookProgress(1, 1),
          ),
        ],
      ),
      2: const HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 2,
        totalChapters: 2,
        title: '第二章 审判',
        paragraphs: <String>['第二章正文内容。', '第二章第二段。'],
      ),
    };

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '局外人',
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 已有正文下划线的已解锁批注不在段下堆放胶囊，保持正文纯净
    expect(find.text('这一句非常有画面感'), findsNothing);

    // 直接点击正文中的带批注下划线文字（「阳光、寂静、泉水」），弹出浮层叠卡
    final richTextFinder = find.byWidgetPredicate(
      (w) => w is RichText && w.text.toPlainText().contains('阳光、寂静、泉水'),
    );
    expect(richTextFinder, findsOneWidget);
    final richText = tester.widget<RichText>(richTextFinder);
    final plain = richText.text.toPlainText();
    final targetOffset = plain.indexOf('阳光、寂静、泉水') + 2;
    final renderParagraph = tester.renderObject(richTextFinder) as RenderParagraph;
    final charRect = renderParagraph
        .getBoxesForSelection(
          TextSelection(baseOffset: targetOffset, extentOffset: targetOffset + 1),
        )
        .first;
    final tapGlobal = renderParagraph.localToGlobal(
      Offset(charRect.left + 2, (charRect.top + charRect.bottom) / 2),
    );
    await tester.tapAt(tapGlobal);
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('reader_highlight_quote_card')), findsOneWidget);
    final stackDialog = find.byKey(const Key('reader_highlight_stack_dialog'));
    expect(find.text('阳光、寂静、泉水'), findsOneWidget);
    expect(find.text('这一句非常有画面感'), findsOneWidget);
    expect(find.byKey(const Key('reader_highlight_action_copy')), findsOneWidget);
    expect(find.byKey(const Key('reader_highlight_action_note')), findsOneWidget);
    expect(find.byKey(const Key('reader_highlight_action_excerpt')), findsOneWidget);
    expect(find.byKey(const Key('reader_highlight_action_chat')), findsOneWidget);
    expect(find.textContaining('共 2 条批注'), findsOneWidget);
    expect(
      find.descendant(of: stackDialog, matching: find.text('同段另一句的独立批注')),
      findsNothing,
    );
    expect(
      find.descendant(of: stackDialog, matching: find.text('跨段短词批注不应串入')),
      findsNothing,
    );
    expect(find.byKey(const Key('reader_highlight_stack_close')), findsOneWidget);

    // 在叠卡内原地拆阅防剧透批注，正文应在卡片内直接解锁呈现
    await tester.tap(find.descendant(of: stackDialog, matching: find.textContaining('点此拆阅')));
    await tester.pumpAndSettle();
    expect(
      find.descendant(of: stackDialog, matching: find.text('拆阅后的剧透批注正文')),
      findsOneWidget,
    );
    expect(find.textContaining('共 2 条批注'), findsOneWidget);

    // 点击底部圆形 × 关闭叠卡
    await tester.tap(find.byKey(const Key('reader_highlight_stack_close')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_highlight_quote_card')), findsNothing);
  });

  testWidgets('BookReaderPage: 目录面板「搜本书」全文检索命中并跳转后展示返回原进度', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(430, 860);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    final api = FakePsyberApiClient();
    final controller = await _bootTestController(api);
    await controller.musicController.loadInitialState();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    const bookId = 'book_search_step2';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '局外人',
      hasContent: true,
      format: 'epub',
      chapterCount: 3,
      totalChars: 3000,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章 起点', charCount: 1000, paraCount: 2),
        HubBookChapterSummary(chapterIndex: 2, title: '第二章 港口', charCount: 1000, paraCount: 2),
        HubBookChapterSummary(chapterIndex: 3, title: '第三章 尾声', charCount: 1000, paraCount: 2),
      ],
    );
    api.hubBookChapters[bookId] = const <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        totalChapters: 3,
        title: '第一章 起点',
        paragraphs: <String>['第一章第一段普通内容。', '第一章第二段普通内容。'],
      ),
      2: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 2,
        totalChapters: 3,
        title: '第二章 港口',
        paragraphs: <String>[
          '傍晚的雾气渐渐散开。',
          '海风拂过港口的灯塔，远处的汽笛低沉地响了一声。',
        ],
      ),
      3: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 3,
        totalChapters: 3,
        title: '第三章 尾声',
        paragraphs: <String>['第三章第一段内容。', '第三章第二段内容。'],
      ),
    };

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '局外人',
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 1. 打开底部「目录」面板，切换到「搜本书」
    await tester.tap(find.byKey(const Key('reader_tab_toc')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_toc_mode_search')), findsOneWidget);
    expect(find.byKey(const Key('reader_toc_mode_toc')), findsOneWidget);

    await tester.tap(find.byKey(const Key('reader_toc_mode_search')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_book_search_input')), findsOneWidget);

    // 2. 输入关键词并提交检索，验证命中计数与第二章条目
    await tester.enterText(find.byKey(const Key('reader_book_search_input')), '灯塔');
    await tester.testTextInput.receiveAction(TextInputAction.search);
    await tester.pumpAndSettle();

    expect(find.text('共找到 1 处'), findsOneWidget);
    expect(find.byKey(const Key('reader_book_search_hit_0')), findsOneWidget);
    expect(find.text('第 2 章 · 第 2 段'), findsOneWidget);

    // 3. 点击命中项，跳到第二章并弹出「返回原进度」胶囊
    await tester.tap(find.byKey(const Key('reader_book_search_hit_0')));
    await tester.pumpAndSettle();
    expect(find.textContaining('海风拂过港口的灯塔'), findsOneWidget);
    expect(find.byKey(const Key('reader_return_origin_pill')), findsOneWidget);

    // 4. 通过目录回到原进度所在章（第 1 章），胶囊应自动消失
    await tester.tap(find.byKey(const Key('reader_tab_toc')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('reader_toc_mode_toc')));
    await tester.pumpAndSettle();
    await tester.tap(
      find.descendant(
        of: find.byKey(const Key('reader_mobile_panel_toc')),
        matching: find.text('第一章 起点'),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.textContaining('第一章第一段普通内容'), findsOneWidget);
    expect(find.byKey(const Key('reader_return_origin_pill')), findsNothing);
  });

  testWidgets('BookReaderPage: 窄屏大字号与短屏横屏下底部面板无溢出', (tester) async {
    tester.view.physicalSize = const Size(320, 640);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    final api = FakePsyberApiClient();
    final controller = await _bootTestController(api);
    await controller.musicController.loadInitialState();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    const bookId = 'book_narrow_overflow_guard';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '局外人',
      hasContent: true,
      format: 'epub',
      chapterCount: 1,
      totalChars: 800,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章', charCount: 800, paraCount: 2),
      ],
    );
    api.hubBookChapters[bookId] = const <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        totalChapters: 1,
        title: '第一章',
        paragraphs: <String>['窄屏与大字号排版测试段落。', '第二段内容。'],
      ),
    };

    await tester.pumpWidget(
      MediaQuery(
        data: const MediaQueryData(
          size: Size(320, 640),
          textScaler: TextScaler.linear(1.35),
        ),
        child: MaterialApp(
          theme: PsyberTheme.light(),
          home: BookReaderPage(
            controller: controller,
            itemId: bookId,
            bookTitle: '局外人',
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('reader_tab_typography')));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);

    await tester.tap(find.byKey(const Key('reader_tab_theme')));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);

    // 切换短屏横屏尺寸验证进度与排版面板仍可滚动且无纵向溢出
    tester.view.physicalSize = const Size(640, 360);
    await tester.tap(find.byKey(const Key('reader_tab_typography')));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);

    await tester.tap(find.byKey(const Key('reader_tab_progress')));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  testWidgets('BookReaderPage: 同章搜书跳段、单章进度拖拽与失败切章不误弹返回胶囊', (tester) async {
    tester.view.physicalSize = const Size(430, 860);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    final api = _FlakyChapterApiClient(failChapter: 2);
    final controller = await _bootTestController(api);
    await controller.musicController.loadInitialState();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    const bookId = 'book_origin_edge_cases';
    final paras = List<String>.generate(
      12,
      (i) => i == 9 ? '第九段里藏着独一无二的钟楼回声。' : '第 ${i + 1} 段正文内容。',
    );
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '钟楼',
      hasContent: true,
      format: 'epub',
      chapterCount: 2,
      totalChars: 2400,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章 钟楼', charCount: 1200, paraCount: 12),
        HubBookChapterSummary(chapterIndex: 2, title: '第二章 失败章', charCount: 1200, paraCount: 6),
      ],
    );
    api.hubBookChapters[bookId] = <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        totalChapters: 2,
        title: '第一章 钟楼',
        paragraphs: paras,
      ),
      2: const HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 2,
        totalChapters: 2,
        title: '第二章 失败章',
        paragraphs: <String>['第二章第一段。'],
      ),
    };

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '钟楼',
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 1. 切到加载失败的第 2 章时，不应误弹「返回原进度」胶囊
    await tester.tap(find.byKey(const Key('reader_tab_toc')));
    await tester.pumpAndSettle();
    await tester.tap(
      find.descendant(
        of: find.byKey(const Key('reader_mobile_panel_toc')),
        matching: find.text('第二章 失败章'),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_return_origin_pill')), findsNothing);
    expect(controller.readerOverlayNotifier.value.returnOriginVisible, isFalse);

    // 恢复第 1 章
    api.failChapter = null;
    await tester.tap(find.text('重试'));
    await tester.pumpAndSettle();

    // 2. 同章「搜本书」长距离跳段应记录原进度并上报 returnOriginVisible = true
    await tester.tap(find.byKey(const Key('reader_tab_toc')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('reader_toc_mode_search')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('reader_book_search_input')), '钟楼回声');
    await tester.testTextInput.receiveAction(TextInputAction.search);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('reader_book_search_hit_0')));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('reader_return_origin_pill')), findsOneWidget);
    expect(controller.readerOverlayNotifier.value.returnOriginVisible, isTrue);

    // 3. 点击返回原进度回到章首并清除胶囊
    await tester.tap(find.byKey(const Key('reader_return_origin_pill')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_return_origin_pill')), findsNothing);
    expect(controller.readerOverlayNotifier.value.returnOriginVisible, isFalse);

    // 4. 章内拖动进度条松手后应跳到对应段落并出现返回胶囊
    await tester.tap(find.byKey(const Key('reader_tab_progress')));
    await tester.pumpAndSettle();
    final slider = find.byKey(const Key('reader_progress_slider'));
    await tester.drag(slider, const Offset(-40, 0));
    await tester.pumpAndSettle();
    final sliderWidget = tester.widget<Slider>(slider);
    sliderWidget.onChangeEnd?.call(0.42);
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_return_origin_pill')), findsOneWidget);
  });

  testWidgets('PsyberRootOverlayHost: bottomPanelOpen 隐藏双浮层且 returnOriginVisible 抬高气泡避让', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(360, 760);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    final api = FakePsyberApiClient();
    api.musicOverview = const MusicOverviewView(
      enabled: true,
      localTrackCount: 1,
      neteaseAuth: NeteaseAuthStatusView(enabled: false, isLoggedIn: false),
      state: MusicPlaybackStateView(
        soundTrackMode: 'music',
        isPlaying: false,
        currentTrack: MusicTrackView(
          id: 'local:calm.mp3',
          source: 'local',
          externalId: 'calm.mp3',
          title: '静夜伴读',
          artist: '本地曲库',
          streamUrl: '/api/v1/music/local/local%3Acalm.mp3/stream',
          durationSec: 120,
        ),
      ),
    );
    final controller = await _bootTestController(api);
    await controller.musicController.loadInitialState();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    final navKey = GlobalKey<NavigatorState>();
    await tester.pumpWidget(
      MaterialApp(
        navigatorKey: navKey,
        theme: PsyberTheme.light(),
        builder: (context, child) => PsyberRootOverlayHost(
          controller: controller,
          navigatorKey: navKey,
          child: child ?? const SizedBox.shrink(),
        ),
        home: const Scaffold(body: SizedBox.expand()),
      ),
    );
    await tester.pumpAndSettle();

    controller.updateReaderOverlayState(
      const ReaderOverlayState(
        active: true,
        bottomBarVisible: true,
        returnOriginVisible: false,
      ),
    );
    await tester.pumpAndSettle();
    final baseBubbleTop =
        tester.getTopLeft(find.byKey(const Key('chat_float_bubble_button'))).dy;

    // 出现返回原进度胶囊时，气泡应明显上移避让
    controller.updateReaderOverlayState(
      const ReaderOverlayState(
        active: true,
        bottomBarVisible: true,
        returnOriginVisible: true,
      ),
    );
    await tester.pumpAndSettle();
    final liftedBubbleTop =
        tester.getTopLeft(find.byKey(const Key('chat_float_bubble_button'))).dy;
    expect(liftedBubbleTop, lessThan(baseBubbleTop - 30));

    // 展开移动端底部面板时，气泡与迷你唱片胶囊均自动隐藏
    controller.updateReaderOverlayState(
      const ReaderOverlayState(
        active: true,
        bottomBarVisible: true,
        bottomPanelOpen: true,
        returnOriginVisible: true,
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsNothing);
    expect(find.byKey(const Key('music_mini_capsule')), findsNothing);
  });

  testWidgets('BookReaderPage: 目录多级缩进折叠与旧批注跨段引用自动吸附下划线', (tester) async {
    tester.view.physicalSize = const Size(430, 860);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    final controller = await _bootTestController(api);
    await controller.musicController.loadInitialState();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    const bookId = 'book_toc_depth_and_quote_match';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '局外人',
      hasContent: true,
      format: 'epub',
      chapterCount: 4,
      totalChars: 2000,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '局外人', charCount: 20, paraCount: 1, depth: 0),
        HubBookChapterSummary(chapterIndex: 2, title: '第一部', charCount: 800, paraCount: 2, depth: 1),
        HubBookChapterSummary(chapterIndex: 3, title: '二', charCount: 600, paraCount: 2, depth: 2),
        HubBookChapterSummary(chapterIndex: 4, title: '西绪福斯神话', charCount: 580, paraCount: 2, depth: 0),
      ],
    );
    api.hubBookChapters[bookId] = <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        totalChapters: 4,
        title: '局外人',
        paragraphs: const <String>[
          '第一段讲述睡眠与时间。',
          '无论如何，我觉得那个旅客有点自作自受，永远也不应该演戏。',
        ],
        notes: <HubNoteView>[
          HubNoteView(
            id: 'note_off_by_one',
            itemId: bookId,
            actor: 'resident',
            noteType: 'note',
            quoteText: '永远也不应该演戏',
            body: '这一章最锋利的针眼藏在这张发黄的旧报纸里。',
            // 故意落在第 0 段，验证自动吸附到第 1 段原文
            anchorOrder: encodeBookProgress(1, 0),
          ),
        ],
      ),
    };

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '局外人',
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 1. 旧批注自动吸附到第 2 段下划线且不留段下胶囊；直接点下划线弹出浮层叠卡
    expect(find.textContaining('这一章最锋利的针眼'), findsNothing);
    final quoteRichFinder = find.byWidgetPredicate(
      (w) => w is RichText && w.text.toPlainText().contains('永远也不应该演戏'),
    );
    expect(quoteRichFinder, findsOneWidget);
    final quoteRich = tester.widget<RichText>(quoteRichFinder);
    final quoteOffset = quoteRich.text.toPlainText().indexOf('永远也不应该演戏') + 2;
    final quoteRender = tester.renderObject(quoteRichFinder) as RenderParagraph;
    final quoteBox = quoteRender
        .getBoxesForSelection(
          TextSelection(baseOffset: quoteOffset, extentOffset: quoteOffset + 1),
        )
        .first;
    await tester.tapAt(
      quoteRender.localToGlobal(
        Offset(quoteBox.left + 2, (quoteBox.top + quoteBox.bottom) / 2),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_highlight_quote_card')), findsOneWidget);
    expect(find.textContaining('这一章最锋利的针眼'), findsOneWidget);
    await tester.tap(find.byKey(const Key('reader_highlight_stack_close')));
    await tester.pumpAndSettle();

    // 2. 打开目录面板：子级相对父级明显缩进，且点击折叠箭头可收起/展开子项
    await tester.tap(find.byKey(const Key('reader_tab_toc')));
    await tester.pumpAndSettle();
    final topX = tester.getTopLeft(
      find.descendant(
        of: find.byKey(const Key('reader_toc_item_1')),
        matching: find.text('局外人'),
      ),
    ).dx;
    final childX = tester.getTopLeft(
      find.descendant(
        of: find.byKey(const Key('reader_toc_item_2')),
        matching: find.text('第一部'),
      ),
    ).dx;
    final grandChildX = tester.getTopLeft(
      find.descendant(
        of: find.byKey(const Key('reader_toc_item_3')),
        matching: find.text('二'),
      ),
    ).dx;
    expect(childX, greaterThan(topX));
    expect(grandChildX, greaterThan(childX));

    // 点击「局外人」左侧折叠箭头，收起「第一部」「二」，保留同级「西绪福斯神话」
    await tester.tap(find.byKey(const Key('reader_toc_toggle_1')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_toc_item_2')), findsNothing);
    expect(find.byKey(const Key('reader_toc_item_3')), findsNothing);
    expect(find.byKey(const Key('reader_toc_item_4')), findsOneWidget);
  });

  testWidgets('TOC renders same-chapter fragment sub-entries and jumps to targetPara',
      (tester) async {
    tester.view.physicalSize = const Size(430, 860);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    final controller = await _bootTestController(api);
    await controller.musicController.loadInitialState();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    const bookId = 'book_toc_frag';
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '局外人',
      format: 'epub',
      hasContent: true,
      chapterCount: 2,
      totalChars: 600,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一部', charCount: 400, paraCount: 3, depth: 0),
        HubBookChapterSummary(chapterIndex: 2, title: '二', charCount: 200, paraCount: 2, depth: 1),
      ],
      tocEntries: <HubBookTocEntry>[
        HubBookTocEntry(title: '第一部', chapterIndex: 1, paraIndex: 0, depth: 0),
        HubBookTocEntry(title: '一', chapterIndex: 1, paraIndex: 1, depth: 1),
        HubBookTocEntry(title: '二', chapterIndex: 2, paraIndex: 0, depth: 1),
      ],
    );
    api.hubBookChapters[bookId] = <int, HubBookChapterDetail>{
      1: const HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        title: '第一部',
        charCount: 400,
        paraCount: 3,
        totalChapters: 2,
        paragraphs: <String>['第一部', '一', '今天，妈妈死了。也许是在昨天，我搞不清。'],
        notes: <HubNoteView>[],
      ),
      2: const HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 2,
        title: '二',
        charCount: 200,
        paraCount: 2,
        totalChapters: 2,
        paragraphs: <String>['二', '醒来后我才明白为什么老板不高兴。'],
        notes: <HubNoteView>[],
      ),
    };

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '局外人',
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 打开移动端子目录面板
    await tester.tap(find.byKey(const Key('reader_tab_toc')));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('reader_toc_item_1')), findsOneWidget);
    expect(find.byKey(const Key('reader_toc_item_1_p1')), findsOneWidget);
    expect(find.byKey(const Key('reader_toc_item_2')), findsOneWidget);

    // 折叠「第一部」同时隐藏同章子条目「一」和下章「二」
    await tester.tap(find.byKey(const Key('reader_toc_toggle_1')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_toc_item_1_p1')), findsNothing);
    expect(find.byKey(const Key('reader_toc_item_2')), findsNothing);

    // 展开后点击「一」应顺利收起目录并停留在第 1 章
    await tester.tap(find.byKey(const Key('reader_toc_toggle_1')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('reader_toc_item_1_p1')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('reader_toc_item_1_p1')), findsNothing);
  });

  testWidgets('ReaderNoteDialog 必填引文校验与同段锁定批注不串卡', (tester) async {
    // 1. ReaderNoteDialog 清空引文点保存时拦截并提示，不关闭弹窗
    ({String body, String quote, String noteType, bool spoilerGuard})? result;
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Builder(
          builder: (ctx) => Scaffold(
            body: TextButton(
              onPressed: () async {
                result = await showDialog<
                    ({String body, String quote, String noteType, bool spoilerGuard})?>(
                  context: ctx,
                  builder: (_) => const ReaderNoteDialog(
                    chapterIndex: 1,
                    paraIndex: 0,
                    initialQuote: '保留这段原句',
                    initialNoteType: 'note',
                  ),
                );
              },
              child: const Text('打开弹窗'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('打开弹窗'));
    await tester.pumpAndSettle();
    expect(find.text('引用原文（必填）'), findsOneWidget);
    final fields = find.byType(TextField);
    await tester.enterText(fields.at(0), '   ');
    await tester.enterText(fields.at(1), '一条心得');
    await tester.tap(find.text('保存'));
    await tester.pumpAndSettle();
    expect(find.text('书房批注需要填写正文引文'), findsOneWidget);
    expect(result, isNull);
    await tester.enterText(fields.at(0), '保留这段原句');
    await tester.tap(find.text('保存'));
    await tester.pumpAndSettle();
    expect(result?.quote, '保留这段原句');
    expect(result?.body, '一条心得');

    // 2. 同段中不同句子的有引文锁定批注不应混入普通划线叠卡
    tester.view.physicalSize = const Size(430, 860);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });
    const bookId = 'book_no_locked_bleed';
    final api = FakePsyberApiClient();
    final controller = await _bootTestController(api);
    api.hubBookTocs[bookId] = const HubBookTocView(
      itemId: bookId,
      title: '防串卡测试书',
      hasContent: true,
      chapterCount: 1,
      totalChars: 60,
      chapters: <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章', charCount: 60, paraCount: 1),
      ],
    );
    api.hubBookChapters[bookId] = <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: bookId,
        chapterIndex: 1,
        totalChapters: 1,
        title: '第一章',
        paragraphs: const <String>['窗外的海面很平静，而灯塔深处藏着另一个秘密。'],
        notes: <HubNoteView>[
          HubNoteView(
            id: 'note_unlocked_left',
            itemId: bookId,
            actor: 'user',
            noteType: 'note',
            quoteText: '窗外的海面很平静',
            body: '平静开头很舒服',
            anchorOrder: encodeBookProgress(1, 0),
          ),
          HubNoteView(
            id: 'note_locked_right',
            itemId: bookId,
            actor: 'resident',
            noteType: 'note',
            quoteText: '灯塔深处藏着另一个秘密',
            body: null,
            locked: true,
            spoilerGuard: true,
            anchorOrder: encodeBookProgress(1, 0),
          ),
        ],
      ),
    };

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: BookReaderPage(
          controller: controller,
          itemId: bookId,
          bookTitle: '防串卡测试书',
        ),
      ),
    );
    await tester.pumpAndSettle();

    final richTextFinder = find.byWidgetPredicate(
      (w) => w is RichText && w.text.toPlainText().contains('窗外的海面很平静'),
    );
    final richText = tester.widget<RichText>(richTextFinder);
    final plain = richText.text.toPlainText();
    final targetOffset = plain.indexOf('窗外的海面很平静') + 2;
    final renderParagraph = tester.renderObject(richTextFinder) as RenderParagraph;
    final charRect = renderParagraph
        .getBoxesForSelection(
          TextSelection(baseOffset: targetOffset, extentOffset: targetOffset + 1),
        )
        .first;
    await tester.tapAt(
      renderParagraph.localToGlobal(
        Offset(charRect.left + 2, (charRect.top + charRect.bottom) / 2),
      ),
    );
    await tester.pumpAndSettle();

    final stackDialog = find.byKey(const Key('reader_highlight_stack_dialog'));
    expect(stackDialog, findsOneWidget);
    expect(find.descendant(of: stackDialog, matching: find.text('平静开头很舒服')), findsOneWidget);
    expect(find.textContaining('共 1 条批注'), findsOneWidget);
    expect(find.descendant(of: stackDialog, matching: find.textContaining('点此拆阅')), findsNothing);
  });
}

class _FlakyChapterApiClient extends FakePsyberApiClient {
  _FlakyChapterApiClient({this.failChapter});

  int? failChapter;

  @override
  Future<HubBookChapterDetail> getHubBookChapter(
    ConnectionProfile profile,
    String itemId,
    int chapterIndex,
  ) async {
    if (failChapter == chapterIndex) {
      throw const ApiException(
        statusCode: 500,
        code: 'CHAPTER_FAIL',
        message: '章节加载失败',
      );
    }
    return super.getHubBookChapter(profile, itemId, chapterIndex);
  }
}

class _FlakyBookImportApiClient extends FakePsyberApiClient {
  _FlakyBookImportApiClient({required Set<String> failOnceFilenames})
      : _remainingFailures = Set<String>.from(failOnceFilenames);

  final Set<String> _remainingFailures;

  @override
  Future<HubItemSummary> importHubBook(
    ConnectionProfile profile, {
    List<int>? bytes,
    String? filename,
    String? localFilePath,
    String? itemId,
    String? title,
    String? creator,
    String? status,
  }) async {
    if (filename != null && _remainingFailures.remove(filename)) {
      throw const ApiException(
        statusCode: 422,
        code: 'INVALID_BOOK',
        message: '解析失败',
      );
    }
    return super.importHubBook(
      profile,
      bytes: bytes,
      filename: filename,
      localFilePath: localFilePath,
      itemId: itemId,
      title: title,
      creator: creator,
      status: status,
    );
  }
}
