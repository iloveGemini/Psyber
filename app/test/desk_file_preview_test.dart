import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/media/file_preview_bridge.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/chat/widgets/desk_card.dart';
import 'package:psyber_app/features/space/desk_file_preview.dart';
import 'package:psyber_app/features/space/space_models.dart';
import 'package:psyber_app/shared/rich_message_text.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart' show FakePsyberApiClient;

/// 1x1 合法透明 PNG，供测试 Image.memory 渲染验证。
final Uint8List _kTinyPng = Uint8List.fromList(<int>[
  0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
  0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
  0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
  0x42, 0x60, 0x82,
]);

class _FakeFilePreviewBackend implements FilePreviewBridgeBackend {
  int snapshotCalls = 0;
  int interactiveWebCalls = 0;
  int pdfThumbCalls = 0;
  int pdfOpenCalls = 0;
  int quickLookCalls = 0;
  String? lastKind;

  @override
  bool get supportsWebPreview => true;

  @override
  bool get supportsPdfPreview => true;

  @override
  bool get supportsQuickLook => true;

  @override
  bool get supportsOpenWithSystem => true;

  @override
  Future<Uint8List?> renderWebSnapshot({
    required String content,
    required String kind,
    required bool isDark,
    double width = 640,
    double height = 460,
  }) async {
    snapshotCalls += 1;
    lastKind = kind;
    return _kTinyPng;
  }

  @override
  Future<bool> openInteractiveWebPreview({
    required String title,
    required String content,
    required String kind,
    required bool isDark,
  }) async {
    interactiveWebCalls += 1;
    lastKind = kind;
    return true;
  }

  @override
  Future<PdfPreviewSnapshot?> renderPdfThumbnail({
    required String url,
    required String token,
    required String cacheKey,
    double width = 640,
  }) async {
    pdfThumbCalls += 1;
    return PdfPreviewSnapshot(pngBytes: _kTinyPng, pageCount: 12);
  }

  @override
  Future<bool> openPdfPreview({
    required String title,
    required String url,
    required String token,
    required String cacheKey,
  }) async {
    pdfOpenCalls += 1;
    return true;
  }

  @override
  Future<bool> openQuickLookOrSystem({
    required String url,
    required String token,
    required String filename,
    String? mimeType,
    bool preferQuickLook = true,
  }) async {
    quickLookCalls += 1;
    return true;
  }
}

Future<AppController> _createController(FakePsyberApiClient api) async {
  final storage = MemorySessionStorage();
  await storage.save(
    const ConnectionProfile(
      baseUrl: 'http://127.0.0.1:4312',
      token: 'test-token',
      deviceId: 'dev-preview-test',
      deviceName: 'Mac',
      instanceId: 'inst-preview-001',
    ),
  );
  final controller = AppController(api: api, storage: storage);
  await controller.initialize();
  return controller;
}

Widget _wrapApp(Widget child) {
  return MaterialApp(
    theme: PsyberTheme.light(),
    home: Scaffold(body: child),
  );
}

void main() {
  tearDown(() {
    FilePreviewBridge.debugTestOverride = null;
  });

  group('classifyDeskFile & parseDelimitedTable', () {
    test('准确分类常见书桌文件并防止二进制走文本加载', () {
      expect(classifyDeskFile('card.html').kind, DeskFilePreviewKind.html);
      expect(classifyDeskFile('card.html').needsTextLoad, isTrue);

      expect(classifyDeskFile('cat.svg').kind, DeskFilePreviewKind.svg);
      expect(classifyDeskFile('cat.svg').needsTextLoad, isTrue);

      expect(classifyDeskFile('trip.csv').kind, DeskFilePreviewKind.table);
      expect(classifyDeskFile('trip.tsv').tableDelimiter, '\t');

      expect(classifyDeskFile('guide.pdf').kind, DeskFilePreviewKind.pdf);
      expect(classifyDeskFile('guide.pdf').needsTextLoad, isFalse);

      expect(classifyDeskFile('rain.mp3').kind, DeskFilePreviewKind.audio);
      expect(classifyDeskFile('rain.mp3').needsTextLoad, isFalse);

      expect(classifyDeskFile('clip.mp4').kind, DeskFilePreviewKind.video);
      expect(classifyDeskFile('clip.mp4').needsTextLoad, isFalse);

      expect(classifyDeskFile('data.json').isJson, isTrue);
      expect(classifyDeskFile('book.epub').kind, DeskFilePreviewKind.epub);
      expect(classifyDeskFile('book.epub').needsTextLoad, isFalse);

      expect(classifyDeskFile('report.docx').kind, DeskFilePreviewKind.binary);
      expect(classifyDeskFile('report.docx').needsTextLoad, isFalse);
    });

    test('RFC-4180 CSV 解析支持引号逗号、双引号转义与 BOM', () {
      const raw = '\uFEFF项目,金额,备注\r\n"机票,往返",1800,"含""特价""税费"\r\n酒店,1200,两晚';
      final table = parseDelimitedTable(raw);
      expect(table.headers, <String>['项目', '金额', '备注']);
      expect(table.rowCount, 2);
      expect(table.rows[0], <String>['机票,往返', '1800', '含"特价"税费']);
      expect(table.rows[1], <String>['酒店', '1200', '两晚']);
    });
  });

  group('RichMessageText Markdown 表格与任务列表', () {
    testWidgets('渲染 GFM 表格与可交互勾选清单', (tester) async {
      final toggled = <int>[];
      const md = '''
# 周末计划

| 事项 | 预算 | 状态 |
| :--- | ---: | :---: |
| 买咖啡 | 35 | **待买** |
| 看电影 | 80 | `已订` |

- [ ] 带伞
- [x] 买票
''';

      await tester.pumpWidget(
        _wrapApp(
          SingleChildScrollView(
            child: RichMessageText(
              text: md,
              onToggleChecklistItem: toggled.add,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('rich_markdown_table')), findsOneWidget);
      expect(find.text('买咖啡'), findsOneWidget);
      expect(find.text('80'), findsOneWidget);
      expect(find.byKey(const Key('rich_markdown_checklist')), findsOneWidget);

      await tester.tap(find.byKey(const Key('rich_checklist_item_0')));
      await tester.tap(find.byKey(const Key('rich_checklist_item_1')));
      await tester.pump();
      expect(toggled, <int>[0, 1]);
    });
  });

  group('DeskFilePreviewSheet 多类型预览', () {
    testWidgets('CSV 交互表格支持筛选、排序与切换源码', (tester) async {
      final api = FakePsyberApiClient();
      final controller = await _createController(api);
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        _wrapApp(
          DeskFilePreviewSheet(
            controller: controller,
            relPath: 'budget.csv',
            mimeType: 'text/csv',
            size: 128,
            textPreview: '项目,金额\n晚餐,120\n早茶,45\n电影,80',
            inline: true,
            onDeleted: () {},
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('desk_preview_table')), findsOneWidget);
      expect(find.text('3 行 × 2 列'), findsOneWidget);

      await tester.enterText(
        find.byKey(const Key('desk_table_filter_input')),
        '早茶',
      );
      await tester.pump();
      expect(find.text('1 行 × 2 列'), findsOneWidget);
      expect(find.text('45'), findsOneWidget);
      expect(find.text('电影'), findsNothing);

      // 切换源码视图
      await tester.tap(find.text('源码'));
      await tester.pump();
      expect(find.byKey(const Key('desk_raw_preview_text')), findsOneWidget);
    });

    testWidgets('JSON 文件支持树形折叠、格式化与原始模式切换', (tester) async {
      final api = FakePsyberApiClient();
      final controller = await _createController(api);
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        _wrapApp(
          DeskFilePreviewSheet(
            controller: controller,
            relPath: 'config.json',
            mimeType: 'application/json',
            size: 64,
            textPreview: '{"city":"Hangzhou","days":3,"items":["tea","lake"]}',
            inline: true,
            onDeleted: () {},
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('desk_preview_code')), findsOneWidget);
      await tester.tap(find.byKey(const Key('desk_json_mode_tree')));
      await tester.pump();
      expect(
        find.textContaining('"Hangzhou"', findRichText: true),
        findsOneWidget,
      );
      expect(find.text('[ 2 项 ]'), findsOneWidget);
    });

    testWidgets('HTML / SVG 调用原生离线沙盒快照并可打开交互窗', (tester) async {
      final fakeBridge = _FakeFilePreviewBackend();
      FilePreviewBridge.debugTestOverride = fakeBridge;
      final api = FakePsyberApiClient();
      final controller = await _createController(api);
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        _wrapApp(
          DeskFilePreviewSheet(
            controller: controller,
            relPath: 'gift.html',
            mimeType: 'text/html',
            size: 256,
            textPreview: '<html><body><h1>Happy Winter</h1></body></html>',
            inline: true,
            onDeleted: () {},
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('desk_preview_web_html')), findsOneWidget);
      expect(fakeBridge.snapshotCalls, 1);
      expect(fakeBridge.lastKind, 'html');

      await tester.tap(find.byKey(const Key('desk_open_interactive_web_btn')));
      await tester.pump();
      expect(fakeBridge.interactiveWebCalls, 1);

      await tester.tap(find.text('源码'));
      await tester.pump();
      expect(find.byKey(const Key('desk_preview_code')), findsOneWidget);
    });

    testWidgets('PDF 展示首页快照、总页数并可打开原生 PDF 翻阅', (tester) async {
      final fakeBridge = _FakeFilePreviewBackend();
      FilePreviewBridge.debugTestOverride = fakeBridge;
      final api = FakePsyberApiClient();
      final controller = await _createController(api);
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        _wrapApp(
          DeskFilePreviewSheet(
            controller: controller,
            relPath: 'guide.pdf',
            mimeType: 'application/pdf',
            size: 204800,
            isBinary: true,
            inline: true,
            onDeleted: () {},
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('desk_preview_pdf')), findsOneWidget);
      expect(fakeBridge.pdfThumbCalls, 1);
      expect(find.textContaining('共 12 页'), findsOneWidget);

      await tester.tap(find.byKey(const Key('desk_open_pdf_btn')));
      await tester.pump();
      expect(fakeBridge.pdfOpenCalls, 1);
    });

    testWidgets('EPUB 展示信息卡且支持一键收到书架与 QuickLook', (tester) async {
      final fakeBridge = _FakeFilePreviewBackend();
      FilePreviewBridge.debugTestOverride = fakeBridge;
      final api = FakePsyberApiClient();
      api.deskRawBytes['novel.epub'] = <int>[0x50, 0x4b, 0x03, 0x04];
      final controller = await _createController(api);
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        _wrapApp(
          DeskFilePreviewSheet(
            controller: controller,
            relPath: 'novel.epub',
            mimeType: 'application/epub+zip',
            size: 102400,
            isBinary: true,
            inline: true,
            onDeleted: () {},
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('desk_preview_epub')), findsOneWidget);
      await tester.tap(find.byKey(const Key('desk_epub_import_btn')));
      await tester.pumpAndSettle();
      expect(find.text('已将《novel》收到书架'), findsOneWidget);

      await tester.tap(find.byKey(const Key('desk_quicklook_btn')));
      await tester.pump();
      expect(fakeBridge.quickLookCalls, 1);
    });

    testWidgets('DeskCard 为非 Markdown 文件展示专属类型徽标与摘要', (tester) async {
      final api = FakePsyberApiClient();
      final controller = await _createController(api);
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        _wrapApp(
          DeskCard(
            controller: controller,
            card: const DeskCardItem(
              path: 'gift-card.html',
              title: '冬日小贺卡',
              action: 'created',
              isMarkdown: false,
              mimeType: 'text/html',
              size: 4096,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('冬日小贺卡'), findsOneWidget);
      expect(find.byKey(const Key('desk_card_badge_gift-card.html')), findsOneWidget);
      expect(find.text('HTML'), findsOneWidget);
    });

    test('toggleMarkdownChecklistItem 严格跳过围栏代码块避免误改示例', () {
      const md = '''
```md
- [ ] 代码块里的示例
```

- [ ] 真正第一项
- [x] 真正第二项
''';
      final toggledFirst = toggleMarkdownChecklistItem(md, 0);
      expect(toggledFirst, contains('- [ ] 代码块里的示例'));
      expect(toggledFirst, contains('- [x] 真正第一项'));
      expect(toggledFirst, contains('- [x] 真正第二项'));

      final toggledSecond = toggleMarkdownChecklistItem(toggledFirst!, 1);
      expect(toggledSecond, contains('- [ ] 代码块里的示例'));
      expect(toggledSecond, contains('- [x] 真正第一项'));
      expect(toggledSecond, contains('- [ ] 真正第二项'));

      const unclosedFence = '''
- [ ] 正文第一项
```md
- [ ] 未闭合代码块内
''';
      expect(toggleMarkdownChecklistItem(unclosedFence, 1), isNull);
    });

    testWidgets('超 2 MB 文本预览明确提示上限，且 DeskCard 栅格缩略图携带 peek=1', (tester) async {
      final api = FakePsyberApiClient();
      final controller = await _createController(api);
      addTearDown(controller.dispose);

      expect(
        controller.deskRawUrl('cover.png', peek: true),
        contains('peek=1'),
      );
      expect(
        controller.deskRawUrl('guide.pdf', includeToken: false),
        isNot(contains('token=')),
      );

      await tester.pumpWidget(
        _wrapApp(
          DeskFilePreviewSheet(
            controller: controller,
            relPath: 'huge.log',
            mimeType: 'text/plain',
            size: 3 * 1024 * 1024,
            isBinary: true,
            tooLargeForPreview: true,
            inline: true,
            onDeleted: () {},
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.textContaining('超过 2 MB 内联预览上限'), findsOneWidget);
    });

    testWidgets('CSS 与 JS 源码含 #fff / --var / i-- 不触发整行误染且 .markdown 按正文渲染', (tester) async {
      final api = FakePsyberApiClient();
      final controller = await _createController(api);
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        _wrapApp(
          DeskFilePreviewSheet(
            controller: controller,
            relPath: 'theme.css',
            mimeType: 'text/css',
            size: 96,
            textPreview: ':root { --ink: #222; color: #fff; }',
            inline: true,
            onDeleted: () {},
          ),
        ),
      );
      await tester.pumpAndSettle();

      final richText = tester.widget<RichText>(
        find.byWidgetPredicate(
          (w) => w is RichText && w.text.toPlainText().contains('--ink: #222;'),
        ),
      );
      final leafSpans = <TextSpan>[];
      void collectLeaves(InlineSpan span) {
        if (span is TextSpan) {
          if (span.children == null || span.children!.isEmpty) {
            if ((span.text ?? '').isNotEmpty) leafSpans.add(span);
          } else {
            for (final child in span.children!) {
              collectLeaves(child);
            }
          }
        }
      }

      collectLeaves(richText.text);
      // 绝不能被 # 或 -- 当作行尾注释吞成一个超长高亮 token
      expect(leafSpans.length, greaterThanOrEqualTo(3));
      expect(
        leafSpans.any((s) => (s.text ?? '').contains('#fff; }') && s.style?.color != null),
        isFalse,
      );

      await tester.pumpWidget(
        _wrapApp(
          DeskFilePreviewSheet(
            controller: controller,
            relPath: 'counter.js',
            mimeType: 'text/javascript',
            size: 64,
            textPreview: 'let i = 1; i--; const ok = true;',
            inline: true,
            onDeleted: () {},
          ),
        ),
      );
      await tester.pumpAndSettle();

      final jsRichText = tester.widget<RichText>(
        find.byWidgetPredicate(
          (w) => w is RichText && w.text.toPlainText().contains('i--;'),
        ),
      );
      leafSpans.clear();
      collectLeaves(jsRichText.text);
      expect(leafSpans.any((s) => s.text == 'const' && s.style?.color != null), isTrue);
      expect(leafSpans.any((s) => s.text == 'true' && s.style?.color != null), isTrue);

      await tester.pumpWidget(
        _wrapApp(
          DeskFilePreviewSheet(
            controller: controller,
            relPath: 'note.markdown',
            mimeType: 'text/markdown',
            size: 64,
            textPreview: '# 暖纸标题\n\n- [ ] 待办项',
            inline: true,
            onDeleted: () {},
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('rich_markdown_checklist')), findsOneWidget);
      expect(find.byKey(const Key('desk_preview_code')), findsNothing);
    });

    test('stableDeskCacheHash 匹配 FNV-1a 64 位且 shouldAllowDeskSystemOpen 拦截敏感扩展名', () {
      expect(stableDeskCacheHash(''), 'cbf29ce484222325');
      expect(stableDeskCacheHash('foobar'), '85944171f73967e8');
      expect(stableDeskCacheHash('a/b.mp4'), isNot(stableDeskCacheHash('a_b.mp4')));

      expect(shouldAllowDeskSystemOpen(classifyDeskFile('card.html')), isFalse);
      expect(shouldAllowDeskSystemOpen(classifyDeskFile('art.svg')), isFalse);
      expect(shouldAllowDeskSystemOpen(classifyDeskFile('run.sh')), isFalse);
      expect(shouldAllowDeskSystemOpen(classifyDeskFile('start.command')), isFalse);
      expect(shouldAllowDeskSystemOpen(classifyDeskFile('guide.pdf')), isTrue);
      expect(shouldAllowDeskSystemOpen(classifyDeskFile('clip.webm')), isTrue);
      expect(shouldAllowDeskSystemOpen(classifyDeskFile('trip.csv')), isTrue);
    });

    testWidgets('.webm 视频预览点击播放提示不支持内嵌播放', (tester) async {
      final api = FakePsyberApiClient();
      final controller = await _createController(api);
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        _wrapApp(
          DeskFilePreviewSheet(
            controller: controller,
            relPath: 'clip.webm',
            mimeType: 'video/webm',
            size: 4096,
            isBinary: true,
            inline: true,
            onDeleted: () {},
          ),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('desk_video_play_btn')));
      await tester.pump();
      expect(find.textContaining('暂不支持内嵌播放 .webm'), findsOneWidget);
    });

    testWidgets('isBinary=true 的 HTML/SVG/XML 隐藏快速预览与系统应用打开', (tester) async {
      final api = FakePsyberApiClient();
      final controller = await _createController(api);
      addTearDown(controller.dispose);

      for (final name in <String>['big.html', 'big.svg', 'big.xml']) {
        await tester.pumpWidget(
          _wrapApp(
            DeskFilePreviewSheet(
              controller: controller,
              relPath: name,
              mimeType: name.endsWith('.svg')
                  ? 'image/svg+xml'
                  : (name.endsWith('.xml') ? 'application/xml' : 'text/html'),
              size: 3 * 1024 * 1024,
              isBinary: true,
              tooLargeForPreview: true,
              inline: true,
              onDeleted: () {},
            ),
          ),
        );
        await tester.pumpAndSettle();

        expect(find.byKey(const Key('desk_quicklook_btn')), findsNothing);
        expect(find.text('系统应用打开'), findsNothing);
      }
    });

    testWidgets('空清单行与表格后紧跟含管道符清单项保持索引一致；表格支持转义与单横线分隔符', (tester) async {
      const md =
          '- [ ] \n'
          '- [ ] 真实第一项\n'
          '\n'
          '| 名称 | 备注 |\n'
          '| - | - |\n'
          r'| 甲\\|乙 | 含反引号 `x |'
          '\n'
          '- [ ] 对比 A | B\n';
      final toggled0 = toggleMarkdownChecklistItem(md, 0);
      expect(toggled0, contains('- [ ] \n'));
      expect(toggled0, contains('- [x] 真实第一项'));

      final toggled1 = toggleMarkdownChecklistItem(md, 1);
      expect(toggled1, contains('- [x] 对比 A | B'));

      await tester.pumpWidget(
        _wrapApp(
          const SingleChildScrollView(
            child: RichMessageText(
              text: md,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('rich_markdown_table')), findsOneWidget);
      expect(find.byKey(const Key('rich_markdown_checklist')), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('rich_markdown_checklist_1')), findsOneWidget);
    });

    test('DeskCard 缩略图地址不包含 token 查询参数', () async {
      final api = FakePsyberApiClient();
      final controller = await _createController(api);
      addTearDown(controller.dispose);

      final url = controller.deskRawUrl('photo.png', includeToken: false, peek: true);
      expect(url, isNotNull);
      expect(url!, isNot(contains('token=')));
      expect(url, contains('peek=1'));
    });
  });
}
