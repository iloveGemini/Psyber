import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/music/music_controller.dart';
import 'package:psyber_app/core/network/api_client.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/hub/hub_models.dart';
import 'package:psyber_app/features/hub/shelf_page.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart';

class _TestMusicBridge implements MusicPlatformBridge {
  int playTrackCalls = 0;
  int pauseCalls = 0;
  String? lastPlayedIdTitle;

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
    bool isPodcast = false,
    bool canLike = false,
    bool isLiked = false,
  }) async {
    playTrackCalls += 1;
    lastPlayedIdTitle = title;
  }

  @override
  Future<void> startNoise(String track) async {}

  @override
  Future<void> pause() async {
    pauseCalls += 1;
  }

  @override
  Future<void> resume() async {}

  @override
  Future<void> seek(double positionSec) async {}

  @override
  Future<void> setPlaybackRate(double rate) async {}

  @override
  Future<void> setVolume(double volume) async {}

  @override
  Future<void> seekBy(double deltaSec) async {}

  @override
  Future<void> stop() async {}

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
  }) async {}
}

class _RelayTestApiClient extends FakePsyberApiClient {
  bool failRelayNext = false;
  bool failUpdateState = false;
  List<MusicTrackView>? serverQueueOverride;
  int relayCallCount = 0;

  @override
  Future<MusicPlaybackStateView> enqueueMusicRelayNext(
    ConnectionProfile profile, {
    required MusicTrackView track,
    String? note,
  }) async {
    relayCallCount += 1;
    if (failRelayNext) {
      throw const ApiException(
        statusCode: 500,
        code: 'NETWORK_ERROR',
        message: 'relay failed',
      );
    }
    if (serverQueueOverride != null) {
      final nextState = musicOverview.state.copyWith(
        queue: serverQueueOverride,
        updatedAt: DateTime.now().millisecondsSinceEpoch + 100,
      );
      musicOverview = MusicOverviewView(
        enabled: musicOverview.enabled,
        state: nextState,
        sources: musicOverview.sources,
        neteaseAuth: musicOverview.neteaseAuth,
        neteaseQuality: musicOverview.neteaseQuality,
        localTrackCount: musicOverview.localTrackCount,
      );
      return nextState;
    }
    return super.enqueueMusicRelayNext(profile, track: track, note: note);
  }

  @override
  Future<MusicPlaybackStateView> updateMusicState(
    ConnectionProfile profile,
    Map<String, dynamic> patch,
  ) async {
    if (failUpdateState) {
      throw const ApiException(
        statusCode: 500,
        code: 'NETWORK_ERROR',
        message: 'update failed',
      );
    }
    return super.updateMusicState(profile, patch);
  }
}

Future<AppController> _bootController(
  _RelayTestApiClient api,
  _TestMusicBridge bridge,
) async {
  final storage = MemorySessionStorage();
  await storage.save(
    const ConnectionProfile(
      baseUrl: 'http://127.0.0.1:3721',
      token: 'tok-relay',
      instanceId: 'inst-relay',
      deviceId: 'dev-relay',
      deviceName: 'Test Mac',
    ),
  );
  final controller = AppController(
    api: api,
    storage: storage,
    musicBridge: bridge,
  );
  await controller.initialize();
  // initialize() 内以 unawaited 拉取唱片机初始状态，测试中显式等待落定
  await controller.musicController.loadInitialState();
  return controller;
}

void main() {
  testWidgets('唱片架单曲卡片渲染排到下一首按钮并可正常点击插播', (tester) async {
    final api = _RelayTestApiClient();
    final bridge = _TestMusicBridge();
    const songA = MusicTrackView(
      id: 'netease:1001',
      source: 'netease',
      externalId: '1001',
      title: '晴天',
      artist: '周杰伦',
      streamUrl: 'https://m701.music.126.net/1001.mp3',
      lrcText: '[00:01.00]故事的小黄花',
    );
    api.musicOverview = const MusicOverviewView(
      enabled: true,
      state: MusicPlaybackStateView(
        soundTrackMode: 'music',
        isPlaying: true,
        listenTogether: true,
        currentTrack: songA,
        queue: [songA],
      ),
    );
    api.hubItems = <HubItemSummary>[
      const HubItemSummary(
        item: HubItemRecord(
          id: 'music_item_b',
          kind: 'music',
          title: '夜曲',
          creator: '周杰伦',
          musicType: 'track',
          externalRef: 'netease:song/1002',
          createdBy: 'user',
          createdAt: 1000,
          updatedAt: 1000,
        ),
        noteCount: 0,
        plotCount: 0,
      ),
    ];

    final controller = await _bootController(api, bridge);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: ShelfPage(controller: controller, fixedKind: 'music'),
      ),
    );
    await tester.pumpAndSettle();

    final enqueueBtn = find.byKey(const Key('hub_music_enqueue_next_music_item_b'));
    expect(enqueueBtn, findsOneWidget);

    await tester.tap(enqueueBtn);
    await tester.pumpAndSettle();

    expect(api.relayCallCount, 1);
    expect(controller.musicController.state.queue.map((t) => t.id).toList(), [
      'netease:1001',
      'netease:1002',
    ]);
  });

  test('queueOnly SSE 不打断缓冲或副设备也不回拽进度；direct 仍可重放；队列同步/失败回滚/清旧附言', () async {
    final api = _RelayTestApiClient();
    final bridge = _TestMusicBridge();
    const songA = MusicTrackView(
      id: 'netease:1001',
      source: 'netease',
      externalId: '1001',
      title: '晴天',
      artist: '周杰伦',
      streamUrl: 'https://m701.music.126.net/1001.mp3',
      lrcText: '[00:01.00]故事的小黄花',
    );
    const songB = MusicTrackView(
      id: 'netease:1002',
      source: 'netease',
      externalId: '1002',
      title: '夜曲',
      artist: '周杰伦',
      streamUrl: 'https://m701.music.126.net/1002.mp3',
      addedBy: 'resident',
      addedNote: '对方旧附言',
    );
    const songC = MusicTrackView(
      id: 'netease:1003',
      source: 'netease',
      externalId: '1003',
      title: '安静',
      artist: '周杰伦',
      streamUrl: 'https://m701.music.126.net/1003.mp3',
    );
    api.musicOverview = const MusicOverviewView(
      enabled: true,
      state: MusicPlaybackStateView(
        soundTrackMode: 'music',
        isPlaying: true,
        listenTogether: true,
        currentTrack: songA,
        queue: [songA],
        positionSec: 42,
        updatedAt: 1000,
      ),
    );

    final controller = await _bootController(api, bridge);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });
    final music = controller.musicController;

    // 1) 本端未在发声（_localPlaying=false，模拟副设备或缓冲中）收到 queueOnly SSE：仅同步 queue，绝不调 playTrack，也不回拽 positionSec
    await music.handleSseState(
      const MusicPlaybackStateView(
        soundTrackMode: 'music',
        isPlaying: true,
        listenTogether: true,
        currentTrack: songA,
        queue: [songA, songB],
        positionSec: 12,
        emitter: 'agent',
        updatedAt: 2000,
      ),
      queueOnly: true,
    );
    expect(bridge.playTrackCalls, 0);
    expect(music.state.positionSec, 42);
    expect(music.state.queue.map((t) => t.id).toList(), ['netease:1001', 'netease:1002']);

    // 2) 非 queueOnly（delivery=direct）即使曲目仍是 songA 也能驱动重新播起
    await music.handleSseState(
      const MusicPlaybackStateView(
        soundTrackMode: 'music',
        isPlaying: true,
        listenTogether: true,
        currentTrack: songA,
        queue: [songA, songB],
        positionSec: 0,
        emitter: 'agent',
        updatedAt: 3000,
      ),
      queueOnly: false,
    );
    expect(bridge.playTrackCalls, 1);

    // 3) enqueueNext 成功时同步服务端合并后的队列，且重排 songB 无附言时清掉对方旧 addedNote
    api.serverQueueOverride = [songA, songB.copyWith(addedBy: 'user', clearAddedNote: true), songC];
    final resOk = await music.enqueueNext(songB);
    expect(resOk, MusicEnqueueNextResult.added);
    expect(music.state.queue.map((t) => t.id).toList(), [
      'netease:1001',
      'netease:1002',
      'netease:1003',
    ]);
    expect(music.state.queue[1].addedBy, 'user');
    expect(music.state.queue[1].addedNote, isNull);

    // 4) enqueueNext 失败时回滚本地乐观队列并返回 failed
    api.failRelayNext = true;
    final prevIds = music.state.queue.map((t) => t.id).toList();
    final resFail = await music.enqueueNext(
      const MusicTrackView(
        id: 'netease:1004',
        source: 'netease',
        externalId: '1004',
        title: '花海',
        artist: '周杰伦',
      ),
      note: '测试失败回滚',
    );
    expect(resFail, MusicEnqueueNextResult.failed);
    expect(music.state.queue.map((t) => t.id).toList(), prevIds);

    // 5) setListenTogether 失败时回滚本地状态
    api.failUpdateState = true;
    await music.setListenTogether(false);
    expect(music.listenTogether, true);
  });
}
