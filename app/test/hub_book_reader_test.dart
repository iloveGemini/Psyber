import 'dart:convert';

import 'package:flutter/material.dart';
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
    expect(find.text('Psyber · 摘录'), findsOneWidget);
    expect(find.text('Psyber'), findsOneWidget);

    // 2. 取名后实时切换为居民名（Nova），不再出现 Psyber
    controller.identityNotifier.value = const IdentityInfo(
      residentName: 'Nova',
      named: true,
    );
    await tester.pumpAndSettle();

    expect(find.text('Nova 第 7 章'), findsOneWidget);
    expect(find.text('Nova · 摘录'), findsOneWidget);
    expect(find.text('Nova'), findsOneWidget);
    expect(find.text('Psyber 第 7 章'), findsNothing);
    expect(find.text('Psyber · 摘录'), findsNothing);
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

    // 1. 音乐胶囊在阅读器中可见且展示当前曲目，且宽屏不挂载移动端轻量页眉/页脚
    expect(find.byKey(const Key('music_mini_capsule')), findsOneWidget);
    expect(find.text('夜雨伴读'), findsOneWidget);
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

    final capsuleFinder = find.byKey(const Key('music_mini_capsule'));
    expect(capsuleFinder, findsOneWidget);
    final normalTop = tester.getTopLeft(capsuleFinder).dy;

    // 进入多选模式后，胶囊应自动上移避让底部多选条
    await tester.tap(find.byKey(const Key('reader_multiselect_toggle')));
    await tester.pumpAndSettle();
    final multiSelectTop = tester.getTopLeft(capsuleFinder).dy;
    expect(multiSelectTop, lessThan(normalTop));

    // 退出多选模式后，胶囊回落到常态位置
    await tester.tap(find.byKey(const Key('reader_multiselect_done')));
    await tester.pumpAndSettle();
    expect(tester.getTopLeft(capsuleFinder).dy, closeTo(normalTop, 0.5));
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
