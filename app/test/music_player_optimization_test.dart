import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/music/music_controller.dart';
import 'package:psyber_app/core/network/api_client.dart' show ApiException, HttpPsyberApiClient;
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/chat/widgets/timeline_items.dart';
import 'package:psyber_app/features/music/music_comments_sheet.dart';
import 'package:psyber_app/features/music/music_cover_art.dart';
import 'package:psyber_app/features/music/music_now_playing_page.dart';
import 'package:psyber_app/features/music/music_track_tile.dart';
import 'package:psyber_app/features/music/turntable_player_page.dart';
import 'package:psyber_app/features/shell/room_shell.dart';
import 'package:psyber_app/features/shell/root_overlay_host.dart';
import 'package:psyber_app/main.dart' show PsyberHttpOverrides;
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart' show FakePsyberApiClient;

class _TestMusicBridge implements MusicPlatformBridge {
  void Function(Map<String, dynamic> event)? _handler;
  final List<Map<String, Object?>> playCalls = <Map<String, Object?>>[];
  final List<String> noiseCalls = <String>[];
  final List<double> rateCalls = <double>[];
  final List<double> volumeCalls = <double>[];
  final List<double> seekByCalls = <double>[];
  final List<Map<String, bool>> likeStateCalls = <Map<String, bool>>[];
  int pauseCount = 0;
  int stopCount = 0;

  void emitNative(Map<String, dynamic> event) => _handler?.call(event);

  @override
  void setEventHandler(void Function(Map<String, dynamic> event)? handler) {
    _handler = handler;
  }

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
    bool isPodcast = false,
    bool canLike = false,
    bool isLiked = false,
  }) async {
    playCalls.add(<String, Object?>{
      'url': url,
      'title': title,
      'artist': artist,
      'coverUrl': coverUrl,
      'positionSec': positionSec,
      'durationSec': durationSec,
      'isPodcast': isPodcast,
      'canLike': canLike,
      'isLiked': isLiked,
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
  Future<void> setPlaybackRate(double rate) async => rateCalls.add(rate);

  @override
  Future<void> setVolume(double volume) async => volumeCalls.add(volume);

  @override
  Future<void> seekBy(double deltaSec) async => seekByCalls.add(deltaSec);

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

  @override
  Future<void> updateLikeState({
    required bool canLike,
    required bool isLiked,
  }) async {
    likeStateCalls.add(<String, bool>{'canLike': canLike, 'isLiked': isLiked});
  }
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

  testWidgets(
    'Spec 13 Phase 2：唱片机「TA 的」分区（实时在听/红心/歌单/播客/历史/一键红心）与持久化递歌卡片及非唱片机页顶部轻提示条',
    (tester) async {
      tester.view.physicalSize = const Size(1280, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient();
      const liveTrack = MusicTrackView(
        id: 'netease:50001',
        source: 'netease',
        externalId: '50001',
        title: '夜航船',
        artist: '独立乐队',
        album: '冬夜集',
        durationSec: 215,
        streamUrl: 'https://cdn.invalid/50001.mp3',
      );
      const handoverTrack1 = MusicTrackView(
        id: 'netease:50002',
        source: 'netease',
        externalId: '50002',
        title: '晚风来信',
        artist: '民谣歌手',
        durationSec: 190,
        streamUrl: 'https://cdn.invalid/50002.mp3',
      );
      api.musicOverview = const MusicOverviewView(
        enabled: true,
        state: MusicPlaybackStateView(
          soundTrackMode: 'music',
          isPlaying: false,
          currentTrack: liveTrack,
          queue: [liveTrack],
        ),
        neteaseAuth: NeteaseAuthStatusView(
          enabled: true,
          isLoggedIn: true,
          nickname: '听众甲',
          userId: 1001,
        ),
      );
      api.musicSearchResults = [liveTrack, handoverTrack1];
      api.musicHandovers = [
        MusicHandoverView(
          id: 'ho_1',
          trackId: 'netease:50002',
          title: '晚风来信',
          artist: '民谣歌手',
          album: '南窗',
          durationSec: 190,
          note: '觉得今晚吹风时听这首正好',
          status: 'pending',
          createdAt: DateTime.now().millisecondsSinceEpoch,
          expiresAt: DateTime.now().millisecondsSinceEpoch + 3600000,
        ),
        MusicHandoverView(
          id: 'ho_2',
          trackId: 'netease:50001',
          title: '夜航船',
          artist: '独立乐队',
          durationSec: 215,
          note: '另一首备选',
          status: 'pending',
          createdAt: DateTime.now().millisecondsSinceEpoch - 1000,
          expiresAt: DateTime.now().millisecondsSinceEpoch + 3600000,
        ),
      ];
      api.residentMusicOverview = ResidentMusicOverviewView(
        playback: ResidentPlaybackStateView(
          status: 'listening',
          track: liveTrack,
          startedAt: DateTime.now().millisecondsSinceEpoch,
          expiresAt: DateTime.now().millisecondsSinceEpoch + 600000,
          note: '写日记时的背景音',
        ),
        stats: const ResidentMusicStatsView(
          likesCount: 1,
          playlistsCount: 1,
          podcastsCount: 1,
          historyCount: 1,
        ),
      );
      api.residentMusicLikes = [
        const ResidentMusicLikeView(
          trackId: 'netease:50001',
          title: '夜航船',
          artist: '独立乐队',
          album: '冬夜集',
          durationSec: 215,
          note: '副歌的风琴很温柔',
        ),
      ];
      api.residentMusicPlaylists = [
        const ResidentMusicPlaylistView(
          id: 'rpl_night',
          name: '深夜独处',
          description: '半夜听的歌',
          trackCount: 1,
        ),
      ];
      api.residentMusicPlaylistTracks = {
        'rpl_night': [
          const ResidentMusicPlaylistTrackView(
            playlistId: 'rpl_night',
            trackId: 'netease:50002',
            title: '晚风来信',
            artist: '民谣歌手',
            durationSec: 190,
            note: '第一首就放它',
          ),
        ],
      };
      api.residentPodcastSubs = [
        const ResidentPodcastSubView(
          radioId: 'netease_dj_radio:888',
          title: '午夜电波',
          host: '主播 A',
          note: '聊老电影很对胃口',
        ),
      ];
      api.residentMusicHistory = [
        ResidentMusicHistoryItemView(
          id: 1,
          trackId: 'netease:50001',
          title: '夜航船',
          artist: '独立乐队',
          durationSec: 215,
          listenedAt: DateTime.now().millisecondsSinceEpoch - 120000,
          note: '循环了两遍',
        ),
      ];

      const profile = ConnectionProfile(
        baseUrl: 'http://127.0.0.1:8787',
        token: 'test-token',
        deviceId: 'dev-p2',
        instanceId: 'inst-p2',
        deviceName: 'TestMac',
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
          home: Scaffold(
            body: TurntablePlayerPage(
              controller: controller,
              isWide: true,
              isVisible: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // 1) 唱片机顶部展示离线拉取到的持久化递歌卡 ho_1（附 +1 计数）
      expect(find.byKey(const Key('music_handover_card_ho_1')), findsOneWidget);
      expect(find.textContaining('觉得今晚吹风时听这首正好'), findsOneWidget);

      // 点「下一首播放」-> 调 accept 且把晚风来信插到队列下一首，随后自动展示第二张递歌卡 ho_2
      await tester.tap(find.byKey(const Key('handover_enqueue_next_ho_1')));
      await tester.pumpAndSettle();
      expect(
        api.musicHandoverActions.any((a) => a['id'] == 'ho_1' && a['action'] == 'accept'),
        isTrue,
      );
      expect(
        controller.musicController.state.queue.map((t) => t.id),
        contains('netease:50002'),
      );
      expect(find.byKey(const Key('music_handover_card_ho_2')), findsOneWidget);

      // 点「收起」-> 调 dismiss 清空递歌区
      await tester.tap(find.byKey(const Key('handover_dismiss_ho_2')));
      await tester.pumpAndSettle();
      expect(
        api.musicHandoverActions.any((a) => a['id'] == 'ho_2' && a['action'] == 'dismiss'),
        isTrue,
      );
      expect(find.byKey(const Key('music_handover_card_ho_2')), findsNothing);

      // 2) 切到「TA 的」分区：验证实时在听、红心、自建歌单详情、播客订阅与历史
      await tester.tap(find.byKey(const Key('turntable_tab_resident')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('resident_playback_card')), findsOneWidget);
      expect(find.textContaining('正在听'), findsOneWidget);
      expect(find.textContaining('写日记时的背景音'), findsOneWidget);
      expect(find.textContaining('副歌的风琴很温柔'), findsOneWidget);

      // 一键红心到我的网易云
      await tester.tap(find.byKey(const Key('resident_hero_like_btn')));
      await tester.pumpAndSettle();
      expect(controller.musicController.isTrackLiked('netease:50001'), isTrue);

      // 切换 TA 的歌单 -> 点进详情 -> 播放全部
      await tester.tap(find.byKey(const Key('resident_subtab_playlists')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('resident_playlist_card_rpl_night')), findsOneWidget);
      await tester.tap(find.byKey(const Key('resident_playlist_card_rpl_night')));
      await tester.pumpAndSettle();
      expect(find.textContaining('第一首就放它'), findsOneWidget);
      await tester.tap(find.byKey(const Key('resident_playlist_play_all')));
      await tester.pumpAndSettle();
      expect(bridge.playCalls.last['title'], '晚风来信');

      // 返回歌单网格，再查看播客与听过历史
      await tester.tap(find.byTooltip('返回'));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('resident_subtab_podcasts')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('resident_podcast_card_netease_dj_radio:888')), findsOneWidget);
      expect(find.textContaining('午夜电波'), findsOneWidget);

      await tester.tap(find.byKey(const Key('resident_subtab_history')));
      await tester.pumpAndSettle();
      expect(find.textContaining('循环了两遍'), findsOneWidget);

      // 3) 非唱片机页收到新递歌 SSE -> 顶部轻弹暖纸提示条，关闭提示条不丢失持久化记录
      controller.setActiveRoomSpace('chat');
      controller.musicController.handleSseHandover(
        handover: MusicHandoverView(
          id: 'ho_live',
          trackId: 'netease:50002',
          title: '晚风来信',
          artist: '民谣歌手',
          note: '刚想到的这首',
          status: 'pending',
          createdAt: DateTime.now().millisecondsSinceEpoch,
          expiresAt: DateTime.now().millisecondsSinceEpoch + 3600000,
        ),
        showBanner: true,
      );
      await tester.pump();
      expect(find.byKey(const Key('music_handover_toast_ho_live')), findsOneWidget);
      await tester.tap(find.byKey(const Key('handover_toast_close_ho_live')));
      await tester.pump();
      expect(find.byKey(const Key('music_handover_toast_ho_live')), findsNothing);
      // 持久化递歌队列仍保留 ho_live，进唱片机可见
      expect(
        controller.musicController.pendingHandovers.any((h) => h.id == 'ho_live'),
        isTrue,
      );
    },
  );

  testWidgets(
    'Spec 13 Phase 2 审查回归：TA 的分区防请求风暴、切换实例清空残留、递歌失败回滚/409同步、无误导提示与 320px 窄屏无溢出',
    (tester) async {
      tester.view.physicalSize = const Size(320, 740);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = _Phase2ReviewFakeApi();
      const trackA = MusicTrackView(
        id: 'netease:60001',
        source: 'netease',
        externalId: '60001',
        title: '有源歌曲',
        artist: '乐队 A',
        durationSec: 180,
        streamUrl: 'https://cdn.invalid/60001.mp3',
      );
      api.musicOverview = const MusicOverviewView(
        enabled: true,
        state: MusicPlaybackStateView(
          soundTrackMode: 'music',
          isPlaying: false,
          currentTrack: trackA,
          queue: [trackA],
        ),
      );
      api.musicHandovers = [
        MusicHandoverView(
          id: 'ho_fail_play',
          trackId: 'netease:60002',
          title: 'VIP 无源歌曲',
          artist: '乐队 B',
          status: 'pending',
          createdAt: DateTime.now().millisecondsSinceEpoch,
          expiresAt: DateTime.now().millisecondsSinceEpoch + 3600000,
        ),
      ];
      api.failLikesOnce = true;

      const profile1 = ConnectionProfile(
        baseUrl: 'http://127.0.0.1:8787',
        token: 'tok-1',
        deviceId: 'dev-1',
        instanceId: 'inst-1',
        deviceName: 'Test1',
      );
      const profile2 = ConnectionProfile(
        baseUrl: 'http://127.0.0.1:8788',
        token: 'tok-2',
        deviceId: 'dev-2',
        instanceId: 'inst-2',
        deviceName: 'Test2',
      );
      final bridge = _TestMusicBridge();
      final controller = AppController(
        api: api,
        storage: MemorySessionStorage(profile1),
        musicBridge: bridge,
      );
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });
      await controller.initialize();

      // P3：即使 getMusicState 失败，initialize / refreshOverview 仍独立拉取递歌与 TA 状态
      api.failMusicState = true;
      final handoversBefore = api.handoverFetchCount;
      await controller.musicController.refreshOverview();
      await tester.pump();
      expect(api.handoverFetchCount, greaterThan(handoversBefore));
      api.failMusicState = false;

      // P2：播放失败时不得标记 accept 或吞掉递歌卡
      final playOk = await controller.musicController.acceptHandoverAndPlay(
        api.musicHandovers.first,
      );
      expect(playOk, isFalse);
      expect(api.musicHandoverActions, isEmpty);
      expect(
        controller.musicController.pendingHandovers.any((h) => h.id == 'ho_fail_play'),
        isTrue,
      );

      // P2：dismiss 遇到非 409 错误时回滚卡片并返 false；遇到 409 时不回滚并同步
      api.dismissError = const ApiException(statusCode: 500, code: 'SERVER_ERR', message: '网络异常');
      final dismissFail = await controller.musicController.dismissHandover(
        api.musicHandovers.first,
      );
      expect(dismissFail, isFalse);
      expect(
        controller.musicController.pendingHandovers.any((h) => h.id == 'ho_fail_play'),
        isTrue,
      );

      api.dismissError = const ApiException(
        statusCode: 409,
        code: 'HANDOVER_ALREADY_HANDLED',
        message: '已处理',
      );
      final dismiss409 = await controller.musicController.dismissHandover(
        api.musicHandovers.first,
      );
      expect(dismiss409, isTrue);
      expect(
        controller.musicController.pendingHandovers.any((h) => h.id == 'ho_fail_play'),
        isFalse,
      );
      api.dismissError = null;

      // P2：下一首与当前歌曲相同时返回 alreadyCurrent，不弹出误导「加入下一首」提示
      expect(await controller.musicController.playTrack(trackA), isTrue);
      api.musicHandovers = [
        MusicHandoverView(
          id: 'ho_same',
          trackId: trackA.id,
          title: trackA.title,
          artist: trackA.artist,
          status: 'pending',
          createdAt: DateTime.now().millisecondsSinceEpoch,
          expiresAt: DateTime.now().millisecondsSinceEpoch + 3600000,
        ),
      ];
      await controller.musicController.refreshHandovers();
      expect(
        await controller.musicController.acceptHandoverEnqueueNext(api.musicHandovers.first),
        MusicEnqueueNextResult.alreadyCurrent,
      );

      // 挂载 320px 窄屏唱片机页，准备测试 P1 防风暴与 P3 窄屏不溢出
      api.residentMusicLikes = List.generate(
        120,
        (i) => ResidentMusicLikeView(
          trackId: 'netease:${70000 + i}',
          title: '歌曲 $i',
          artist: '歌手',
          durationSec: 180,
        ),
      );
      api.residentMusicHistory = List.generate(
        105,
        (i) => ResidentMusicHistoryItemView(
          id: i + 1,
          trackId: 'netease:${70000 + i}',
          title: '历史 $i',
          artist: '歌手',
          durationSec: 180,
          listenedAt: DateTime.now().millisecondsSinceEpoch - i * 1000,
        ),
      );
      api.musicHandovers = const <MusicHandoverView>[];

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: TurntablePlayerPage(
              controller: controller,
              isWide: false,
              isVisible: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // P1：首次进入 TA 的分区时 likes 失败，随后多次播放进度 rebuild 不得反复重拉
      final likesCallsBefore = api.residentLikesFetchCount;
      await tester.tap(find.byKey(const Key('turntable_tab_resident')));
      await tester.pumpAndSettle();
      expect(api.residentLikesFetchCount, likesCallsBefore + 1);
      expect(find.text('重试'), findsOneWidget);

      for (var i = 0; i < 4; i += 1) {
        await controller.musicController.handleSseState(
          controller.musicController.state.copyWith(positionSec: (i + 1) * 5.0),
        );
        await tester.pump();
      }
      expect(api.residentLikesFetchCount, likesCallsBefore + 1);

      // 手动点击重试 -> 成功加载 likes(limit=100) & history(limit=50)，且 320px 窄屏无 RenderFlex 溢出
      await tester.tap(find.text('重试'));
      await tester.pumpAndSettle();
      expect(api.residentLikesFetchCount, likesCallsBefore + 2);
      expect(
        find.descendant(
          of: find.byKey(const Key('resident_subtab_likes')),
          matching: find.text('100'),
        ),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: find.byKey(const Key('resident_subtab_history')),
          matching: find.text('50'),
        ),
        findsOneWidget,
      );
      expect(tester.takeException(), isNull);

      // P2：切换连接 profile 后旧实例数据立即清空
      api.residentMusicLikes = const <ResidentMusicLikeView>[];
      api.residentMusicHistory = const <ResidentMusicHistoryItemView>[];
      api.residentMusicPlaylists = const <ResidentMusicPlaylistView>[];
      api.residentPodcastSubs = const <ResidentPodcastSubView>[];
      controller.profileNotifier.value = profile2;
      await tester.pumpAndSettle();
      expect(find.text('还没有红心曲目'), findsOneWidget);
      expect(find.text('歌曲 0'), findsNothing);
    },
  );

  test('Phase 3: 播客倍速控制、切回普通歌曲自动归零 1.0x 与 ±15s seekBy / remoteSkip', () async {
    final api = FakePsyberApiClient();
    final bridge = _TestMusicBridge();
    const profile = ConnectionProfile(
      baseUrl: 'https://example.com',
      token: 'tok',
      deviceId: 'dev-p3-rate',
      instanceId: 'inst-p3-rate',
      deviceName: 'Mac',
    );
    final music = MusicController(
      api: api,
      getProfile: () => profile,
      bridge: bridge,
    );
    addTearDown(music.dispose);

    const podcast = MusicTrackView(
      id: 'netease_dj:7001',
      source: 'netease_dj',
      externalId: '7001',
      title: '随机波动 Ep.1',
      artist: '主播',
      album: '随机波动',
      durationSec: 1800,
      streamUrl: 'http://m701.music.126.net/yh.mp3',
      resourceType: 'program',
      radioId: 'netease_dj_radio:3001',
    );
    const song = MusicTrackView(
      id: 'netease:8001',
      source: 'netease',
      externalId: '8001',
      title: '晴天',
      artist: '周杰伦',
      durationSec: 260,
      streamUrl: 'http://m701.music.126.net/yh.mp3',
    );

    expect(podcast.isPodcast, isTrue);
    expect(song.isPodcast, isFalse);

    await music.playTrack(podcast);
    await music.setPlaybackRate(1.5);
    expect(music.playbackRate, 1.5);
    expect(bridge.rateCalls.last, 1.5);

    // ±15s 快进与锁屏 remoteSkip
    await music.seekBy(15);
    expect(music.positionSec, 15);
    expect(bridge.seekByCalls.last, 15);

    bridge.emitNative(<String, dynamic>{'type': 'remoteSkip', 'deltaSec': -15});
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(music.positionSec, 0);
    expect(bridge.seekByCalls.last, -15);

    // 切回普通歌曲时倍速自动归零 1.0x
    await music.playTrack(song);
    expect(music.playbackRate, 1.0);
    expect(bridge.rateCalls.last, 1.0);
  });

  test('Phase 3: 播客断点续播自动恢复与暂停/播完进度保存', () async {
    final api = FakePsyberApiClient();
    api.podcastProgressByProgram['netease_dj:7002'] = const PodcastProgressView(
      programId: 'netease_dj:7002',
      radioId: 'netease_dj_radio:3002',
      positionSec: 120,
      durationSec: 1800,
      completed: false,
    );
    final bridge = _TestMusicBridge();
    const profile = ConnectionProfile(
      baseUrl: 'https://example.com',
      token: 'tok',
      deviceId: 'dev-p3-resume',
      instanceId: 'inst-p3-resume',
      deviceName: 'Mac',
    );
    final music = MusicController(
      api: api,
      getProfile: () => profile,
      bridge: bridge,
    );
    addTearDown(music.dispose);

    const podcast = MusicTrackView(
      id: 'netease_dj:7002',
      source: 'netease_dj',
      externalId: '7002',
      title: '声动早咖啡',
      artist: '声动活泼',
      album: '声动早咖啡',
      durationSec: 1800,
      streamUrl: 'http://m701.music.126.net/yh.mp3',
      resourceType: 'program',
      radioId: 'netease_dj_radio:3002',
    );

    await music.playTrack(podcast);
    expect(bridge.playCalls.last['positionSec'], 120.0);

    // 模拟播放推进到 300 秒后暂停 -> 自动保存进度
    bridge.emitNative(<String, dynamic>{
      'type': 'progress',
      'positionSec': 300.0,
      'durationSec': 1800.0,
    });
    await music.togglePlay();
    expect(
      api.savedPodcastProgressCalls.any(
        (c) => c['programId'] == 'netease_dj:7002' && c['positionSec'] == 300.0 && c['completed'] == false,
      ),
      isTrue,
    );

    // 播完 -> 保存 completed: true
    bridge.emitNative(<String, dynamic>{'type': 'ended'});
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(
      api.savedPodcastProgressCalls.any(
        (c) => c['programId'] == 'netease_dj:7002' && c['completed'] == true,
      ),
      isTrue,
    );
  });

  testWidgets('Phase 3: 唱片机「播客」Tab 渲染最近收听、订阅与推荐并支持展开详情页', (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final api = FakePsyberApiClient();
    api.musicOverview = const MusicOverviewView(
      enabled: true,
      neteaseAuth: NeteaseAuthStatusView(
        enabled: true,
        isLoggedIn: true,
        nickname: 'Joy',
        userId: 1001,
      ),
    );
    const radio = PodcastRadioView(
      id: 'netease_dj_radio:9001',
      externalId: '9001',
      title: '故事FM',
      host: '爱哲',
      category: '人文',
      programCount: 2,
      subscribed: true,
    );
    const prog1 = PodcastProgramView(
      id: 'netease_dj:9101',
      externalId: '9101',
      radioId: 'netease_dj_radio:9001',
      radioTitle: '故事FM',
      title: 'E100 城市漫游者',
      host: '爱哲',
      durationSec: 1200,
      serialNum: 100,
    );
    api.subscribedPodcasts = const <PodcastRadioView>[radio];
    api.recommendPodcasts = const <PodcastRadioView>[radio];
    api.recentPodcasts = const <PodcastRecentItemView>[
      PodcastRecentItemView(program: prog1, positionSec: 240, completed: false),
    ];
    api.podcastProgramsByRadio['netease_dj_radio:9001'] = const <PodcastProgramView>[prog1];

    const profile = ConnectionProfile(
      baseUrl: 'https://example.com',
      token: 'tok',
      deviceId: 'dev-p3-ui',
      instanceId: 'inst-p3-ui',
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
    await controller.musicController.refreshOverview();

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: TurntablePlayerPage(
            controller: controller,
            isVisible: true,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('turntable_tab_podcast')));
    await tester.pumpAndSettle();

    expect(find.text('最近收听'), findsOneWidget);
    expect(find.text('我的订阅'), findsOneWidget);
    expect(find.text('E100 城市漫游者'), findsOneWidget);
    expect(find.text('故事FM'), findsWidgets);

    // 点开播客进入详情页
    await tester.tap(find.text('故事FM').first);
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('podcast_detail_sort_btn')), findsOneWidget);
    expect(find.text('倒序'), findsOneWidget);
    await tester.tap(find.byKey(const Key('podcast_detail_sort_btn')));
    await tester.pumpAndSettle();
    expect(find.text('正序'), findsOneWidget);
  });

  test('Phase 3 审查回归：HttpPsyberApiClient 与服务端播客 11 条接口及扁平/嵌套 JSON 契约一致', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));

    final recorded = <String, Map<String, Object?>>{};
    server.listen((HttpRequest req) async {
      final rawBody = await utf8.decoder.bind(req).join();
      final body = rawBody.isEmpty
          ? const <String, dynamic>{}
          : (jsonDecode(rawBody) as Map<String, dynamic>);
      final path = Uri.decodeComponent(req.uri.path);
      final qp = req.uri.queryParameters;
      recorded['${req.method} $path'] = <String, Object?>{'query': qp, 'body': body};

      Map<String, dynamic> resp;
      if (req.method == 'GET' && path == '/api/v1/music/podcasts/subscribed') {
        resp = <String, dynamic>{
          'podcasts': [
            {
              'id': 'netease_dj_radio:77001',
              'source': 'netease_dj_radio',
              'title': '深夜咖啡馆电台',
              'host': '林主播',
              'programCount': 42,
              'subCount': 1200,
            },
          ],
        };
      } else if (req.method == 'POST' && path == '/api/v1/music/podcasts/netease_dj_radio:77001/subscribe') {
        resp = <String, dynamic>{'ok': true, 'subscribed': body['subscribe'] == true};
      } else if (req.method == 'GET' && path == '/api/v1/music/podcasts/recommend') {
        resp = <String, dynamic>{
          'podcasts': [
            {
              'id': 'netease_dj_radio:77002',
              'source': 'netease_dj_radio',
              'title': '科技漫谈',
              'host': '陈主播',
            },
          ],
        };
      } else if (req.method == 'GET' && path == '/api/v1/music/podcasts/recent') {
        resp = <String, dynamic>{
          'items': [
            {
              'programId': 'netease_dj:88001',
              'radioId': 'netease_dj_radio:77001',
              'title': 'EP42 雨夜读诗',
              'radioTitle': '深夜咖啡馆电台',
              'host': '林主播',
              'durationSec': 2700,
              'mainTrackId': '55001',
              'playedAt': 1700000000000,
              'positionSec': 1100,
              'completed': false,
            },
          ],
        };
      } else if (req.method == 'GET' && path == '/api/v1/music/search' && qp['type'] == 'podcast') {
        resp = <String, dynamic>{
          'podcasts': [
            {'id': 'netease_dj_radio:77001', 'title': '深夜咖啡馆电台', 'host': '林主播'},
          ],
        };
      } else if (req.method == 'GET' && path == '/api/v1/music/search' && qp['type'] == 'voice') {
        resp = <String, dynamic>{
          'voices': [
            {
              'id': 'netease_dj:88001',
              'radioId': 'netease_dj_radio:77001',
              'radioTitle': '深夜咖啡馆电台',
              'title': 'EP42 雨夜读诗',
              'host': '林主播',
              'durationSec': 2700,
              'createTime': 1700000001000,
            },
          ],
        };
      } else if (req.method == 'GET' && path == '/api/v1/music/podcasts/netease_dj_radio:77001') {
        resp = <String, dynamic>{
          'podcast': {
            'id': 'netease_dj_radio:77001',
            'title': '深夜咖啡馆电台',
            'host': '林主播',
            'programCount': 42,
          },
        };
      } else if (req.method == 'GET' && path == '/api/v1/music/podcasts/netease_dj_radio:77001/programs') {
        resp = <String, dynamic>{
          'radioId': 'netease_dj_radio:77001',
          'total': 2,
          'limit': 30,
          'offset': 0,
          'asc': true,
          'hasMore': false,
          'programs': [
            {
              'id': 'netease_dj:88002',
              'radioId': 'netease_dj_radio:77001',
              'radioTitle': '深夜咖啡馆电台',
              'title': 'EP41 冬日书单',
              'host': '林主播',
              'durationSec': 1800,
              'createTime': 1700000002000,
            },
          ],
        };
      } else if (req.method == 'GET' && path == '/api/v1/music/podcasts/progress') {
        resp = <String, dynamic>{
          'progress': {
            'actor': 'user',
            'programId': qp['programId'],
            'radioId': 'netease_dj_radio:77001',
            'positionSec': 600,
            'durationSec': 2700,
            'completed': false,
          },
        };
      } else if (req.method == 'POST' && path == '/api/v1/music/podcasts/progress') {
        resp = <String, dynamic>{
          'ok': true,
          'progress': {
            'programId': body['programId'],
            'radioId': body['radioId'],
            'positionSec': body['positionSec'],
            'durationSec': body['durationSec'],
            'completed': body['completed'],
          },
        };
      } else if (req.method == 'GET' && path == '/api/v1/music/podcasts/netease_dj:88001/transcript') {
        resp = <String, dynamic>{
          'programId': 'netease_dj:88001',
          'status': 'ready',
          'engine': 'apple_speech',
          'language': 'zh-CN',
          'transcript': {
            'programId': 'netease_dj:88001',
            'source': 'netease_dj',
            'engine': 'apple_speech',
            'language': 'zh-CN',
            'segments': [
              {'startSec': 0, 'endSec': 6, 'text': '大家好欢迎收听'},
            ],
            'fullText': '大家好欢迎收听',
            'createdAt': 1700000009000,
          },
        };
      } else if (req.method == 'POST' && path == '/api/v1/music/podcasts/netease_dj:88001/transcript') {
        resp = <String, dynamic>{
          'programId': 'netease_dj:88001',
          'status': 'running',
          'language': body['language'] ?? 'zh-CN',
        };
      } else {
        req.response.statusCode = 404;
        req.response.write(jsonEncode({'error': {'code': 'NOT_FOUND', 'message': path}}));
        await req.response.close();
        return;
      }

      req.response.statusCode = 200;
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode(resp));
      await req.response.close();
    });

    final client = HttpPsyberApiClient(
      clientFactory: () => PsyberHttpOverrides().createHttpClient(null),
    );
    final baseUrl = Uri(scheme: 'http', host: InternetAddress.loopbackIPv4.address, port: server.port).toString();
    final profile = ConnectionProfile(
      baseUrl: baseUrl,
      token: 'tok-contract',
      deviceId: 'dev-contract',
      instanceId: 'inst-contract',
      deviceName: 'Mac',
    );

    final subscribed = await client.getSubscribedPodcasts(profile);
    expect(subscribed.single.id, 'netease_dj_radio:77001');
    expect(subscribed.single.externalId, '77001');

    final subOk = await client.subscribePodcast(
      profile,
      rid: 'netease_dj_radio:77001',
      subscribe: false,
    );
    expect(subOk, isTrue);
    expect(
      (recorded['POST /api/v1/music/podcasts/netease_dj_radio:77001/subscribe']?['body'] as Map?)?['subscribe'],
      isFalse,
    );

    final recs = await client.getRecommendPodcasts(profile, limit: 10);
    expect(recs.single.id, 'netease_dj_radio:77002');

    final recents = await client.getRecentPodcasts(profile, limit: 10);
    expect(recents.single.program.id, 'netease_dj:88001');
    expect(recents.single.program.externalId, '88001');
    expect(recents.single.program.title, 'EP42 雨夜读诗');
    expect(recents.single.positionSec, 1100);

    final searchedPods = await client.searchPodcasts(profile, '深夜');
    expect(searchedPods.single.id, 'netease_dj_radio:77001');

    final searchedVoices = await client.searchVoices(profile, '雨夜');
    expect(searchedVoices.single.id, 'netease_dj:88001');
    expect(searchedVoices.single.externalId, '88001');
    expect(searchedVoices.single.publishedAt, 1700000001000);

    final detail = await client.getPodcastDetail(profile, 'netease_dj_radio:77001');
    expect(detail?.title, '深夜咖啡馆电台');

    final progs = await client.getPodcastPrograms(profile, 'netease_dj_radio:77001', asc: true);
    expect(progs.count, 2);
    expect(progs.programs.single.id, 'netease_dj:88002');
    expect(progs.programs.single.publishedAt, 1700000002000);

    final prog = await client.getPodcastProgress(profile, 'netease_dj:88001');
    expect(prog?.positionSec, 600);
    expect(
      (recorded['GET /api/v1/music/podcasts/progress']?['query'] as Map?)?['actor'],
      'user',
    );
    expect(
      (recorded['GET /api/v1/music/podcasts/progress']?['query'] as Map?)?['programId'],
      'netease_dj:88001',
    );

    final saved = await client.savePodcastProgress(
      profile,
      programId: 'netease_dj:88001',
      radioId: 'netease_dj_radio:77001',
      positionSec: 900,
      durationSec: 2700,
    );
    expect(saved?.positionSec, 900);

    final tr = await client.getPodcastTranscript(profile, 'netease_dj:88001');
    expect(tr.status, 'ready');
    expect(tr.engine, 'apple_speech');
    expect(tr.segments.single.text, '大家好欢迎收听');
    expect(tr.fullText, '大家好欢迎收听');
    expect(tr.updatedAt, 1700000009000);

    final triggered = await client.triggerPodcastTranscription(
      profile,
      'netease_dj:88001',
      locale: 'zh-CN',
      force: true,
    );
    expect(triggered.status, 'running');
    expect(
      (recorded['POST /api/v1/music/podcasts/netease_dj:88001/transcript']?['body'] as Map?)?['language'],
      'zh-CN',
    );
  });

  testWidgets(
    'Phase 3 审查回归：MusicNowPlayingPage 播客文稿 pending 不误显示转写中、无 build 内 setState 且触发转写切 running',
    (tester) async {
      tester.view.physicalSize = const Size(1280, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final api = _TranscriptPhase3FakeApi();
      const podcastTrack = MusicTrackView(
        id: 'netease_dj:95001',
        source: 'netease_dj',
        externalId: '95001',
        title: 'EP01 离线文稿状态机验证',
        artist: '林主播',
        album: '深夜电台',
        durationSec: 1800,
        streamUrl: 'https://cdn.invalid/60001.mp3',
        resourceType: 'program',
        radioId: 'netease_dj_radio:77001',
        description: '节目简介文本',
      );
      api.musicOverview = const MusicOverviewView(
        enabled: true,
        state: MusicPlaybackStateView(
          soundTrackMode: 'music',
          isPlaying: false,
          currentTrack: podcastTrack,
          queue: [podcastTrack],
        ),
      );
      api.podcastTranscriptByProgram['netease_dj:95001'] = const PodcastTranscriptStatusView(
        programId: 'netease_dj:95001',
        status: 'pending',
      );

      const profile = ConnectionProfile(
        baseUrl: 'https://example.com',
        token: 'tok',
        deviceId: 'dev-p3-tr',
        instanceId: 'inst-p3-tr',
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
      await controller.musicController.refreshOverview();

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: MusicNowPlayingPage(controller: controller),
        ),
      );
      await tester.pumpAndSettle();

      expect(tester.takeException(), isNull);
      expect(find.byKey(const Key('podcast_transcribe_trigger_btn')), findsOneWidget);
      expect(find.textContaining('正在本地离线转写中'), findsNothing);

      await tester.tap(find.byKey(const Key('podcast_transcribe_trigger_btn')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(api.triggerCount, 1);
      expect(find.textContaining('正在本地离线转写中'), findsOneWidget);
    },
  );

  testWidgets(
    '优化回归：主聊天气泡内嵌递歌卡片（支持播放/暂停、下一首、收起与撤回清空）',
    (tester) async {
      final api = FakePsyberApiClient();
      const handover = MusicHandoverView(
        id: 'ho-chat-1',
        trackId: 'netease:8801',
        title: '夜航船',
        artist: '陈粒',
        album: '如也',
        durationSec: 215,
        note: '今晚很适合听这首',
        status: 'pending',
      );
      api.musicOverview = const MusicOverviewView(
        enabled: true,
        state: MusicPlaybackStateView(soundTrackMode: 'music', isPlaying: false),
      );
      api.musicHandovers = const [handover];

      // 1) TimelineItem.fromJson 正确解析 musicHandovers，撤回时清空
      final parsedItem = TimelineItem.fromJson({
        'id': 'ev-chat-ho-1',
        'seq': 10,
        'sessionId': 's-1',
        'role': 'assistant',
        'kind': 'chat',
        'content': '给你递了一首歌',
        'createdAt': 1776600000000,
        'musicHandovers': [
          {
            'id': 'ho-chat-1',
            'trackId': 'netease:8801',
            'title': '夜航船',
            'artist': '陈粒',
            'album': '如也',
            'durationSec': 215,
            'note': '今晚很适合听这首',
            'status': 'pending',
          },
        ],
      });
      expect(parsedItem.musicHandovers.length, 1);
      expect(parsedItem.musicHandovers.first.id, 'ho-chat-1');

      final retractedItem = TimelineItem.fromJson({
        'id': 'ev-chat-ho-2',
        'seq': 11,
        'sessionId': 's-1',
        'role': 'assistant',
        'kind': 'chat',
        'content': '',
        'retracted': true,
        'createdAt': 1776600001000,
        'musicHandovers': [
          {'id': 'ho-chat-1', 'trackId': 'netease:8801', 'title': '夜航船'},
        ],
      });
      expect(retractedItem.musicHandovers, isEmpty);

      // 2) MessageBubbleRow 内嵌渲染 ChatMusicHandoverCard，支持在聊天里直接播放与暂停
      const profile = ConnectionProfile(
        baseUrl: 'https://example.com',
        token: 'tok',
        deviceId: 'dev-chat-ho',
        instanceId: 'inst-chat-ho',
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
      await controller.musicController.refreshOverview();
      await controller.musicController.refreshHandovers();

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: MessageBubbleRow(
              item: parsedItem,
              controller: controller,
              doorState: DoorState.open,
              isLatestUserMessage: false,
              showRecallBar: false,
              isInActiveSession: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('chat_music_handover_card_ho-chat-1')), findsOneWidget);
      expect(find.text('夜航船'), findsOneWidget);
      expect(find.text('“今晚很适合听这首”'), findsOneWidget);
      expect(find.byKey(const Key('chat_handover_play_ho-chat-1')), findsOneWidget);
      expect(find.byKey(const Key('chat_handover_enqueue_ho-chat-1')), findsOneWidget);
      expect(find.byKey(const Key('chat_handover_dismiss_ho-chat-1')), findsOneWidget);

      await tester.tap(find.byKey(const Key('chat_handover_play_ho-chat-1')));
      await tester.pumpAndSettle();
      expect(controller.musicController.state.currentTrack?.id, 'netease:8801');
      expect(controller.musicController.isPlaying, isTrue);
      expect(find.text('暂停'), findsOneWidget);
      // 接收后不再是 pending，「收起」按钮自动隐藏
      expect(find.byKey(const Key('chat_handover_dismiss_ho-chat-1')), findsNothing);
    },
  );

  test(
    '优化回归：私人漫游 FM 携带 excludeIds 单次续播突破 6 首循环，耗尽时不放大重试',
    () async {
      final api = _RoamingFmFakeApi();
      const profile = ConnectionProfile(
        baseUrl: 'https://example.com',
        token: 'tok',
        deviceId: 'dev-fm-inf',
        instanceId: 'inst-fm-inf',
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

      final started = await controller.musicController.startPersonalFm();
      expect(started, isTrue);
      // 初始 3 首 + 首次自动预取 3 首 = 6 首
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(controller.musicController.state.queue.length, 6);

      // 连续播完/切歌，触发续播并突破 6 首拿到第 7..9 首
      for (var i = 0; i < 6; i++) {
        await controller.musicController.playNext(fromEnded: true);
        await Future<void>.delayed(const Duration(milliseconds: 20));
      }
      expect(controller.musicController.state.queue.length, greaterThanOrEqualTo(9));
      expect(
        controller.musicController.state.queue.map((t) => t.id).toSet().length,
        controller.musicController.state.queue.length,
      );
      // 确认后续请求确实携带了 excludeIds
      expect(api.excludeHistory.where((e) => e.isNotEmpty), isNotEmpty);

      // 服务端耗尽返回空列表时，切到队尾仅触发单次续播请求，不做客户端三重重试放大
      api.exhausted = true;
      final remaining = controller.musicController.state.queue.length -
          controller.musicController.state.queue.indexWhere(
            (t) => t.id == controller.musicController.state.currentTrack?.id,
          ) -
          1;
      for (var i = 0; i < remaining; i++) {
        await controller.musicController.playNext(fromEnded: true);
        await Future<void>.delayed(const Duration(milliseconds: 10));
      }
      final beforeCalls = api.excludeHistory.length;
      await controller.musicController.playNext(fromEnded: true);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(api.excludeHistory.length - beforeCalls, 1);
    },
  );

  testWidgets(
    '许愿盒：播客分集页解析双人进度并展示 TA 的已听徽章、用户已听徽章与短评备忘',
    (tester) async {
      // 1) JSON 契约：PodcastProgramView.fromJson 解析 userProgress 与 residentProgress（含 note）
      final parsedProgram = PodcastProgramView.fromJson({
        'id': 'netease_dj:92001',
        'radioId': 'netease_dj_radio:9001',
        'radioTitle': '故事FM',
        'title': 'E901 深夜出租车司机',
        'host': '爱哲',
        'durationSec': 1800,
        'serialNum': 901,
        'userProgress': {
          'actor': 'user',
          'programId': 'netease_dj:92001',
          'radioId': 'netease_dj_radio:9001',
          'positionSec': 1800,
          'durationSec': 1800,
          'completed': true,
          'note': '通勤听完',
        },
        'residentProgress': {
          'actor': 'resident',
          'programId': 'netease_dj:92001',
          'radioId': 'netease_dj_radio:9001',
          'positionSec': 1800,
          'durationSec': 1800,
          'completed': true,
          'note': '昨天刚一起聊过这期，夜班司机那段太戳了',
        },
      });
      expect(parsedProgram.userProgress?.completed, isTrue);
      expect(parsedProgram.userProgress?.note, '通勤听完');
      expect(parsedProgram.residentProgress?.completed, isTrue);
      expect(parsedProgram.residentProgress?.note, '昨天刚一起聊过这期，夜班司机那段太戳了');

      // 2) UI 渲染：PodcastRadioDetailPane 展示 TA 已听徽章、我已听徽章、短评备忘与听到进度徽章
      tester.view.physicalSize = const Size(1280, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final api = FakePsyberApiClient();
      api.musicOverview = const MusicOverviewView(
        enabled: true,
        neteaseAuth: NeteaseAuthStatusView(
          enabled: true,
          isLoggedIn: true,
          nickname: 'Joy',
          userId: 1001,
        ),
      );
      const radio = PodcastRadioView(
        id: 'netease_dj_radio:9001',
        externalId: '9001',
        title: '故事FM',
        host: '爱哲',
        category: '人文',
        programCount: 2,
        subscribed: true,
      );
      const halfListenedProgram = PodcastProgramView(
        id: 'netease_dj:92002',
        externalId: '92002',
        radioId: 'netease_dj_radio:9001',
        radioTitle: '故事FM',
        title: 'E900 县城书店十年',
        host: '爱哲',
        durationSec: 1500,
        serialNum: 900,
        residentProgress: PodcastProgressView(
          actor: 'resident',
          programId: 'netease_dj:92002',
          radioId: 'netease_dj_radio:9001',
          positionSec: 420,
          durationSec: 1500,
          completed: false,
        ),
      );
      api.subscribedPodcasts = const <PodcastRadioView>[radio];
      api.podcastProgramsByRadio['netease_dj_radio:9001'] = <PodcastProgramView>[
        parsedProgram,
        halfListenedProgram,
      ];

      const profile = ConnectionProfile(
        baseUrl: 'https://example.com',
        token: 'tok',
        deviceId: 'dev-wish-ui',
        instanceId: 'inst-wish-ui',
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
      await controller.musicController.refreshOverview();

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: TurntablePlayerPage(
              controller: controller,
              isVisible: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('turntable_tab_podcast')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('故事FM').first);
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('podcast_program_resident_badge_netease_dj:92001')), findsOneWidget);
      expect(find.byKey(const Key('podcast_program_user_badge_netease_dj:92001')), findsOneWidget);
      expect(find.byKey(const Key('podcast_program_resident_note_netease_dj:92001')), findsOneWidget);
      expect(find.textContaining('昨天刚一起聊过这期'), findsOneWidget);
      expect(find.byKey(const Key('podcast_program_user_note_netease_dj:92001')), findsOneWidget);
      expect(find.textContaining('通勤听完'), findsOneWidget);
      expect(find.textContaining('我已听'), findsOneWidget);
      expect(find.byKey(const Key('podcast_program_resident_badge_netease_dj:92002')), findsOneWidget);
      expect(find.textContaining('听到 07:00'), findsOneWidget);
    },
  );
}

class _Phase2ReviewFakeApi extends FakePsyberApiClient {
  bool failMusicState = false;
  bool failLikesOnce = false;
  ApiException? dismissError;
  int handoverFetchCount = 0;
  int residentLikesFetchCount = 0;

  @override
  Future<MusicOverviewView> getMusicState(ConnectionProfile profile) async {
    if (failMusicState) {
      throw const ApiException(statusCode: 502, code: 'UPSTREAM_ERR', message: '状态失败');
    }
    return super.getMusicState(profile);
  }

  @override
  Future<MusicTrackView> parseMusicTrack(
    ConnectionProfile profile,
    String trackId,
  ) async {
    if (trackId == 'netease:60002') {
      return const MusicTrackView(
        id: 'netease:60002',
        source: 'netease',
        externalId: '60002',
        title: 'VIP 无源歌曲',
        artist: '乐队 B',
        durationSec: 180,
      );
    }
    return super.parseMusicTrack(profile, trackId);
  }

  @override
  Future<MusicHandoversPageView> getMusicHandovers(
    ConnectionProfile profile, {
    String status = 'pending',
    int limit = 20,
  }) async {
    handoverFetchCount += 1;
    return super.getMusicHandovers(profile, status: status, limit: limit);
  }

  @override
  Future<MusicHandoverView?> actOnMusicHandover(
    ConnectionProfile profile,
    String handoverId, {
    required String action,
  }) async {
    if (action == 'dismiss' && dismissError != null) {
      throw dismissError!;
    }
    return super.actOnMusicHandover(profile, handoverId, action: action);
  }

  @override
  Future<List<ResidentMusicLikeView>> getResidentMusicLikes(
    ConnectionProfile profile, {
    int limit = 100,
  }) async {
    residentLikesFetchCount += 1;
    if (failLikesOnce) {
      failLikesOnce = false;
      throw const ApiException(statusCode: 500, code: 'FAIL_ONCE', message: '模拟加载失败');
    }
    return super.getResidentMusicLikes(profile, limit: limit);
  }
}

class _TranscriptPhase3FakeApi extends FakePsyberApiClient {
  int triggerCount = 0;

  @override
  Future<PodcastTranscriptStatusView> triggerPodcastTranscription(
    ConnectionProfile profile,
    String programId, {
    String? locale,
    bool force = false,
  }) async {
    triggerCount += 1;
    final running = PodcastTranscriptStatusView(
      programId: programId,
      status: 'running',
      locale: locale ?? 'zh-CN',
    );
    podcastTranscriptByProgram[programId] = running;
    return running;
  }
}

class _RoamingFmFakeApi extends FakePsyberApiClient {
  int _nextTrackNum = 1;
  bool exhausted = false;
  final List<List<String>> excludeHistory = <List<String>>[];

  MusicTrackView _makeTrack(int n) => MusicTrackView(
        id: 'netease:${9000 + n}',
        source: 'netease',
        externalId: '${9000 + n}',
        title: '漫游曲目 $n',
        artist: '歌手 $n',
        durationSec: 180,
        streamUrl: 'http://localhost/fm_$n.mp3',
      );

  @override
  Future<List<MusicTrackView>> getMusicFm(
    ConnectionProfile profile, {
    List<String> excludeIds = const <String>[],
  }) async {
    excludeHistory.add(List<String>.from(excludeIds));
    if (exhausted) return const <MusicTrackView>[];
    final excluded = excludeIds.toSet();
    final batch = <MusicTrackView>[];
    while (batch.length < 3) {
      final track = _makeTrack(_nextTrackNum++);
      if (!excluded.contains(track.id)) {
        batch.add(track);
      }
    }
    return batch;
  }
}
