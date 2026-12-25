import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/music/music_controller.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/music/music_comments_sheet.dart';
import 'package:psyber_app/features/music/music_cover_art.dart';
import 'package:psyber_app/features/music/music_track_tile.dart';
import 'package:psyber_app/features/music/turntable_player_page.dart';
import 'package:psyber_app/features/shell/room_shell.dart';
import 'package:psyber_app/main.dart' show PsyberHttpOverrides;
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart' show FakePsyberApiClient;

class _TestMusicBridge implements MusicPlatformBridge {
  final List<Map<String, Object?>> playCalls = <Map<String, Object?>>[];
  final List<String> noiseCalls = <String>[];
  int pauseCount = 0;
  int stopCount = 0;

  @override
  void setEventHandler(void Function(Map<String, dynamic> event)? handler) {}

  @override
  Future<void> playTrack({
    required String url,
    String? token,
    required String title,
    required String artist,
    String? album,
    String? coverUrl,
    double positionSec = 0,
    double durationSec = 0,
  }) async {
    playCalls.add(<String, Object?>{
      'url': url,
      'title': title,
      'artist': artist,
      'coverUrl': coverUrl,
    });
  }

  @override
  Future<void> startNoise(String track) async => noiseCalls.add(track);

  @override
  Future<void> pause() async => pauseCount += 1;

  @override
  Future<void> resume() async {}

  @override
  Future<void> seek(double positionSec) async {}

  @override
  Future<void> stop() async => stopCount += 1;

  @override
  Future<void> updateMetadata({
    required String title,
    required String artist,
    String? album,
    String? coverUrl,
    double positionSec = 0,
    double durationSec = 0,
    bool isPlaying = false,
  }) async {}
}

void main() {
  testWidgets(
    'Spec 13 Phase 1：一体化唱片机歌单分页、最近播放、评论与楼层回复、和TA聊这条、翻译歌词与无限漫游',
    (tester) async {
      tester.view.physicalSize = const Size(1280, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient();
      final playlistTracks = List<MusicTrackView>.generate(
        60,
        (i) => MusicTrackView(
          id: 'netease:${2000 + i}',
          source: 'netease',
          externalId: '${2000 + i}',
          title: '歌单曲目 ${i + 1}',
          artist: '合集歌手',
          coverUrl: 'https://cdn.invalid/t$i.jpg',
          durationSec: 200,
          streamUrl: 'https://cdn.invalid/t$i.mp3',
          lrcText: '[00:01.00]Hello world\n[00:06.00]Good night',
          tlyricText: '[00:01.00]你好世界\n[00:06.00]晚安',
        ),
      );

      api.musicOverview = const MusicOverviewView(
        enabled: true,
        localTrackCount: 1,
        neteaseAuth: NeteaseAuthStatusView(
          enabled: true,
          isLoggedIn: true,
          nickname: '测试听众',
          userId: 1001,
        ),
      );
      api.musicPlaylists = const [
        MusicPlaylistSummaryView(
          id: 'local:all',
          source: 'local',
          externalId: 'all',
          name: '本地曲库',
          trackCount: 1,
        ),
        MusicPlaylistSummaryView(
          id: 'netease:9001',
          source: 'netease',
          externalId: '9001',
          name: '红心歌单',
          trackCount: 60,
          isFavorite: true,
          isMine: true,
        ),
      ];
      api.musicPlaylistTracks = {'netease:9001': playlistTracks};
      api.musicRecentSongs = [
        MusicRecentSongItemView(track: playlistTracks.first, playTime: 1700000000000),
      ];
      api.musicCommentsPages = {
        'netease:2000:hot': const MusicCommentsPageView(
          totalCount: 42,
          hasMore: false,
          cursor: '',
          comments: [
            MusicCommentV2View(
              commentId: 'c1',
              userName: '夜听客',
              content: '前奏一响就安静下来了',
              likedCount: 99,
              liked: false,
              time: 1700000000000,
              timeStr: '2026-12-01',
              ipLocation: '北京',
              replyCount: 2,
            ),
          ],
        ),
        'netease:2000:latest': const MusicCommentsPageView(
          totalCount: 42,
          hasMore: false,
          cursor: '1700000001000',
          comments: [
            MusicCommentV2View(
              commentId: 'c2',
              userName: '最新听众',
              content: '深夜刚刷到这首',
              likedCount: 1,
              liked: false,
              time: 1700000001000,
              timeStr: '2026-12-25',
              replyCount: 0,
            ),
          ],
        ),
      };
      api.musicCommentFloors = {
        'c1': const MusicCommentFloorPageView(
          totalCount: 1,
          hasMore: false,
          time: 1700000005000,
          comments: [
            MusicCommentV2View(
              commentId: 'c1_r1',
              userName: '回复者',
              content: '确实很治愈',
              likedCount: 5,
              liked: false,
              time: 1700000005000,
              timeStr: '2026-12-02',
              replyCount: 0,
            ),
          ],
        ),
      };

      var fmFetchCount = 0;
      api.musicFmHandler = () async {
        fmFetchCount += 1;
        if (fmFetchCount == 1) {
          return const [
            MusicTrackView(
              id: 'netease:fm1',
              source: 'netease',
              externalId: 'fm1',
              title: '漫游一号',
              artist: '电台歌手 A',
              durationSec: 200,
              streamUrl: 'https://cdn.invalid/fm1.mp3',
              lrcText: '',
            ),
            MusicTrackView(
              id: 'netease:fm2',
              source: 'netease',
              externalId: 'fm2',
              title: '漫游二号',
              artist: '电台歌手 B',
              durationSec: 205,
              streamUrl: 'https://cdn.invalid/fm2.mp3',
              lrcText: '',
            ),
          ];
        }
        return const [
          MusicTrackView(
            id: 'netease:fm2',
            source: 'netease',
            externalId: 'fm2',
            title: '漫游二号',
            artist: '电台歌手 B',
            durationSec: 205,
            streamUrl: 'https://cdn.invalid/fm2.mp3',
            lrcText: '',
          ),
          MusicTrackView(
            id: 'netease:fm3',
            source: 'netease',
            externalId: 'fm3',
            title: '漫游三号',
            artist: '电台歌手 C',
            durationSec: 210,
            streamUrl: 'https://cdn.invalid/fm3.mp3',
            lrcText: '',
          ),
        ];
      };

      const profile = ConnectionProfile(
        baseUrl: 'https://psyber.invalid',
        token: '',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      );
      final bridge = _TestMusicBridge();
      final controller = AppController(
        api: api,
        storage: MemorySessionStorage(profile),
        musicBridge: bridge,
      );
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });
      await controller.initialize();

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: TurntablePlayerPage(
              controller: controller,
              embedded: true,
              isWide: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // 1) 歌单网格仅展示网易云歌单，彻底过滤 local:all
      expect(find.byKey(const Key('music_playlist_grid')), findsOneWidget);
      expect(find.byKey(const Key('music_playlist_card_local:all')), findsNothing);
      expect(find.byKey(const Key('music_playlist_card_netease:9001')), findsOneWidget);

      // 2) 点开 60 首大歌单：首屏 50 首，底部加载更多拉出第 60 首
      await tester.tap(find.byKey(const Key('music_playlist_card_netease:9001')));
      await tester.pumpAndSettle();
      expect(find.text('歌单曲目 1'), findsOneWidget);

      final listScrollable = find.descendant(
        of: find.byType(MusicPlaylistDetailView),
        matching: find.byType(Scrollable),
      );
      await tester.scrollUntilVisible(
        find.byKey(const Key('music_playlist_load_more')),
        400,
        scrollable: listScrollable,
      );
      await tester.ensureVisible(find.byKey(const Key('music_playlist_load_more')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('music_playlist_load_more')));
      await tester.pumpAndSettle();
      await tester.scrollUntilVisible(
        find.text('歌单曲目 60'),
        400,
        scrollable: listScrollable,
      );
      expect(find.text('歌单曲目 60'), findsOneWidget);

      // 播放全部并验证 coverUrl 透传给原生控播
      await tester.tap(find.byKey(const Key('music_playlist_play_all')));
      await tester.pumpAndSettle();
      expect(bridge.playCalls.last['coverUrl'], 'https://cdn.invalid/t0.jpg');
      expect(controller.musicController.hasTranslatedLyrics, isTrue);

      // 3) 点开沉浸播放页：展示双语翻译歌词并支持开关切换
      await tester.tap(find.byKey(const Key('turntable_open_now_playing')));
      await tester.pumpAndSettle();
      expect(find.text('Hello world'), findsOneWidget);
      expect(find.text('你好世界'), findsOneWidget);
      await tester.tap(find.byKey(const Key('now_playing_tlyric_toggle')));
      await tester.pumpAndSettle();
      expect(find.text('你好世界'), findsNothing);

      // 4) 在沉浸播放页切到「评论」Tab：热评 -> 展开楼层 -> 切最新 -> 「和 TA 聊这条」写入草稿
      await tester.tap(find.byKey(const Key('now_playing_tab_1')));
      await tester.pumpAndSettle();
      expect(find.text('前奏一响就安静下来了'), findsOneWidget);

      await tester.tap(find.byKey(const Key('music_comment_floor_c1')));
      await tester.pumpAndSettle();
      expect(find.text('确实很治愈'), findsOneWidget);
      await tester.tapAt(const Offset(10, 10));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('music_comments_sort_latest')));
      await tester.pumpAndSettle();
      expect(find.text('深夜刚刷到这首'), findsOneWidget);

      await tester.tap(find.byKey(const Key('music_comment_discuss_c2')));
      await tester.pumpAndSettle();
      expect(controller.chatDraftNotifier.value, contains('深夜刚刷到这首'));

      // 5) 返回唱片机主壳（由 onDiscussInChat 自动关闭沉浸页），验证无限私人漫游自动去重补池与不喜欢切歌
      expect(find.byKey(const Key('turntable_tab_1')), findsOneWidget);
      await tester.tap(find.byKey(const Key('turntable_tab_1')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('music_start_fm_btn')));
      await tester.pumpAndSettle();
      expect(controller.musicController.isFmMode, isTrue);
      expect(
        controller.musicController.state.queue.map((t) => t.id),
        containsAll(['netease:fm1', 'netease:fm2', 'netease:fm3']),
      );

      await tester.tap(find.byKey(const Key('music_fm_trash_btn')));
      await tester.pumpAndSettle();
      expect(api.musicFmTrashedIds, contains('netease:fm1'));
      expect(controller.musicController.state.currentTrack?.id, 'netease:fm2');
    },
  );

  testWidgets(
    'Spec 13 Phase 1 审查回归：隐藏态懒加载、⇧⌘M 切唱片机、Emoji 安全截断与双人唱片架去重标题',
    (tester) async {
      tester.view.physicalSize = const Size(1280, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient();
      api.musicOverview = const MusicOverviewView(
        enabled: true,
        neteaseAuth: NeteaseAuthStatusView(enabled: true, isLoggedIn: false),
      );
      api.musicPlaylists = const [
        MusicPlaylistSummaryView(
          id: 'netease:9002',
          source: 'netease',
          externalId: '9002',
          name: '回归歌单',
          trackCount: 1,
        ),
      ];
      const profile = ConnectionProfile(
        baseUrl: 'https://psyber.invalid',
        token: '',
        deviceId: 'dev-reg',
        instanceId: 'inst-reg-001',
        deviceName: 'Mac',
      );
      final controller = AppController(
        api: api,
        storage: MemorySessionStorage(profile),
        musicBridge: _TestMusicBridge(),
      );
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });
      await controller.initialize();

      // 1) RoomShell 启动停在对话页时，隐藏的唱片机不应预发歌单/日推请求；⇧⌘M（或 Ctrl+Shift+M）直切唱片机并触发懒加载
      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: RoomShell(controller: controller),
        ),
      );
      await tester.pumpAndSettle();
      expect(api.musicPlaylistsFetchCount, 0);
      expect(api.musicRecommendFetchCount, 0);
      expect(controller.activeRoomSpaceNotifier.value, 'chat');

      final useMeta = !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;
      final modifier = useMeta ? LogicalKeyboardKey.metaLeft : LogicalKeyboardKey.controlLeft;
      await tester.sendKeyDownEvent(modifier);
      await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
      await tester.sendKeyDownEvent(LogicalKeyboardKey.keyM);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.keyM);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
      await tester.sendKeyUpEvent(modifier);
      await tester.pumpAndSettle();

      expect(controller.activeRoomSpaceNotifier.value, 'turntable');
      expect(api.musicPlaylistsFetchCount, 1);
      expect(api.musicRecommendFetchCount, 1);

      // 2) 「双人唱片架」子页内不再重复渲染第二行「双人唱片架」标题
      await tester.tap(find.byKey(const Key('music_my_subtab_2')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('turntable_hub_music_shelf')), findsOneWidget);
      // 仅有顶部子 Tab 胶囊中的 1 处文字，不再出现 ShelfPage 重复标题
      expect(find.text('双人唱片架'), findsOneWidget);

      // 3) 评论昵称首字与 120 码点摘要遇 Emoji 不切碎 UTF-16 代理对
      final longEmojiContent = '${'a' * 119}🎧${'b' * 20}';
      api.musicCommentsPages = {
        'netease:emoji1:hot': MusicCommentsPageView(
          totalCount: 1,
          hasMore: false,
          cursor: '',
          comments: [
            MusicCommentV2View(
              commentId: 'e1',
              userName: '🎵听众',
              content: longEmojiContent,
              likedCount: 3,
              liked: false,
              time: 1700000000000,
              timeStr: '2026-12-25',
              replyCount: 0,
            ),
          ],
        ),
      };
      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: MusicCommentsPanel(
              controller: controller,
              trackId: 'netease:emoji1',
              trackTitle: '夜曲',
              trackArtist: '歌手',
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('🎵'), findsOneWidget);

      await tester.tap(find.byKey(const Key('music_comment_discuss_e1')));
      await tester.pumpAndSettle();
      final draft = controller.chatDraftNotifier.value;
      expect(draft, contains('🎧'));
      // 确认无孤立 UTF-16 代理码元
      for (var i = 0; i < draft.length; i++) {
        final cu = draft.codeUnitAt(i);
        if (cu >= 0xD800 && cu <= 0xDBFF) {
          expect(i + 1 < draft.length, isTrue);
          final next = draft.codeUnitAt(i + 1);
          expect(next >= 0xDC00 && next <= 0xDFFF, isTrue);
          i += 1;
        } else if (cu >= 0xDC00 && cu <= 0xDFFF) {
          fail('found unpaired low surrogate in draft');
        }
      }
    },
  );

  testWidgets('MusicCoverArt 对网易云图床按尺寸附加缩略图参数且不重复拼接，PsyberHttpOverrides 替换默认 Dart UA', (tester) async {
    final httpClient = PsyberHttpOverrides().createHttpClient(null);
    addTearDown(httpClient.close);
    expect(httpClient.userAgent, 'Psyber/1.0');

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: const Scaffold(
          body: Column(
            children: [
              MusicCoverArt(
                coverUrl: 'https://p1.music.126.net/abc==/123.jpg',
                size: 40,
              ),
              MusicCoverArt(
                coverUrl: 'https://p2.music.126.net/def==/456.jpg',
                size: 120,
              ),
              MusicCoverArt(
                coverUrl: 'https://p3.music.126.net/ghi==/789.jpg?param=300y300',
                size: 120,
              ),
              MusicCoverArt(
                coverUrl: 'https://other.invalid/cover.jpg',
                size: 60,
              ),
            ],
          ),
        ),
      ),
    );
    await tester.pump();
    final providers = tester
        .widgetList<Image>(find.byType(Image))
        .map((img) => img.image as NetworkImage)
        .toList(growable: false);
    expect(providers.map((p) => p.url).toList(growable: false), [
      'https://p1.music.126.net/abc==/123.jpg?param=200y200',
      'https://p2.music.126.net/def==/456.jpg?param=400y400',
      'https://p3.music.126.net/ghi==/789.jpg?param=300y300',
      'https://other.invalid/cover.jpg',
    ]);
    for (final provider in providers) {
      expect(provider.headers, isNull);
    }
  });
}
