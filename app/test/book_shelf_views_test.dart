import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:psyber_app/features/hub/book_shelf_views.dart';
import 'package:psyber_app/features/hub/hub_models.dart';
import 'package:psyber_app/shared/rich_message_text.dart';
import 'package:psyber_app/shared/theme.dart';

HubItemSummary _makeBook({
  required String id,
  required String title,
  String status = 'doing',
  int chapterCount = 12,
  int totalChars = 120000,
  bool hasUnread = false,
  HubBookSpineStyle? spineStyle,
}) {
  return HubItemSummary(
    item: HubItemRecord(
      id: id,
      kind: 'book',
      title: title,
      creator: '作者',
      bookHasContent: true,
      bookFormat: 'epub',
      chapterCount: chapterCount,
      bookTotalChars: totalChars,
      bookSpineStyle: spineStyle,
    ),
    userParticipant: HubParticipantRecord(
      itemId: id,
      actor: 'user',
      status: status,
      progressValue: 200000,
      progressLabel: '25%',
    ),
    noteCount: 1,
    hasUnreadUpdate: hasUnread,
    unreadReason: hasUnread ? 'note' : null,
  );
}

void main() {
  test('extractInlineMediaHashes 跳过围栏代码块中的 media:<hash> 示例', () {
    final realHash = 'a' * 64;
    final sampleHash = 'b' * 64;
    final md = [
      '正文插画：![真图](media:$realHash)',
      '```markdown',
      '![示例图](media:$sampleHash)',
      '[image:media:$sampleHash|示例]',
      '```',
      '结尾文字。',
    ].join('\n');
    expect(extractInlineMediaHashes(md), <String>{realHash});
  });

  testWidgets('BookShelfToolbar 在宽屏切换封面/书脊/列表三种视图', (tester) async {
    final ctrl = TextEditingController();
    addTearDown(ctrl.dispose);
    var mode = BookShelfViewMode.shelf;

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: SizedBox(
            width: 900,
            child: StatefulBuilder(
              builder: (_, setState) => BookShelfToolbar(
                searchController: ctrl,
                statusFilter: null,
                viewMode: mode,
                statusCounts: const <String, int>{'doing': 2},
                totalCount: 2,
                onStatusSelected: (_) {},
                onSearchSubmitted: () {},
                onSearchCleared: () {},
                onViewModeChanged: (next) => setState(() => mode = next),
              ),
            ),
          ),
        ),
      ),
    );

    await tester.tap(find.byKey(const Key('book_shelf_view_spine')));
    await tester.pumpAndSettle();
    expect(mode, BookShelfViewMode.spine);

    await tester.tap(find.byKey(const Key('book_shelf_view_list')));
    await tester.pumpAndSettle();
    expect(mode, BookShelfViewMode.list);

    await tester.tap(find.byKey(const Key('book_shelf_view_shelf')));
    await tester.pumpAndSettle();
    expect(mode, BookShelfViewMode.shelf);
  });

  testWidgets('BookSpineShelfView 桌面端悬停不跳动，点选切预览、再点打开阅读', (tester) async {
    final books = <HubItemSummary>[
      _makeBook(
        id: 'b1',
        title: '局外人',
        spineStyle: const HubBookSpineStyle(
          pattern: 'obi',
          primaryColor: '#2B6E82',
          secondaryColor: '#F0ECE2',
          splitRatio: 0.72,
        ),
      ),
      _makeBook(
        id: 'b2',
        title: '悉达多',
        hasUnread: true,
        spineStyle: const HubBookSpineStyle(
          pattern: 'gradient',
          primaryColor: '#8CA8B8',
          secondaryColor: '#6D8A74',
          tertiaryColor: '#3B5A46',
        ),
      ),
    ];

    final openedIds = <String>[];
    final detailIds = <String>[];

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: SingleChildScrollView(
            padding: const EdgeInsets.all(20),
            child: SizedBox(
              width: 820,
              child: BookSpineShelfView(
                items: books,
                residentName: 'Psyber',
                resolveCoverUrl: (_) => null,
                authToken: 'tok',
                inlinePreview: true,
                onPrimaryTap: (s) => openedIds.add(s.item.id),
                onOpenDetail: (s) => detailIds.add(s.item.id),
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 默认选中第一本的预览卡
    expect(find.byKey(const Key('hub_item_card_b1')), findsOneWidget);
    expect(find.byKey(const Key('hub_item_card_b2')), findsNothing);

    // 悬停到第二本书脊上不会自动切走预览卡，防止邻行上下跳动
    final mouse = await tester.createGesture(kind: PointerDeviceKind.mouse);
    await mouse.addPointer(location: Offset.zero);
    addTearDown(mouse.removePointer);
    final b2Spine = find.text('悉');
    await mouse.moveTo(tester.getCenter(b2Spine));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('hub_item_card_b1')), findsOneWidget);
    expect(find.byKey(const Key('hub_item_card_b2')), findsNothing);

    // 第一次点击选中第二本并展开预览卡
    await tester.tap(b2Spine);
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('hub_item_card_b2')), findsOneWidget);
    expect(openedIds, isEmpty);

    // 再次点击已选中的第二本书脊才触发打开
    await tester.tap(b2Spine);
    await tester.pumpAndSettle();
    expect(openedIds, <String>['b2']);

    // 预览卡手账按钮回调正常
    await tester.tap(find.byKey(const Key('hub_book_detail_b2')));
    await tester.pumpAndSettle();
    expect(detailIds, <String>['b2']);
  });

  testWidgets('BookCoverShelfGrid 与 BookRefinedListView 正常渲染并响应主点击与手账入口', (tester) async {
    final book = _makeBook(id: 'b-grid', title: '阿勒泰的角落', hasUnread: true);
    final opened = <String>[];
    final details = <String>[];

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: SingleChildScrollView(
            child: Column(
              children: [
                BookCoverShelfGrid(
                  items: <HubItemSummary>[book],
                  residentName: 'Psyber',
                  resolveCoverUrl: (_) => null,
                  authToken: 'tok',
                  onPrimaryTap: (s) => opened.add('grid:${s.item.id}'),
                  onOpenDetail: (s) => details.add('grid:${s.item.id}'),
                  onContextMenu: (_, __, ___) {},
                ),
                BookRefinedListView(
                  items: <HubItemSummary>[book],
                  residentName: 'Psyber',
                  resolveCoverUrl: (_) => null,
                  authToken: 'tok',
                  onPrimaryTap: (s) => opened.add('list:${s.item.id}'),
                  onOpenDetail: (s) => details.add('list:${s.item.id}'),
                  onContextMenu: (_, __, ___) {},
                ),
              ],
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('hub_item_card_b-grid')), findsNWidgets(2));
    expect(find.byKey(const Key('hub_unread_b-grid')), findsNWidgets(2));
    await tester.tap(find.byKey(const Key('hub_item_card_b-grid')).first);
    await tester.tap(find.byKey(const Key('hub_item_card_b-grid')).last);
    await tester.tap(find.byKey(const Key('hub_book_detail_b-grid')).last);
    await tester.pumpAndSettle();

    expect(opened, <String>['grid:b-grid', 'list:b-grid']);
    expect(details, <String>['list:b-grid']);
  });
}
