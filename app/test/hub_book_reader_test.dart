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

  test('书房进度坐标编解码边界正确', () {
    expect(encodeBookProgress(0, 0), 0);
    expect(encodeBookProgress(1, 0), 100000);
    expect(encodeBookProgress(3, 12), 300012);
    expect(decodeBookProgress(0), (chapterIndex: 0, paraIndex: 0));
    expect(decodeBookProgress(300012), (chapterIndex: 3, paraIndex: 12));
  });
}
