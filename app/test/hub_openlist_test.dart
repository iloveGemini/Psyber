import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/media/desktop_media.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/network/api_client.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/hub/hub_models.dart';
import 'package:psyber_app/features/hub/living_space_pages.dart';
import 'package:psyber_app/features/hub/openlist_library_sheet.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart';

Future<AppController> _createController(FakePsyberApiClient api) async {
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
  return controller;
}

void main() {
  tearDown(() {
    debugDefaultTargetPlatformOverride = null;
    DesktopMediaBridge.openIinaUrlOverride = null;
    DesktopMediaBridge.openAppByBundleIdOverride = null;
    DesktopMediaBridge.openExternalUrlOverride = null;
  });

  test('HubWatchSource 解析 openlist 来源并标记可拉起', () {
    final ws = HubWatchSource.fromJson(<String, dynamic>{
      'kind': 'openlist',
      'appName': 'IINA',
      'bundleId': 'com.colliderli.iina',
      'openlistPath': '/影视/沙丘2.2024.4K.mkv',
      'openlistIsDir': false,
      'updatedAt': 1798000000000,
    });
    expect(ws.isOpenList, isTrue);
    expect(ws.canLaunch, isTrue);
    expect(ws.displayLabel, 'IINA · OpenList');
  });

  test('DesktopMediaBridge.launchIinaStream 校验协议并处理未安装与非 macOS 端', () async {
    final bad = await DesktopMediaBridge.launchIinaStream(
      'https://example.com/a.mkv',
      platformOverride: TargetPlatform.macOS,
    );
    expect(bad.ok, isFalse);

    final ios = await DesktopMediaBridge.launchIinaStream(
      'iina://weblink?url=http%3A%2F%2F127.0.0.1%3A5244%2Fd%2Fa.mkv',
      platformOverride: TargetPlatform.iOS,
    );
    expect(ios.ok, isFalse);
    expect(ios.message, contains('macOS'));

    DesktopMediaBridge.openIinaUrlOverride = (_) async =>
        const OpenAppResult(ok: false, reason: 'not_installed');
    final missing = await DesktopMediaBridge.launchIinaStream(
      'iina://weblink?url=http%3A%2F%2F127.0.0.1%3A5244%2Fd%2Fa.mkv',
      platformOverride: TargetPlatform.macOS,
    );
    expect(missing.ok, isFalse);
    expect(missing.message, contains('安装 IINA'));

    String? capturedUrl;
    DesktopMediaBridge.openIinaUrlOverride = (u) async {
      capturedUrl = u;
      return const OpenAppResult(ok: true, appName: 'IINA');
    };
    final ok = await DesktopMediaBridge.launchIinaStream(
      'iina://weblink?url=http%3A%2F%2F127.0.0.1%3A5244%2Fd%2Fa.mkv',
      title: '沙丘2',
      platformOverride: TargetPlatform.macOS,
    );
    expect(ok.ok, isTrue);
    expect(ok.launchedTarget, 'IINA · 沙丘2');
    expect(capturedUrl, contains('iina://weblink?url='));
  });

  test('AppController.launchHubWatchSource 对 OpenList 条目解析直链、唤起 IINA 并联动一起看', () async {
    debugDefaultTargetPlatformOverride = TargetPlatform.macOS;
    final api = FakePsyberApiClient();
    api.fakeOpenListPlayback = const HubOpenListPlayback(
      filePath: '/影视/沙丘2.mkv',
      fileName: '沙丘2.mkv',
      playUrl: 'http://127.0.0.1:5244/d/%E5%BD%B1%E8%A7%86/%E6%B2%99%E4%B8%982.mkv?sign=s:0',
      iinaUrl: 'iina://weblink?url=http%3A%2F%2F127.0.0.1%3A5244%2Fd%2Fmovie.mkv',
      itemId: 'item-dune',
      title: '沙丘2',
    );
    String? openedIinaUrl;
    DesktopMediaBridge.openIinaUrlOverride = (url) async {
      openedIinaUrl = url;
      return const OpenAppResult(ok: true, appName: 'IINA');
    };

    final controller = await _createController(api);
    addTearDown(controller.dispose);

    const item = HubItemRecord(
      id: 'item-dune',
      kind: 'screen',
      title: '沙丘2',
      watchSource: HubWatchSource(
        kind: 'openlist',
        openlistPath: '/影视/沙丘2.mkv',
      ),
    );
    final res = await controller.launchHubWatchSource(
      item,
      startCinemaMode: 'together',
    );
    expect(res.ok, isTrue);
    expect(openedIinaUrl, api.fakeOpenListPlayback!.iinaUrl);
    expect(controller.activeActivityNotifier.value?.isTogetherCinema, isTrue);
  });

  test('AppController.launchHubWatchSource 在移动端有网页链接时兜底回退外链唤起', () async {
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    String? openedExternal;
    DesktopMediaBridge.openExternalUrlOverride = (url) async {
      openedExternal = url;
      return true;
    };
    final api = FakePsyberApiClient();
    final controller = await _createController(api);
    addTearDown(controller.dispose);

    const item = HubItemRecord(
      id: 'item-fallback',
      kind: 'screen',
      title: '沙丘2',
      watchSource: HubWatchSource(
        kind: 'openlist',
        openlistPath: '/影视/沙丘2.mkv',
        url: 'https://example.com/dune-2',
      ),
    );
    final res = await controller.launchHubWatchSource(item);
    expect(res.ok, isTrue);
    expect(openedExternal, 'https://example.com/dune-2');
  });

  testWidgets('影院控制台点「片库」：真实启停开关、测试连接、浏览与导入提示保留', (tester) async {
    final api = FakePsyberApiClient();
    api.fakeOpenListConfig = const HubOpenListConfig(enabled: false);
    api.fakeOpenListBrowse = const HubOpenListBrowseResult(
      path: '/影视',
      rootPath: '/影视',
      entries: <HubOpenListEntry>[
        HubOpenListEntry(
          name: '沙丘2.2024.4K.mkv',
          path: '/影视/沙丘2.2024.4K.mkv',
          isDir: false,
          isVideo: true,
          size: 51539607552,
          hasSubtitle: true,
          parsed: HubOpenListParsedMedia(title: '沙丘2', year: 2024),
        ),
      ],
    );
    api.fakeOpenListImportResult = const HubOpenListImportResult(
      imported: <HubItemSummary>[
        HubItemSummary(
          item: HubItemRecord(id: 'item-dune-imp', kind: 'screen', title: '沙丘2'),
        ),
      ],
    );

    final controller = await _createController(api);
    addTearDown(controller.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: CinemaConsoleBanner(controller: controller),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('cinema_console_openlist_button')), findsOneWidget);
    await tester.tap(find.byKey(const Key('cinema_console_openlist_button')));
    await tester.pumpAndSettle();

    // 未启用时默认展示配置页，且开关如实为 false
    expect(find.byKey(const Key('openlist_library_dialog')), findsOneWidget);
    final switchBefore = tester.widget<SwitchListTile>(
      find.byKey(const Key('openlist_enabled_switch')),
    );
    expect(switchBefore.value, isFalse);

    await tester.enterText(find.byKey(const Key('openlist_root_path_field')), '/影视');
    await tester.tap(find.byKey(const Key('openlist_test_button')));
    await tester.pumpAndSettle();
    expect(find.textContaining('连接成功'), findsOneWidget);

    // 显式打开开关并保存后才切到片库浏览列表
    await tester.tap(find.byKey(const Key('openlist_enabled_switch')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('openlist_save_button')));
    await tester.pumpAndSettle();
    expect(find.text('沙丘2'), findsOneWidget);
    expect(find.textContaining('48.0 GB'), findsOneWidget);
    expect(find.textContaining('含外挂字幕'), findsOneWidget);

    // 批量导入后刷新目录不得清空结果提示条
    await tester.tap(find.byKey(const Key('openlist_batch_import_button')));
    await tester.pumpAndSettle();
    expect(find.textContaining('新收入 1 部'), findsOneWidget);

    // 回到设置关闭开关并保存，重开弹窗仍为 false
    await tester.tap(find.byKey(const Key('openlist_toggle_settings_button')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('openlist_enabled_switch')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('openlist_save_button')));
    await tester.pumpAndSettle();
    expect(api.fakeOpenListConfig.enabled, isFalse);
    final switchAfter = tester.widget<SwitchListTile>(
      find.byKey(const Key('openlist_enabled_switch')),
    );
    expect(switchAfter.value, isFalse);
  });

  testWidgets('OpenList 初始配置加载失败时设置页展示错误提示，选集预加载传 recordLastFile=false', (tester) async {
    final api = FakePsyberApiClient();
    api.fakeOpenListConfigError = const ApiException(
      statusCode: 500,
      code: 'HUB_ERROR',
      message: '读取配置失败',
    );
    final controller = await _createController(api);
    addTearDown(controller.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: CinemaConsoleBanner(controller: controller),
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('cinema_console_openlist_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('openlist_settings_error_banner')), findsOneWidget);
    expect(find.text('读取配置失败'), findsOneWidget);

    // 选集弹窗预加载应传 recordLastFile=false
    await tester.tap(find.byTooltip('关闭'));
    await tester.pumpAndSettle();
    api.fakeOpenListConfigError = null;
    api.fakeOpenListPlayback = const HubOpenListPlayback(
      filePath: '/影视/三体/E01.mkv',
      fileName: 'E01.mkv',
      playUrl: 'http://127.0.0.1:5244/d/e1.mkv',
      iinaUrl: 'iina://weblink?url=http%3A%2F%2F127.0.0.1%3A5244%2Fd%2Fe1.mkv',
      episodes: <HubOpenListEpisode>[
        HubOpenListEpisode(name: 'E01.mkv', path: '/影视/三体/E01.mkv', label: 'S01E01'),
      ],
    );
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: Builder(
            builder: (ctx) => TextButton(
              onPressed: () => showOpenListEpisodePickerDialog(
                ctx,
                controller,
                const HubItemRecord(
                  id: 'tv-1',
                  kind: 'screen',
                  title: '三体',
                  watchSource: HubWatchSource(
                    kind: 'openlist',
                    openlistPath: '/影视/三体',
                    openlistIsDir: true,
                  ),
                ),
              ),
              child: const Text('open'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(api.lastRecordLastFileArg, isFalse);
    expect(find.text('S01E01'), findsOneWidget);
  });

  test('HubOpenListImportResult 与 HubMergeResult 正确解析合并与冲突响应', () {
    final imp = HubOpenListImportResult.fromJson(<String, dynamic>{
      'imported': <Map<String, dynamic>>[],
      'merged': <Map<String, dynamic>>[
        <String, dynamic>{
          'path': '/影视/沙丘.mkv',
          'replacedWatchSource': true,
          'item': <String, dynamic>{
            'item': <String, dynamic>{'id': 'item-1', 'kind': 'screen', 'title': '沙丘'},
            'participants': <String, dynamic>{},
          },
        },
      ],
      'skipped': <Map<String, dynamic>>[
        <String, dynamic>{
          'path': '/影视/繁花.mkv',
          'itemId': 'item-2',
          'title': '繁花',
          'reason': 'watch_source_conflict',
          'existingWatchSource': <String, dynamic>{
            'kind': 'openlist',
            'openlistPath': '/影视/old/繁花.mkv',
          },
        },
      ],
      'errors': <Map<String, dynamic>>[],
    });
    expect(imp.merged, hasLength(1));
    expect(imp.merged.first.replacedWatchSource, isTrue);
    expect(imp.skippedCount, 1);
    expect(imp.skipped.first.isWatchSourceConflict, isTrue);
    expect(imp.skipped.first.existingWatchSource?.isOpenList, isTrue);

    final merge = HubMergeResult.fromJson(<String, dynamic>{
      'mergedFromId': 'dup-1',
      'moved': <String, dynamic>{'participants': 2, 'notes': 3, 'plots': 1, 'activityLinks': 1},
      'detail': <String, dynamic>{
        'item': <String, dynamic>{'id': 'main-1', 'kind': 'screen', 'title': '繁花'},
        'participants': <String, dynamic>{},
        'notes': <Map<String, dynamic>>[],
        'plots': <Map<String, dynamic>>[],
      },
    });
    expect(merge.mergedFromId, 'dup-1');
    expect(merge.movedNotes, 3);
    expect(merge.detail.item.id, 'main-1');
  });

  testWidgets('OpenList 片库弹窗遇 watch_source_conflict 确认后带 replaceWatchSource 重试', (tester) async {
    final api = FakePsyberApiClient();
    api.fakeOpenListConfig = const HubOpenListConfig(
      enabled: true,
      baseUrl: 'http://127.0.0.1:5244',
      rootPath: '/影视',
    );
    api.fakeOpenListBrowse = const HubOpenListBrowseResult(
      path: '/影视',
      rootPath: '/影视',
      entries: <HubOpenListEntry>[
        HubOpenListEntry(
          name: 'Dune.2021.4K.mkv',
          path: '/影视/Dune.2021.4K.mkv',
          isDir: false,
          isVideo: true,
          size: 1024,
          parsed: HubOpenListParsedMedia(
            title: 'Dune',
            year: 2021,
            mediaType: 'movie',
          ),
        ),
      ],
    );
    api.onOpenListImport = (payload) {
      if (payload['replaceWatchSource'] == true) {
        return const HubOpenListImportResult(
          merged: <HubOpenListMergedEntry>[
            HubOpenListMergedEntry(
              path: '/影视/Dune.2021.4K.mkv',
              replacedWatchSource: true,
              item: HubItemSummary(
                item: HubItemRecord(id: 'dune-1', kind: 'screen', title: '沙丘'),
              ),
            ),
          ],
        );
      }
      return const HubOpenListImportResult(
        skipped: <HubOpenListSkippedEntry>[
          HubOpenListSkippedEntry(
            path: '/影视/Dune.2021.4K.mkv',
            itemId: 'dune-1',
            title: '沙丘',
            reason: 'watch_source_conflict',
            existingWatchSource: HubWatchSource(
              kind: 'openlist',
              appName: 'IINA',
              openlistPath: '/影视/Dune.2021.1080p.mkv',
            ),
          ),
        ],
      );
    };
    final controller = await _createController(api);
    addTearDown(controller.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: Builder(
            builder: (ctx) => TextButton(
              onPressed: () => showOpenListLibraryDialog(ctx, controller),
              child: const Text('open_lib'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open_lib'));
    await tester.pumpAndSettle();

    await tester.tap(find.byTooltip('收入影院并刮削'));
    await tester.pumpAndSettle();
    expect(find.text('发现已有同名作品'), findsOneWidget);
    expect(find.text('替换片源'), findsOneWidget);

    await tester.tap(find.text('替换片源'));
    await tester.pumpAndSettle();
    expect(api.openListImportPayloads, hasLength(2));
    expect(api.openListImportPayloads.last['replaceWatchSource'], isTrue);
    expect(find.text('《沙丘》已替换为新片源'), findsOneWidget);
  });

  testWidgets('OpenList 片库弹窗单片导入仅返回 errors 时展示错误横幅', (tester) async {
    final api = FakePsyberApiClient();
    api.fakeOpenListConfig = const HubOpenListConfig(
      enabled: true,
      baseUrl: 'http://127.0.0.1:5244',
      rootPath: '/影视',
    );
    api.fakeOpenListBrowse = const HubOpenListBrowseResult(
      path: '/影视',
      rootPath: '/影视',
      entries: <HubOpenListEntry>[
        HubOpenListEntry(
          name: 'Broken.2024.mkv',
          path: '/影视/Broken.2024.mkv',
          isDir: false,
          isVideo: true,
          size: 512,
          parsed: HubOpenListParsedMedia(
            title: 'Broken',
            year: 2024,
            mediaType: 'movie',
          ),
        ),
      ],
    );
    api.fakeOpenListImportResult = const HubOpenListImportResult(
      errors: <String>['TMDB 请求超时'],
    );
    final controller = await _createController(api);
    addTearDown(controller.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: Builder(
            builder: (ctx) => TextButton(
              onPressed: () => showOpenListLibraryDialog(ctx, controller),
              child: const Text('open_lib_err'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open_lib_err'));
    await tester.pumpAndSettle();

    await tester.tap(find.byTooltip('收入影院并刮削'));
    await tester.pumpAndSettle();
    expect(find.text('TMDB 请求超时'), findsOneWidget);
  });

  test('HubOpenListImportResult 解析分批续导计数与限流字段', () {
    final res = HubOpenListImportResult.fromJson(<String, dynamic>{
      'imported': <Map<String, dynamic>>[],
      'merged': <Map<String, dynamic>>[],
      'skipped': <Map<String, dynamic>>[],
      'errors': <Map<String, dynamic>>[
        <String, dynamic>{'path': '/Top榜/Top4.示例', 'error': 'TMDB HTTP 429（请求过于频繁/限流）'},
      ],
      'totalCandidates': 50,
      'alreadyImportedCount': 30,
      'remainingCount': 18,
      'stoppedReason': 'rate_limited',
      'rateLimited': true,
      'rateLimitMessage': 'TMDB HTTP 429（请求过于频繁/限流）',
    });
    expect(res.totalCandidates, 50);
    expect(res.alreadyImportedCount, 30);
    expect(res.remainingCount, 18);
    expect(res.stoppedReason, 'rate_limited');
    expect(res.rateLimited, isTrue);
    expect(res.rateLimitMessage, contains('429'));
  });

  testWidgets('OpenList 批量导入横幅展示已过滤数、剩余待导数与限流警示', (tester) async {
    final api = FakePsyberApiClient();
    api.fakeOpenListConfig = const HubOpenListConfig(
      enabled: true,
      baseUrl: 'http://127.0.0.1:5244',
      rootPath: '/Top榜',
    );
    api.fakeOpenListBrowse = const HubOpenListBrowseResult(
      path: '/Top榜',
      rootPath: '/Top榜',
      entries: <HubOpenListEntry>[
        HubOpenListEntry(
          name: 'Top1.示例电影 (2018)',
          path: '/Top榜/Top1.示例电影 (2018)',
          isDir: true,
          isVideo: false,
          parsed: HubOpenListParsedMedia(title: '示例电影', year: 2018, mediaType: 'movie'),
        ),
      ],
    );
    api.fakeOpenListImportResult = const HubOpenListImportResult(
      imported: <HubItemSummary>[
        HubItemSummary(item: HubItemRecord(id: 'm1', kind: 'screen', title: '示例电影')),
      ],
      alreadyImportedCount: 30,
      remainingCount: 19,
      stoppedReason: 'rate_limited',
      rateLimited: true,
      rateLimitMessage: 'TMDB HTTP 429（请求过于频繁/限流）',
    );
    final controller = await _createController(api);
    addTearDown(controller.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: Builder(
            builder: (ctx) => TextButton(
              onPressed: () => showOpenListLibraryDialog(ctx, controller),
              child: const Text('open_batch'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open_batch'));
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('openlist_batch_import_button')));
    await tester.pumpAndSettle();

    final noticeFinder = find.byKey(const Key('openlist_banner_notice'));
    expect(noticeFinder, findsOneWidget);
    final noticeText = tester.widget<Text>(noticeFinder);
    expect(noticeText.data, contains('新收入 1 部'));
    expect(noticeText.data, contains('已过滤已有 30 部'));
    expect(noticeText.data, contains('剩余 19 部未导入'));
    expect(noticeText.data, contains('429'));
    final colors = PsyberTheme.light().extension<PsyberColors>()!;
    expect(noticeText.style?.color, colors.thresholdAmber);
    final noticeContainer = tester.widget<Container>(
      find.ancestor(of: noticeFinder, matching: find.byType(Container)).first,
    );
    expect((noticeContainer.decoration as BoxDecoration?)?.color, colors.thresholdAmberSoft);
  });

  testWidgets('OpenList 批量导入记录片源冲突路径并在续导时传 skipPaths，刷新后清空', (tester) async {
    final api = FakePsyberApiClient();
    api.fakeOpenListConfig = const HubOpenListConfig(
      enabled: true,
      baseUrl: 'http://127.0.0.1:5244',
      rootPath: '/Top榜',
    );
    api.fakeOpenListBrowse = const HubOpenListBrowseResult(
      path: '/Top榜',
      rootPath: '/Top榜',
      entries: <HubOpenListEntry>[
        HubOpenListEntry(
          name: 'Top1.冲突片 (2018)',
          path: '/Top榜/Top1.冲突片 (2018)',
          isDir: true,
          isVideo: false,
          parsed: HubOpenListParsedMedia(title: '冲突片', year: 2018, mediaType: 'movie'),
        ),
        HubOpenListEntry(
          name: 'Top2.新片 (2020)',
          path: '/Top榜/Top2.新片 (2020)',
          isDir: true,
          isVideo: false,
          parsed: HubOpenListParsedMedia(title: '新片', year: 2020, mediaType: 'movie'),
        ),
      ],
    );
    var callIdx = 0;
    api.onOpenListImport = (payload) {
      callIdx += 1;
      if (callIdx == 1) {
        return const HubOpenListImportResult(
          skipped: <HubOpenListSkippedEntry>[
            HubOpenListSkippedEntry(
              path: '/Top榜/Top1.冲突片 (2018)',
              itemId: 'existing-1',
              title: '冲突片',
              reason: 'watch_source_conflict',
            ),
          ],
          remainingCount: 1,
          stoppedReason: 'max_items',
        );
      }
      return const HubOpenListImportResult(
        imported: <HubItemSummary>[
          HubItemSummary(item: HubItemRecord(id: 'm2', kind: 'screen', title: '新片')),
        ],
        remainingCount: 0,
      );
    };
    final controller = await _createController(api);
    addTearDown(controller.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: Builder(
            builder: (ctx) => TextButton(
              onPressed: () => showOpenListLibraryDialog(ctx, controller),
              child: const Text('open_skip'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open_skip'));
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('openlist_batch_import_button')));
    await tester.pumpAndSettle();
    expect(api.openListImportPayloads[0]['skipPaths'], isNull);

    await tester.tap(find.byKey(const Key('openlist_batch_import_button')));
    await tester.pumpAndSettle();
    expect(api.openListImportPayloads[1]['skipPaths'], <String>['/Top榜/Top1.冲突片 (2018)']);

    await tester.tap(find.byTooltip('刷新目录'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('openlist_batch_import_button')));
    await tester.pumpAndSettle();
    expect(api.openListImportPayloads[2]['skipPaths'], isNull);
  });
}
