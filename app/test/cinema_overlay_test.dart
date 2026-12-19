import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/desktop/cinema_overlay_bridge.dart';
import 'package:psyber_app/core/media/voice_bridge.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/chat/chat_page.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart';

class _FakeCinemaOverlayBridge implements CinemaOverlayBridge {
  _FakeCinemaOverlayBridge({
    this.supported = true,
  });

  final bool supported;

  int showCount = 0;
  int hideCount = 0;
  final List<Map<String, dynamic>> updates = <Map<String, dynamic>>[];

  Future<void> Function(String text)? onSendMessage;
  Future<void> Function()? onToggleVoice;
  Future<void> Function()? onStopVoiceAndSend;
  Future<void> Function()? onCancelVoice;
  Future<void> Function()? onCaptureCinemaAudio;
  Future<void> Function()? onClearPendingCinemaAudio;
  Future<void> Function()? onCloseOverlay;
  Future<void> Function()? onBringMainWindowToFront;

  @override
  bool get isSupported => supported;

  @override
  void setCallbacks({
    Future<void> Function(String text)? onSendMessage,
    Future<void> Function()? onToggleVoice,
    Future<void> Function()? onStopVoiceAndSend,
    Future<void> Function()? onCancelVoice,
    Future<void> Function()? onCaptureCinemaAudio,
    Future<void> Function()? onClearPendingCinemaAudio,
    Future<void> Function()? onCloseOverlay,
    Future<void> Function()? onBringMainWindowToFront,
  }) {
    this.onSendMessage = onSendMessage;
    this.onToggleVoice = onToggleVoice;
    this.onStopVoiceAndSend = onStopVoiceAndSend;
    this.onCancelVoice = onCancelVoice;
    this.onCaptureCinemaAudio = onCaptureCinemaAudio;
    this.onClearPendingCinemaAudio = onClearPendingCinemaAudio;
    this.onCloseOverlay = onCloseOverlay;
    this.onBringMainWindowToFront = onBringMainWindowToFront;
  }

  @override
  Future<CinemaOverlayShowResult> showOverlay(Map<String, dynamic> state) async {
    showCount += 1;
    updates.add(Map<String, dynamic>.from(state));
    return const CinemaOverlayShowResult(
      ok: true,
      hotkeyRegistered: true,
      hotkeyLabel: '⌥ Space',
    );
  }

  @override
  Future<void> updateState(Map<String, dynamic> state) async {
    updates.add(Map<String, dynamic>.from(state));
  }

  @override
  Future<void> hideOverlay() async {
    hideCount += 1;
  }
}

class _FakeVoiceBridge implements VoiceBridge {
  final _updates = StreamController<VoiceRecordingUpdate>.broadcast();
  @override
  final ValueNotifier<VoicePlaybackState?> playbackNotifier =
      ValueNotifier<VoicePlaybackState?>(null);

  bool recording = false;
  String nextTranscript = '这一幕太好笑了';

  @override
  bool get isSupported => true;

  @override
  Stream<VoiceRecordingUpdate> get updates => _updates.stream;

  @override
  Future<VoicePermissionStatus> checkPermission() async =>
      const VoicePermissionStatus(micGranted: true, speechGranted: true);

  @override
  Future<VoicePermissionStatus> requestPermission() async =>
      const VoicePermissionStatus(micGranted: true, speechGranted: true);

  @override
  Future<void> startRecording({String? locale}) async {
    recording = true;
    _updates.add(
      const VoiceRecordingUpdate(transcript: '这一幕', durationSec: 0.4, level: 0.6),
    );
  }

  @override
  Future<void> switchLocale(String locale) async {}

  @override
  Future<VoiceRecordingResult?> stopRecording() async {
    recording = false;
    return VoiceRecordingResult(
      bytes: Uint8List(4),
      durationSec: 1.2,
      transcript: nextTranscript,
    );
  }

  @override
  Future<void> cancelRecording() async {
    recording = false;
  }

  @override
  Future<void> playAudio({
    required String id,
    required String url,
    required String token,
  }) async {}

  @override
  Future<void> stopAudio() async {}

  void dispose() {
    unawaited(_updates.close());
    playbackNotifier.dispose();
  }
}

void main() {
  test('CinemaOverlayCoordinator: 开启/关闭同步服务端 overlayMode、过滤标记并带贴纸、语音转写与伴看结束自动收起', () async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage();
    final overlayBridge = _FakeCinemaOverlayBridge();
    final voiceBridge = _FakeVoiceBridge();

    final controller = AppController(
      api: api,
      storage: storage,
      cinemaOverlayBridge: overlayBridge,
      voiceBridge: voiceBridge,
    );
    addTearDown(() {
      controller.dispose();
      voiceBridge.dispose();
    });

    await controller.pairAndConnect(
      baseUrl: 'http://127.0.0.1:3847',
      code: 'ABCD-1234',
      deviceName: 'Mac',
      platform: 'macos',
    );
    await controller.startCinemaActivity(title: '请回答1988');

    controller.timelineNotifier.value = const <TimelineItem>[
      TimelineItem(
        id: 'm1',
        seq: 1,
        sessionId: 's1',
        role: 'assistant',
        kind: 'chat',
        content: '哈哈哈哈这段笑死 [sticker:pai-laugh]',
        blocks: <MessageBlock>[
          MessageBlock.text('哈哈哈哈这段笑死'),
          MessageBlock.sticker(
            StickerView(id: 'pai-laugh', label: '笑死', url: '/api/v1/stickers/pai-laugh.png'),
          ),
        ],
        createdAt: 1700000000000,
      ),
    ];

    final enabled = await controller.cinemaOverlay.setEnabled(true);
    expect(enabled, isTrue);
    expect(controller.cinemaOverlay.activeNotifier.value, isTrue);
    expect(overlayBridge.showCount, 1);
    expect(api.overlayModeCalls, <bool>[true]);

    final firstPayload = overlayBridge.updates.last;
    expect(firstPayload['title'], '请回答1988');
    expect(firstPayload['latestAssistantId'], 'm1');
    final messages = firstPayload['messages'] as List<dynamic>;
    expect(messages, hasLength(1));
    final firstMsg = messages.first as Map<String, dynamic>;
    expect(firstMsg['text'], '哈哈哈哈这段笑死');
    final stickers = firstMsg['stickers'] as List<dynamic>;
    expect(stickers, hasLength(1));
    expect(
      (stickers.first as Map<String, dynamic>)['url'],
      'http://127.0.0.1:3847/api/v1/stickers/pai-laugh.png',
    );

    // 语音开始 -> 停止并直接发送
    await overlayBridge.onToggleVoice!.call();
    expect(voiceBridge.recording, isTrue);
    await overlayBridge.onStopVoiceAndSend!.call();
    expect(voiceBridge.recording, isFalse);
    expect(api.sentPayloads.last['content'], '这一幕太好笑了');

    // 原生侧点击关闭 -> 同步关闭服务端 overlayMode
    await overlayBridge.onCloseOverlay!.call();
    expect(controller.cinemaOverlay.activeNotifier.value, isFalse);
    expect(overlayBridge.hideCount, 1);
    expect(api.overlayModeCalls, <bool>[true, false]);

    // 重新开启后若结束伴看，应自动隐藏悬浮层
    await controller.cinemaOverlay.setEnabled(true);
    expect(controller.cinemaOverlay.activeNotifier.value, isTrue);
    await controller.endActiveCinema();
    await Future<void>.delayed(Duration.zero);
    expect(controller.cinemaOverlay.activeNotifier.value, isFalse);
    expect(overlayBridge.hideCount, 2);
  });

  testWidgets('ChatPage 窄窗伴看横幅不与顶部浮动状态栏重叠，且显示全屏悬浮入口', (tester) async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage();
    final overlayBridge = _FakeCinemaOverlayBridge(supported: true);
    final voiceBridge = _FakeVoiceBridge();

    final controller = AppController(
      api: api,
      storage: storage,
      cinemaOverlayBridge: overlayBridge,
      voiceBridge: voiceBridge,
    );
    addTearDown(() {
      controller.dispose();
      voiceBridge.dispose();
    });

    await controller.pairAndConnect(
      baseUrl: 'http://127.0.0.1:3847',
      code: 'ABCD-1234',
      deviceName: 'Mac',
      platform: 'macos',
    );
    await controller.startCinemaActivity(title: '小巷人家');

    await tester.binding.setSurfaceSize(const Size(430, 820));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.dark(),
        home: ChatPage(controller: controller),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('door_threshold_toggle')), findsNothing);
    final headerBtnRect = tester.getRect(find.byKey(const Key('left_drawer_button')));
    final bannerRect = tester.getRect(find.byKey(const Key('activity_banner_slot')));
    expect(bannerRect.top, greaterThanOrEqualTo(headerBtnRect.bottom));

    final overlayBtn = find.byKey(const Key('cinema_banner_overlay_button'));
    expect(overlayBtn, findsOneWidget);
    await tester.tap(overlayBtn);
    await tester.pumpAndSettle();
    expect(controller.cinemaOverlay.activeNotifier.value, isTrue);
    expect(overlayBridge.showCount, 1);
  });

  test('CinemaOverlayCoordinator: 接入 turnFailureNotifier 同步错误，并在重启/残留 overlayMode=true 时主动复位服务端', () async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage();
    final overlayBridge = _FakeCinemaOverlayBridge(supported: true);
    final voiceBridge = _FakeVoiceBridge();

    final controller = AppController(
      api: api,
      storage: storage,
      cinemaOverlayBridge: overlayBridge,
      voiceBridge: voiceBridge,
    );
    addTearDown(() {
      controller.dispose();
      voiceBridge.dispose();
    });

    await controller.pairAndConnect(
      baseUrl: 'http://127.0.0.1:3847',
      code: 'ABCD-1234',
      deviceName: 'Mac',
      platform: 'macos',
    );

    // 模拟桌面端重连恢复到一个服务端残留 overlayMode=true 的活跃伴看会话
    controller.activeActivityNotifier.value = const ActivitySessionView(
      id: 'sess-stale-overlay',
      slug: 'cinema',
      title: '重启恢复剧',
      topicHint: '重启恢复剧',
      status: 'active',
      startedAt: 1700000000000,
      lastHeartbeatAt: 1700000000000,
      metadata: <String, dynamic>{'overlayMode': true},
    );
    await Future<void>.delayed(Duration.zero);
    expect(api.overlayModeCalls, <bool>[false]);

    // 再次收到同一 session 的心跳更新时不应重复发复位请求
    controller.activeActivityNotifier.value = const ActivitySessionView(
      id: 'sess-stale-overlay',
      slug: 'cinema',
      title: '重启恢复剧',
      topicHint: '重启恢复剧',
      status: 'active',
      startedAt: 1700000000000,
      lastHeartbeatAt: 1700000005000,
      metadata: <String, dynamic>{'overlayMode': true},
    );
    await Future<void>.delayed(Duration.zero);
    expect(api.overlayModeCalls, <bool>[false]);

    // 开启悬浮后，turnFailureNotifier（带 turnId 的 turn.error）应推送至悬浮窗 errorText
    await controller.cinemaOverlay.setEnabled(true);
    controller.turnFailureNotifier.value = const TurnFailureState(
      turnId: 'turn-fail-1',
      code: 'PROVIDER_ERROR',
      message: '模型响应超时，请稍后再试',
      retryable: true,
    );
    await Future<void>.delayed(const Duration(milliseconds: 90));
    expect(overlayBridge.updates.last['errorText'], '模型响应超时，请稍后再试');

    controller.turnFailureNotifier.value = null;
    await Future<void>.delayed(const Duration(milliseconds: 90));
    expect(overlayBridge.updates.last['errorText'], '');
  });

  testWidgets('ActivityBannerSlot 420px 最小窄窗同时存在全屏悬浮与待确认角色时不挤压溢出', (tester) async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage();
    final overlayBridge = _FakeCinemaOverlayBridge(supported: true);
    final voiceBridge = _FakeVoiceBridge();

    final controller = AppController(
      api: api,
      storage: storage,
      cinemaOverlayBridge: overlayBridge,
      voiceBridge: voiceBridge,
    );
    addTearDown(() {
      controller.dispose();
      voiceBridge.dispose();
    });

    await controller.pairAndConnect(
      baseUrl: 'http://127.0.0.1:3847',
      code: 'ABCD-1234',
      deviceName: 'Mac',
      platform: 'macos',
    );
    api.cinemaProposals = const <CinemaCharacterProposal>[
      CinemaCharacterProposal(
        id: 'p1',
        kind: 'create',
        drama: '一个非常非常长的测试剧集标题用来验证窄窗不溢出',
        name: '林小满',
        createdAt: 1700000000000,
      ),
    ];
    await controller.startCinemaActivity(title: '一个非常非常长的测试剧集标题用来验证窄窗不溢出');
    controller.cinemaProposalsNotifier.value = api.cinemaProposals;

    await tester.binding.setSurfaceSize(const Size(420, 560));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.dark(),
        home: ChatPage(controller: controller),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('cinema_banner_overlay_button')), findsOneWidget);
    expect(find.byKey(const Key('cinema_banner_proposals_button')), findsOneWidget);
    expect(find.byKey(const Key('end_activity_button')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  test('全屏悬浮窗一键捞 15s 剧声挂待发区，并支持空文字直接发送附带 VoiceClipInfo 后清空', () async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage();
    final overlayBridge = _FakeCinemaOverlayBridge(supported: true);
    final voiceBridge = _FakeVoiceBridge();

    final controller = AppController(
      api: api,
      storage: storage,
      cinemaOverlayBridge: overlayBridge,
      voiceBridge: voiceBridge,
    );
    addTearDown(() {
      controller.dispose();
      voiceBridge.dispose();
    });

    await controller.pairAndConnect(
      baseUrl: 'http://127.0.0.1:3847',
      code: 'ABCD-1234',
      deviceName: 'Mac',
      platform: 'macos',
    );
    await controller.startCinemaActivity(title: '庆余年');
    expect(await controller.cinemaOverlay.setEnabled(true), isTrue);

    final initAudioRewind = overlayBridge.updates.last['audioRewind'] as Map<String, dynamic>;
    expect(initAudioRewind['enabled'], isTrue);
    expect(initAudioRewind['pendingDurationSec'], isNull);

    // 浮窗内点击「捞剧声」-> 调用接口并挂入待发区
    await overlayBridge.onCaptureCinemaAudio!();
    expect(api.captureCinemaAudioCalls, 1);
    expect(controller.pendingCinemaAudioNotifier.value?.mediaHash, 'cinema_audio_hash_1');
    final afterCapture = overlayBridge.updates.last['audioRewind'] as Map<String, dynamic>;
    expect(afterCapture['pendingDurationSec'], 15.0);

    // 空文字直接发送 -> 带 voiceClip 发出并自动清空待发剧声
    await overlayBridge.onSendMessage!('');
    expect(controller.pendingCinemaAudioNotifier.value, isNull);
    expect(api.sentPayloads.length, 1);
    final sentVoiceClip = api.sentPayloads.last['voiceClip'] as Map<String, dynamic>?;
    expect(sentVoiceClip, isNotNull);
    expect(sentVoiceClip!['mediaHash'], 'cinema_audio_hash_1');
    expect(sentVoiceClip['source'], 'system_audio');
  });
}
