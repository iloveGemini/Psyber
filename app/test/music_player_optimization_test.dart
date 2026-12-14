import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/music/music_controller.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/music/music_cover_art.dart';
import 'package:psyber_app/features/music/music_drawer_sheet.dart';
import 'package:psyber_app/features/music/music_mini_capsule.dart';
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
    double positionSec = 0,
    double durationSec = 0,
  }) async {
    playCalls.add(<String, Object?>{'url': url, 'title': title, 'artist': artist});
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
    double positionSec = 0,
    double durationSec = 0,
    bool isPlaying = false,
  }) async {}
}

void main() {
  testWidgets(
    '音乐播放器优化回归：封面展示、歌单网格与详情钻取、无限私人漫游自动去重补池与不喜欢切歌',
    (tester) async {
      // 1) 模型解析：歌单扩展字段与曲目 copyWith(coverUrl)
      final parsedPl = MusicPlaylistSummaryView.fromJson(const <String, dynamic>{
        'id': 'netease:9001',
        'source': 'netease',
        'externalId': '9001',
        'name': '我喜欢的音乐',
        'coverUrl': 'https://cdn.invalid/pl.jpg',
        'trackCount': 42,
        'isFavorite': true,
        'isMine': true,
        'copywriter': '收藏的深夜歌单',
      });
      expect(parsedPl.isFavorite, isTrue);
      expect(parsedPl.isMine, isTrue);
      expect(parsedPl.copywriter, '收藏的深夜歌单');
      expect(parsedPl.coverUrl, 'https://cdn.invalid/pl.jpg');

      const baseTrack = MusicTrackView(
        id: 'netease:1',
        source: 'netease',
        externalId: '1',
        title: '雾灯',
        artist: '乐队甲',
      );
      expect(
        baseTrack.copyWith(coverUrl: 'https://cdn.invalid/t1.jpg').coverUrl,
        'https://cdn.invalid/t1.jpg',
      );

      tester.view.physicalSize = const Size(1280, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient();
      api.musicOverview = const MusicOverviewView(
        enabled: true,
        localTrackCount: 1,
        neteaseAuth: NeteaseAuthStatusView(
          enabled: true,
          isLoggedIn: true,
          nickname: '测试听众',
          userId: 1001,
        ),
        state: MusicPlaybackStateView(
          soundTrackMode: 'music',
          isPlaying: false,
          currentTrack: MusicTrackView(
            id: 'local:demo.mp3',
            source: 'local',
            externalId: 'demo.mp3',
            title: '窗边雨',
            artist: '本地采样',
            streamUrl: '/api/v1/music/local/local%3Ademo.mp3/stream',
            durationSec: 185,
          ),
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
          trackCount: 2,
          isFavorite: true,
          isMine: true,
          copywriter: '常听收藏',
        ),
      ];
      api.musicPlaylistTracks = const {
        'netease:9001': [
          MusicTrackView(
            id: 'netease:p1',
            source: 'netease',
            externalId: 'p1',
            title: '歌单曲目一',
            artist: '歌手甲',
            durationSec: 210,
            streamUrl: 'https://cdn.invalid/p1.mp3',
            lrcText: '',
          ),
          MusicTrackView(
            id: 'netease:p2',
            source: 'netease',
            externalId: 'p2',
            title: '歌单曲目二',
            artist: '歌手乙',
            durationSec: 195,
            streamUrl: 'https://cdn.invalid/p2.mp3',
            lrcText: '',
          ),
        ],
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
            id: 'netease:fm4',
            source: 'netease',
            externalId: 'fm4',
            title: '漫游四号',
            artist: '电台歌手 D',
            durationSec: 215,
            streamUrl: 'https://cdn.invalid/fm4.mp3',
            lrcText: '',
          ),
          MusicTrackView(
            id: 'netease:fm5',
            source: 'netease',
            externalId: 'fm5',
            title: '漫游五号',
            artist: '电台歌手 E',
            durationSec: 220,
            streamUrl: 'https://cdn.invalid/fm5.mp3',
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
      await tester.pump();
      final music = controller.musicController;

      // 2) 迷你胶囊封面渲染、长歌词横向滚动与长按收起菜单（保留红心，精简常驻 X）
      await music.playTrack(
        const MusicTrackView(
          id: 'netease:marquee1',
          source: 'netease',
          externalId: 'marquee1',
          title: 'Timeless (duet with a very long featuring artist name)',
          artist: '歌手',
          durationSec: 210,
          streamUrl: 'https://cdn.invalid/marquee1.mp3',
          lrcText:
              '[00:00.00]This is timeless, like a very long lyric line that definitely needs horizontal marquee scrolling',
        ),
      );
      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: Stack(
              children: [
                MusicMiniCapsule(
                  controller: music,
                  onOpenDrawer: () {},
                ),
              ],
            ),
          ),
        ),
      );
      await tester.pump();
      expect(find.byKey(const Key('music_capsule_cover')), findsOneWidget);
      expect(find.byKey(const Key('music_capsule_like')), findsOneWidget);
      expect(find.byKey(const Key('music_capsule_close')), findsNothing);
      expect(find.byType(MusicCoverArt), findsOneWidget);

      // 超过 1.1s 停顿后触发横向跑马灯滚动（偏移 > 0）
      final subScrollFinder = find.descendant(
        of: find.byKey(const Key('music_capsule_subtitle')),
        matching: find.byType(SingleChildScrollView),
      );
      expect(subScrollFinder, findsOneWidget);
      final scrollWidget = tester.widget<SingleChildScrollView>(subScrollFinder);
      expect(scrollWidget.controller!.offset, 0.0);
      await tester.pump(const Duration(milliseconds: 1200));
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pump();
      expect(scrollWidget.controller!.offset, greaterThan(0.0));

      // 桌面端切出再切回 App（触发 onAppPaused -> onAppResumed -> connectAndSync），
      // 播放态、暂停按钮与封面旋转不得被重置为暂停
      controller.onAppPaused();
      await tester.pump();
      controller.onAppResumed();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(music.isPlaying, isTrue);
      expect(
        find.descendant(
          of: find.byKey(const Key('music_capsule_play_pause')),
          matching: find.byIcon(PhosphorIconsFill.pause),
        ),
        findsOneWidget,
      );
      final spinBefore = tester
          .widget<RotationTransition>(
            find.descendant(
              of: find.byKey(const Key('music_mini_capsule')),
              matching: find.byType(RotationTransition),
            ),
          )
          .turns
          .value;
      await tester.pump(const Duration(milliseconds: 400));
      final spinAfter = tester
          .widget<RotationTransition>(
            find.descendant(
              of: find.byKey(const Key('music_mini_capsule')),
              matching: find.byType(RotationTransition),
            ),
          )
          .turns
          .value;
      expect(spinAfter, isNot(spinBefore));

      // 长按胶囊弹出菜单可停止播放并收起胶囊
      await tester.longPress(find.byKey(const Key('music_mini_capsule')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 200));
      expect(find.text('停止并收起胶囊'), findsOneWidget);
      await tester.tap(find.text('停止并收起胶囊'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(music.hasCapsuleContent, isFalse);
      expect(find.byKey(const Key('music_mini_capsule')), findsNothing);

      // 恢复一首当地曲目以供后续抽屉测试展示
      await music.playTrack(
        const MusicTrackView(
          id: 'local:demo.mp3',
          source: 'local',
          externalId: 'demo.mp3',
          title: '窗边雨',
          artist: '本地采样',
          streamUrl: '/api/v1/music/local/local%3Ademo.mp3/stream',
          durationSec: 185,
          lrcText: '',
        ),
      );
      await tester.pump();

      // 3) 唱片抽屉：主封面、歌单网格、歌单详情钻取与返回
      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: Builder(
              builder: (ctx) => ElevatedButton(
                key: const Key('open_music_drawer_test_btn'),
                onPressed: () => showMusicDrawerSheet(ctx, controller: controller),
                child: const Text('open'),
              ),
            ),
          ),
        ),
      );
      await tester.pump();
      await tester.tap(find.byKey(const Key('open_music_drawer_test_btn')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 350));
      expect(find.byKey(const Key('music_now_playing_cover')), findsOneWidget);

      await tester.tap(find.byKey(const Key('music_tab_playlists')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.byKey(const Key('music_playlist_grid')), findsOneWidget);
      expect(find.byKey(const Key('music_playlist_card_netease:9001')), findsOneWidget);
      expect(find.byKey(const Key('music_playlist_card_local:all')), findsOneWidget);

      await tester.tap(find.byKey(const Key('music_playlist_card_netease:9001')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.byKey(const Key('music_playlist_back')), findsOneWidget);
      expect(find.byKey(const Key('music_playlist_play_all')), findsOneWidget);
      expect(find.text('歌单曲目一'), findsOneWidget);

      await tester.tap(find.byKey(const Key('music_playlist_back')));
      await tester.pump();
      expect(find.byKey(const Key('music_playlist_grid')), findsOneWidget);

      // 4) 无限私人漫游：开启电台、余量 < 3 自动去重补池、不喜欢移出并切下一首
      await tester.tap(find.byKey(const Key('music_tab_discover')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.byKey(const Key('music_fm_start_btn')), findsOneWidget);

      await tester.tap(find.byKey(const Key('music_fm_start_btn')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));

      expect(music.isFmMode, isTrue);
      expect(music.isRoaming, isTrue);
      expect(music.state.currentTrack?.id, 'netease:fm1');
      expect(fmFetchCount, greaterThanOrEqualTo(2));
      expect(
        music.state.queue.map((t) => t.id).toList(),
        ['netease:fm1', 'netease:fm2', 'netease:fm3', 'netease:fm4', 'netease:fm5'],
      );
      expect(find.byKey(const Key('music_roaming_badge')), findsOneWidget);
      expect(find.byKey(const Key('music_roaming_queue')), findsOneWidget);

      await tester.tap(find.byKey(const Key('music_fm_trash_btn')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(api.musicFmTrashedIds, contains('netease:fm1'));
      expect(music.state.currentTrack?.id, 'netease:fm2');
      expect(music.state.queue.any((t) => t.id == 'netease:fm1'), isFalse);

      await controller.disconnect(notifyServer: false);
      await tester.pump();
    },
  );

  testWidgets(
    '音乐播放器审查回归：漫游 SSE 防旧队列回退、并发切歌抢占取消、尾曲等续载与歌单乱序隔离',
    (tester) async {
      final slowPlaylistGate = Completer<List<MusicTrackView>>();
      final api = _TestRaceApiClient(slowPlaylistGate: slowPlaylistGate);
      api.musicOverview = const MusicOverviewView(
        enabled: true,
        localTrackCount: 1,
        neteaseAuth: NeteaseAuthStatusView(
          enabled: true,
          isLoggedIn: true,
          nickname: '这是一个非常长的网易云昵称用于测试窄屏顶栏溢出保护',
          userId: 1001,
        ),
        state: MusicPlaybackStateView(soundTrackMode: 'silent', isPlaying: false),
      );
      api.musicPlaylists = const [
        MusicPlaylistSummaryView(
          id: 'netease:slow',
          source: 'netease',
          externalId: 'slow',
          name: '慢速歌单A',
          trackCount: 1,
        ),
        MusicPlaylistSummaryView(
          id: 'netease:fast',
          source: 'netease',
          externalId: 'fast',
          name: '快速歌单B',
          trackCount: 1,
        ),
      ];
      api.musicPlaylistTracks = const {
        'netease:fast': [
          MusicTrackView(
            id: 'netease:fast1',
            source: 'netease',
            externalId: 'fast1',
            title: '快速歌单曲目B',
            artist: '歌手B',
            durationSec: 180,
            streamUrl: 'https://cdn.invalid/fast1.mp3',
            lrcText: '',
          ),
        ],
      };

      var fmBatch = 0;
      Completer<List<MusicTrackView>>? pendingRefillGate;
      api.musicFmHandler = () async {
        fmBatch += 1;
        if (fmBatch == 1) {
          return const [
            MusicTrackView(
              id: 'netease:f1',
              source: 'netease',
              externalId: 'f1',
              title: '漫游1',
              artist: 'A',
              durationSec: 180,
              streamUrl: 'https://cdn.invalid/f1.mp3',
              lrcText: '',
            ),
            MusicTrackView(
              id: 'netease:f2',
              source: 'netease',
              externalId: 'f2',
              title: '漫游2',
              artist: 'B',
              durationSec: 180,
              streamUrl: 'https://cdn.invalid/f2.mp3',
              lrcText: '',
            ),
            MusicTrackView(
              id: 'netease:f3',
              source: 'netease',
              externalId: 'f3',
              title: '漫游3',
              artist: 'C',
              durationSec: 180,
              streamUrl: 'https://cdn.invalid/f3.mp3',
              lrcText: '',
            ),
          ];
        }
        if (pendingRefillGate != null) {
          return pendingRefillGate.future;
        }
        return const [
          MusicTrackView(
            id: 'netease:f4',
            source: 'netease',
            externalId: 'f4',
            title: '漫游4',
            artist: 'D',
            durationSec: 180,
            streamUrl: 'https://cdn.invalid/f4.mp3',
            lrcText: '',
          ),
        ];
      };

      const profile = ConnectionProfile(
        baseUrl: 'https://psyber.invalid',
        token: '',
        deviceId: 'dev-1',
        instanceId: 'inst-test-002',
        deviceName: 'iPhone',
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
      await tester.pump();
      final music = controller.musicController;

      // 1) startPersonalFm 请求途中被手动点歌抢占，不得反客为主切回 FM
      final fmGate = Completer<List<MusicTrackView>>();
      final origHandler = api.musicFmHandler;
      api.musicFmHandler = () => fmGate.future;
      final fmPreemptFuture = music.startPersonalFm();
      await tester.pump();
      await music.playTrack(
        const MusicTrackView(
          id: 'netease:manual',
          source: 'netease',
          externalId: 'manual',
          title: '手动点播',
          artist: '歌手',
          durationSec: 160,
          streamUrl: 'https://cdn.invalid/manual.mp3',
          lrcText: '',
        ),
      );
      fmGate.complete(const [
        MusicTrackView(
          id: 'netease:late_fm',
          source: 'netease',
          externalId: 'late_fm',
          title: '迟到漫游',
          artist: '歌手',
          durationSec: 160,
          streamUrl: 'https://cdn.invalid/late.mp3',
          lrcText: '',
        ),
      ]);
      expect(await fmPreemptFuture, isFalse);
      expect(music.isFmMode, isFalse);
      expect(music.state.currentTrack?.id, 'netease:manual');

      // 2) 开启 FM 并模拟在途续载，playNext 到达队尾时等待在途续载完成后播 f4，且旧 SSE 不得回退队列
      api.musicFmHandler = origHandler;
      pendingRefillGate = Completer<List<MusicTrackView>>();
      expect(await music.startPersonalFm(), isTrue);
      await tester.pump();
      // 此时 f1..f3 正在播放且后台第 2 批续载（pendingRefillGate）挂起中
      await music.playNext(); // -> f2
      await music.playNext(); // -> f3（队尾）
      final nextAtTailFuture = music.playNext(); // 到达队尾，应等待同一在途续载
      await tester.pump();

      pendingRefillGate.complete(const [
        MusicTrackView(
          id: 'netease:f4',
          source: 'netease',
          externalId: 'f4',
          title: '漫游4',
          artist: 'D',
          durationSec: 180,
          streamUrl: 'https://cdn.invalid/f4.mp3',
          lrcText: '',
        ),
      ]);
      pendingRefillGate = null;
      await nextAtTailFuture;
      await tester.pump();
      expect(music.state.currentTrack?.id, 'netease:f4');
      expect(music.state.queue.map((t) => t.id), [
        'netease:f1',
        'netease:f2',
        'netease:f3',
        'netease:f4',
      ]);

      // 滞后的客户端 SSE 回流旧队列（updatedAt 更小）不得把 f4 冲掉
      await music.handleSseState(
        MusicPlaybackStateView(
          soundTrackMode: 'music',
          isPlaying: true,
          emitter: 'client',
          updatedAt: 1,
          currentTrack: music.state.queue.first,
          queue: music.state.queue.take(2).toList(growable: false),
        ),
      );
      expect(music.state.queue.length, 4);
      expect(music.state.currentTrack?.id, 'netease:f4');

      // 3) 360px 移动端窄屏 + 1.35x 大字号：漫游徽标 + 长昵称顶栏与 2 列歌单网格均无溢出，且乱序歌单请求不覆写新选择
      tester.view.physicalSize = const Size(360, 720);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          builder: (ctx, child) => MediaQuery(
            data: MediaQuery.of(ctx).copyWith(textScaler: const TextScaler.linear(1.35)),
            child: child!,
          ),
          home: Scaffold(
            body: Builder(
              builder: (ctx) => ElevatedButton(
                key: const Key('open_mobile_music_drawer_btn'),
                onPressed: () => showMusicDrawerSheet(ctx, controller: controller),
                child: const Text('open'),
              ),
            ),
          ),
        ),
      );
      await tester.pump();
      await tester.tap(find.byKey(const Key('open_mobile_music_drawer_btn')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 350));
      expect(find.byKey(const Key('music_roaming_badge')), findsOneWidget);

      await tester.tap(find.byKey(const Key('music_tab_playlists')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.byKey(const Key('music_playlist_grid')), findsOneWidget);

      // 先点开慢速歌单 A，立刻返回并点开快速歌单 B，随后慢速歌单 A 返回不得覆盖 B 的曲目
      await tester.tap(find.byKey(const Key('music_playlist_card_netease:slow')));
      await tester.pump();
      await tester.tap(find.byKey(const Key('music_playlist_back')));
      await tester.pump();
      await tester.tap(find.byKey(const Key('music_playlist_card_netease:fast')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.text('快速歌单曲目B'), findsOneWidget);

      slowPlaylistGate.complete(const [
        MusicTrackView(
          id: 'netease:slow1',
          source: 'netease',
          externalId: 'slow1',
          title: '迟到歌单曲目A',
          artist: '歌手A',
          durationSec: 180,
          streamUrl: 'https://cdn.invalid/slow1.mp3',
          lrcText: '',
        ),
      ]);
      await tester.pump();
      expect(find.text('快速歌单曲目B'), findsOneWidget);
      expect(find.text('迟到歌单曲目A'), findsNothing);

      await controller.disconnect(notifyServer: false);
      await tester.pump();
    },
  );
}

class _TestRaceApiClient extends FakePsyberApiClient {
  _TestRaceApiClient({required this.slowPlaylistGate});

  final Completer<List<MusicTrackView>> slowPlaylistGate;

  @override
  Future<List<MusicTrackView>> getMusicPlaylistTracks(
    ConnectionProfile profile,
    String playlistId, {
    int limit = 50,
  }) async {
    if (playlistId == 'netease:slow') {
      return slowPlaylistGate.future;
    }
    return super.getMusicPlaylistTracks(profile, playlistId, limit: limit);
  }
}
