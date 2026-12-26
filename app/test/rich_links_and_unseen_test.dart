import 'dart:async';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/chat/widgets/silence_line.dart';
import 'package:psyber_app/features/chat/widgets/turn_journal_card.dart';
import 'package:psyber_app/features/hub/hub_models.dart';
import 'package:psyber_app/features/hub/shelf_detail_page.dart';
import 'package:psyber_app/features/shell/room_shell.dart';
import 'package:psyber_app/features/space/desk_page.dart';
import 'package:psyber_app/features/space/space_models.dart';
import 'package:psyber_app/shared/link_opener.dart';
import 'package:psyber_app/shared/rich_message_text.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart' show FakePsyberApiClient;

void main() {
  test('parsePsyberLink 安全放行网页/书桌/架子链接并拦截危险或越界协议', () {
    final ext = parsePsyberLink('https://example.com/article?id=42');
    expect(ext.kind, PsyberLinkKind.externalUrl);
    expect(ext.url, 'https://example.com/article?id=42');

    final desk = parsePsyberLink('psyber://desk/notes/%E5%91%A8%E6%9C%AB.md');
    expect(desk.kind, PsyberLinkKind.deskFile);
    expect(desk.deskPath, 'notes/周末.md');

    final deskRawUnicode = parsePsyberLink(
      'psyber://desk/bedtime-stories/2026-12-22-刮薄的旧木牌、红铅笔与十五分钟的双拼玉米.md',
    );
    expect(deskRawUnicode.kind, PsyberLinkKind.deskFile);
    expect(
      deskRawUnicode.deskPath,
      'bedtime-stories/2026-12-22-刮薄的旧木牌、红铅笔与十五分钟的双拼玉米.md',
    );

    final deskMixedEncoded = parsePsyberLink(
      'psyber://desk/notes/周末%20清单.md',
    );
    expect(deskMixedEncoded.kind, PsyberLinkKind.deskFile);
    expect(deskMixedEncoded.deskPath, 'notes/周末 清单.md');

    final deskWithQuery = parsePsyberLink('psyber://desk/notes/todo.md?v=1#top');
    expect(deskWithQuery.kind, PsyberLinkKind.deskFile);
    expect(deskWithQuery.deskPath, 'notes/todo.md');

    final hub = parsePsyberLink('psyber://hub/01JXYZ_ITEM99');
    expect(hub.kind, PsyberLinkKind.hubItem);
    expect(hub.hubItemId, '01JXYZ_ITEM99');

    expect(parsePsyberLink('file:///etc/passwd').kind, PsyberLinkKind.invalid);
    expect(parsePsyberLink('javascript:alert(1)').kind, PsyberLinkKind.invalid);
    expect(parsePsyberLink('psyber://private/secret.md').kind, PsyberLinkKind.invalid);
    expect(parsePsyberLink('psyber://desk/../credentials.json').kind, PsyberLinkKind.invalid);
    expect(parsePsyberLink('psyber://desk/%2e%2e/credentials.json').kind, PsyberLinkKind.invalid);
    expect(parsePsyberLink('psyber://desk/中文/%2e%2e/secret.md').kind, PsyberLinkKind.invalid);
    expect(parsePsyberLink('psyber://desk/.hidden').kind, PsyberLinkKind.invalid);
    expect(parsePsyberLink('psyber://hub/../bad').kind, PsyberLinkKind.invalid);
    expect(parsePsyberLink('https://example.com/a\nb').kind, PsyberLinkKind.invalid);
  });

  testWidgets('RichMessageText 解析 Markdown 链接与裸网址、不误伤行内代码并触发点击回调', (tester) async {
    final tapped = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: PsyberLinkScope(
            onOpenLink: tapped.add,
            child: const RichMessageText(
              text:
                  '去看看 [周末清单](psyber://desk/todo.md)、[刮薄的旧木牌、红铅笔与十五分钟的双拼玉米](psyber://desk/bedtime-stories/2026-12-22-刮薄的旧木牌、红铅笔与十五分钟的双拼玉米.md)、**[粗体条目](psyber://hub/hub_1)** 和 [百科](https://en.wikipedia.org/wiki/Foo_(bar))，参考(https://example.com/news) 或 https://en.wikipedia.org/wiki/Baz_(qux)。行内代码 `[忽略](https://ignored.test)` 不变链接。',
            ),
          ),
        ),
      ),
    );
    await tester.pump();

    // 回归 flutter#196761：RichMessageText 走 SelectionArea + Text.rich，避免 macOS 输入法/AX 下流式更新闪退
    expect(find.byType(SelectableText), findsNothing);
    final rich = tester.widget<Text>(
      find.descendant(
        of: find.byType(RichMessageText),
        matching: find.byType(Text),
      ).first,
    );
    final rootSpan = rich.textSpan!;
    final links = <(String, TapGestureRecognizer)>[];
    rootSpan.visitChildren((span) {
      if (span is TextSpan && span.recognizer is TapGestureRecognizer) {
        links.add((span.text ?? '', span.recognizer! as TapGestureRecognizer));
      }
      return true;
    });

    expect(links.map((e) => e.$1).toList(), <String>[
      '周末清单',
      '刮薄的旧木牌、红铅笔与十五分钟的双拼玉米',
      '粗体条目',
      '百科',
      'https://example.com/news',
      'https://en.wikipedia.org/wiki/Baz_(qux)',
    ]);
    for (final item in links) {
      item.$2.onTap?.call();
    }
    expect(tapped, <String>[
      'psyber://desk/todo.md',
      'psyber://desk/bedtime-stories/2026-12-22-刮薄的旧木牌、红铅笔与十五分钟的双拼玉米.md',
      'psyber://hub/hub_1',
      'https://en.wikipedia.org/wiki/Foo_(bar)',
      'https://example.com/news',
      'https://en.wikipedia.org/wiki/Baz_(qux)',
    ]);
  });

  testWidgets('WakeActivityLine 展示 hub/music/image 中文活动痕；TurnJournalCard 展示外发 MCP 脱敏预览', (tester) async {
    expect(
      formatWakeActivitySummary(const <String>['hub', 'music', 'image']),
      '翻了翻双人架子、在唱片角挑了挑歌、画了张图',
    );

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: const Scaffold(
          body: TurnJournalCard(
            thinking: '',
            summaryTools: <ToolSummaryItem>[
              ToolSummaryItem(
                name: 'mcp.github.create_issue',
                label: '调用了外部工具 github/create_issue',
                ok: true,
                detail: 'title: 测试反馈 · repo: psyber/demo',
              ),
            ],
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.tap(find.byKey(const Key('thinking_toggle')));
    await tester.pumpAndSettle();
    expect(find.text('调用了外部工具 github/create_issue'), findsWidgets);
    expect(find.text('title: 测试反馈 · repo: psyber/demo'), findsOneWidget);
  });

  testWidgets('RoomShell 展示书桌/架子未看角标，DeskPage/ShelfPage 展示条目未看红点且聊天内链接可跳转', (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    api.spaceUnseen = const SpaceUnseenSummary(
      deskCount: 2,
      hubCount: 1,
      screenUnseen: 1,
      deskPaths: <String>['todo.md', 'note.md'],
      hubItemIds: <String>['hub_1'],
    );
    api.deskOverview = const DeskOverview(
      unseenCount: 2,
      items: <DeskNoteSummary>[
        DeskNoteSummary(
          path: 'todo.md',
          title: '周末清单',
          kind: 'note',
          author: 'resident',
          pinned: false,
          excerpt: '逛书店',
          createdAt: 1000,
          updatedAt: 2000,
          hasUnreadUpdate: true,
        ),
      ],
    );
    api.hubItems = const <HubItemSummary>[
      HubItemSummary(
        item: HubItemRecord(
          id: 'hub_1',
          kind: 'screen',
          title: '星际穿越',
          year: 2014,
        ),
        noteCount: 1,
        hasUnreadUpdate: true,
        unreadReason: 'note',
      ),
    ];
    api.hubDetails['hub_1'] = const HubItemDetail(
      item: HubItemRecord(
        id: 'hub_1',
        kind: 'screen',
        title: '星际穿越',
        year: 2014,
      ),
    );
    api.history = const <TimelineItem>[
      TimelineItem(
        id: 'msg-link-1',
        seq: 1,
        sessionId: 'sess-1',
        role: 'assistant',
        kind: 'chat',
        content: '刚在架子的 [《星际穿越》](psyber://hub/hub_1) 写了条影评。',
        createdAt: 1700000000000,
      ),
    ];

    final storage = MemorySessionStorage();
    await storage.save(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:3847',
        token: 'tok-1',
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

    // 左侧栏「书桌」「影院」显示按品类拆分的未看数字角标
    expect(
      find.descendant(
        of: find.byKey(const Key('open_desk_entry')),
        matching: find.text('2'),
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

    // 切到书桌看到红点
    await tester.tap(find.byKey(const Key('open_desk_entry')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('desk_unread_todo.md')), findsOneWidget);

    // 切到影院看到「新批注」红点标
    await tester.tap(find.byKey(const Key('open_cinema_entry')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('hub_unread_hub_1')), findsOneWidget);
    expect(find.text('新批注'), findsOneWidget);

    // 回到对话点击正文里的 psyber://hub/hub_1 链接直接跳转 ShelfDetailPage
    await tester.tap(find.byKey(const Key('nav_chat_entry')));
    await tester.pumpAndSettle();
    final msgRich = tester.widget<Text>(
      find.descendant(
        of: find.byType(RichMessageText),
        matching: find.byType(Text),
      ).first,
    );
    TapGestureRecognizer? hubLinkTap;
    msgRich.textSpan!.visitChildren((span) {
      if (span is TextSpan && span.text == '《星际穿越》' && span.recognizer is TapGestureRecognizer) {
        hubLinkTap = span.recognizer! as TapGestureRecognizer;
      }
      return true;
    });
    expect(hubLinkTap, isNotNull);
    hubLinkTap!.onTap?.call();
    await tester.pumpAndSettle();
    expect(find.byType(ShelfDetailPage), findsOneWidget);
    expect(find.text('星际穿越'), findsWidgets);

    // 验证 openPsyberLink 也能直达 DeskPage
    unawaited(
      openPsyberLink(
        tester.element(find.byType(ShelfDetailPage)),
        controller,
        'psyber://desk/todo.md',
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byType(DeskPage), findsOneWidget);
  });

  testWidgets('置顶清单卡片后台拉取勾选项使用 markSeen=false，不误消书桌未看红点与角标', (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    api.spaceUnseen = const SpaceUnseenSummary(
      deskCount: 1,
      deskPaths: <String>['pinned-todo.md'],
    );
    api.deskOverview = const DeskOverview(
      unseenCount: 1,
      items: <DeskNoteSummary>[
        DeskNoteSummary(
          path: 'pinned-todo.md',
          title: '置顶待办',
          kind: 'checklist',
          author: 'resident',
          pinned: true,
          excerpt: '买牛奶',
          createdAt: 1000,
          updatedAt: 2000,
          hasUnreadUpdate: true,
        ),
      ],
    );
    api.deskDetails['pinned-todo.md'] = const DeskNoteDetail(
      path: 'pinned-todo.md',
      title: '置顶待办',
      kind: 'checklist',
      author: 'resident',
      pinned: true,
      excerpt: '买牛奶',
      createdAt: 1000,
      updatedAt: 2000,
      content: '- [ ] 买牛奶\n- [x] 取快递',
      raw: '- [ ] 买牛奶\n- [x] 取快递',
    );

    final storage = MemorySessionStorage();
    await storage.save(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:3847',
        token: 'tok-1',
        deviceId: 'dev-1',
        deviceName: 'Mac',
        instanceId: 'inst-test-002',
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

    // 虽然 RoomShell 的 IndexedStack 已预挂载 DeskPage 且置顶清单卡片已拉取勾选项，但必须走 markSeen=false
    expect(
      api.deskFileReadCalls,
      contains((path: 'pinned-todo.md', markSeen: false)),
    );
    expect(controller.deskUnseenCountNotifier.value, 1);
    expect(
      find.descendant(
        of: find.byKey(const Key('open_desk_entry')),
        matching: find.text('1'),
      ),
      findsOneWidget,
    );
  });
}
