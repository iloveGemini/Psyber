import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/music/music_controller.dart';
import 'package:psyber_app/core/network/api_client.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/hub/hub_models.dart';
import 'package:psyber_app/features/hub/shelf_page.dart';
import 'package:psyber_app/features/music/music_handover_card.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart';

class _TestMusicBridge implements MusicPlatformBridge {
  int playTrackCalls = 0;
  int pauseCalls = 0;
  String? lastPlayedIdTitle;
  String? lastPlayedUrl;
  final List<String> playedUrls = <String>[];
  void Function(Map<String, dynamic> event)? eventHandler;

  @override
  void setEventHandler(void Function(Map<String, dynamic> event)? handler) {
    eventHandler = handler;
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
    playTrackCalls += 1;
    lastPlayedIdTitle = title;
    lastPlayedUrl = url;
    playedUrls.add(url);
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
  int parseCallCount = 0;
  MusicTrackView Function(String trackId, int callIndex)? parseOverride;

  @override
  Future<MusicTrackView> parseMusicTrack(
    ConnectionProfile profile,
    String trackId,
  ) async {
    parseCallCount += 1;
    if (parseOverride != null) {
      return parseOverride!(trackId, parseCallCount);
    }
    return super.parseMusicTrack(profile, trackId);
  }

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

  test('网易云过期签名直链起播前自动刷新，且 AVPlayer 报 Operation Stopped 时自动重解析重播一次', () async {
    final signedSample = Uri.https(
      'm701.music.126.net',
      '/20261228102551/abc/song.mp3',
    ).toString();
    final plainSample = Uri.https(
      'm701.music.126.net',
      '/1001.mp3',
    ).toString();
    // 1) 过期时间戳判定（东八区 YYYYMMDDHHmmss）
    expect(
      isExpiredNeteaseStreamUrl(
        signedSample,
        nowUtc: DateTime.utc(2026, 12, 28, 3, 7, 55), // 11:07:55 CST
      ),
      isTrue,
    );
    expect(
      isExpiredNeteaseStreamUrl(
        signedSample,
        nowUtc: DateTime.utc(2026, 12, 28, 2, 10, 0), // 10:10:00 CST
      ),
      isFalse,
    );
    expect(
      isExpiredNeteaseStreamUrl(plainSample),
      isFalse,
    );

    final api = _RelayTestApiClient();
    final bridge = _TestMusicBridge();
    api.parseOverride = (trackId, callIndex) => MusicTrackView(
          id: trackId,
          source: 'netease',
          externalId: trackId.replaceFirst('netease:', ''),
          title: 'Near Light',
          artist: 'Ólafur Arnalds',
          streamUrl: Uri.https(
            'm701.music.126.net',
            '/20991231235959/fresh_$callIndex/song.mp3',
          ).toString(),
          lrcText: '[00:00.00]纯音乐，请欣赏',
          durationSec: 209,
        );
    api.musicOverview = const MusicOverviewView(
      enabled: true,
      state: MusicPlaybackStateView(
        soundTrackMode: 'music',
        isPlaying: false,
        listenTogether: true,
      ),
    );

    final controller = await _bootController(api, bridge);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });
    final music = controller.musicController;

    // 2) 队列中携带已过期的网易云签名直链与歌词 -> 起播前主动调 parseMusicTrack，绝不把旧直链交给 AVPlayer
    final expiredTrack = MusicTrackView(
      id: 'netease:16139392',
      source: 'netease',
      externalId: '16139392',
      title: 'Near Light',
      artist: 'Ólafur Arnalds',
      streamUrl: Uri.https(
        'm701.music.126.net',
        '/20200101000000/expired/song.mp3',
      ).toString(),
      lrcText: '[00:00.00]纯音乐，请欣赏',
      durationSec: 209,
    );
    final ok = await music.playTrack(expiredTrack);
    expect(ok, isTrue);
    expect(api.parseCallCount, 1);
    expect(bridge.lastPlayedUrl, contains('fresh_1'));
    expect(music.errorMessage, isNull);

    // 3) 若 AVPlayer 仍报 Operation Stopped -> 自动强制刷新直链重播一次，不展示错误条
    bridge.eventHandler?.call(<String, dynamic>{
      'type': 'error',
      'message': 'Operation Stopped',
    });
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(api.parseCallCount, 2);
    expect(bridge.lastPlayedUrl, contains('fresh_2'));
    expect(music.isPlaying, isTrue);
    expect(music.errorMessage, isNull);

    // 4) 重试后仍失败 -> 不再死循环，停止播放并展示错误信息
    bridge.eventHandler?.call(<String, dynamic>{
      'type': 'error',
      'message': 'Operation Stopped',
    });
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(api.parseCallCount, 2);
    expect(music.isPlaying, isFalse);
    expect(music.errorMessage, 'Operation Stopped');
  });

  testWidgets('queue_next 插播走前端点歌通知横幅与聊天气泡卡且不污染待收递歌队列', (tester) async {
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
      lrcText: '[00:01.00]一群嗜血的蚂蚁',
    );
    api.musicOverview = const MusicOverviewView(
      enabled: true,
      state: MusicPlaybackStateView(
        soundTrackMode: 'music',
        isPlaying: true,
        listenTogether: true,
        currentTrack: songA,
        queue: [songA, songB],
      ),
    );

    final controller = await _bootController(api, bridge);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });
    final music = controller.musicController;

    final card = MusicHandoverView.fromJson(const <String, dynamic>{
      'id': 'qn_2000_abc123',
      'trackId': 'netease:1002',
      'resourceType': 'song',
      'title': '夜曲',
      'artist': '周杰伦',
      'note': '下一首听这个',
      'status': 'accepted',
      'delivery': 'queue_next',
      'startedNow': false,
      'createdAt': 2000,
      'expiresAt': 2000,
      'handledAt': 2000,
    });
    expect(card.isQueueNext, isTrue);
    expect(card.isPending, isFalse);
    expect(card.startedNow, isFalse);

    // 1) 非唱片机页收到插播通知：弹出顶部横幅但不进入 pendingHandovers，refreshHandovers 也不会误清
    music.handleSseHandover(handover: card, showBanner: true);
    expect(music.pendingHandovers, isEmpty);
    expect(music.bannerHandover?.id, card.id);
    await music.refreshHandovers();
    expect(music.bannerHandover?.id, card.id);

    // 2) 聊天气泡卡与顶部提示条均展示插播文案；聊天气泡卡识别「已在下一首」
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: Stack(
            children: [
              Align(
                alignment: Alignment.bottomCenter,
                child: ChatMusicHandoverCard(
                  handover: card,
                  controller: controller,
                ),
              ),
              MusicHandoverToastBanner(
                controller: controller,
                handover: card,
                onOpenTurntable: () {},
              ),
            ],
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.textContaining('插播一首歌到下一首'), findsOneWidget);
    expect(find.text('已在下一首'), findsOneWidget);
    expect(find.textContaining('插播了《夜曲》到下一首'), findsOneWidget);

    // 3) 点击顶部提示条播放按钮直接走 playTrack 而非 acceptHandoverAndPlay，并收起横幅
    await tester.tap(find.byKey(Key('handover_toast_play_${card.id}')));
    await tester.pumpAndSettle();
    expect(music.bannerHandover, isNull);
    expect(bridge.playTrackCalls, 1);
    expect(bridge.lastPlayedIdTitle, '夜曲');
  });
}
