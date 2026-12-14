import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:psyber_app/core/media/system_audio_bridge.dart';
import 'package:psyber_app/core/media/voice_bridge.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/network/api_client.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/chat/widgets/adaptive_composer.dart';
import 'package:psyber_app/features/chat/widgets/timeline_items.dart';
import 'package:psyber_app/features/chat/widgets/voice_tile.dart';
import 'package:psyber_app/shared/theme.dart';

class _FakeSystemAudioBridge implements SystemAudioBridge {
  _FakeSystemAudioBridge({
    this.nextResult,
  });

  SystemAudioCaptureResult? nextResult;
  final _updatesCtrl = StreamController<SystemAudioCaptureUpdate>.broadcast();
  final _autoStoppedCtrl = StreamController<SystemAudioCaptureResult>.broadcast();
  int startCount = 0;
  int cancelCount = 0;
  Completer<void>? startGate;

  @override
  Future<bool> isSupported() async => true;

  @override
  Stream<SystemAudioCaptureUpdate> get updates => _updatesCtrl.stream;

  @override
  Stream<SystemAudioCaptureResult> get autoStopped => _autoStoppedCtrl.stream;

  @override
  Future<void> startCapture({double maxDurationSec = 15.0, bool excludeSelf = false}) async {
    startCount += 1;
    if (startGate != null) {
      await startGate!.future;
    }
    _updatesCtrl.add(
      const SystemAudioCaptureUpdate(
        durationSec: 2.0,
        remainingSec: 13.0,
        level: 0.65,
        hasAudio: true,
      ),
    );
  }

  @override
  Future<SystemAudioCaptureResult?> stopCapture() async => nextResult;

  @override
  Future<void> cancelCapture() async {
    cancelCount += 1;
  }

  Future<void> dispose() async {
    await _updatesCtrl.close();
    await _autoStoppedCtrl.close();
  }
}

class _FakeVoiceBridge implements VoiceBridge {
  @override
  bool get isSupported => true;

  @override
  Stream<VoiceRecordingUpdate> get updates => const Stream.empty();

  @override
  final ValueNotifier<VoicePlaybackState?> playbackNotifier =
      ValueNotifier<VoicePlaybackState?>(null);

  String? lastPlayedId;

  @override
  Future<VoicePermissionStatus> checkPermission() async =>
      const VoicePermissionStatus(micGranted: true, speechGranted: true);

  @override
  Future<VoicePermissionStatus> requestPermission() async =>
      const VoicePermissionStatus(micGranted: true, speechGranted: true);

  @override
  Future<void> startRecording({String? locale}) async {}

  @override
  Future<void> switchLocale(String locale) async {}

  @override
  Future<VoiceRecordingResult?> stopRecording() async => null;

  @override
  Future<void> cancelRecording() async {}

  @override
  Future<void> playAudio({
    required String id,
    required String url,
    required String token,
  }) async {
    lastPlayedId = id;
  }

  @override
  Future<void> stopAudio() async {}
}

void main() {
  test('VoiceClipInfo 正确序列化与解析 system_audio 来源并兼容旧 mic 记录', () {
    const sysClip = VoiceClipInfo(
      mediaHash: 'abc123',
      durationSec: 12.5,
      mimeType: 'audio/mp4',
      source: 'system_audio',
    );
    expect(sysClip.isSystemAudio, isTrue);
    expect(sysClip.toJson()['source'], 'system_audio');

    final parsedSys = VoiceClipInfo.fromJson(sysClip.toJson());
    expect(parsedSys.isSystemAudio, isTrue);
    expect(parsedSys.durationSec, 12.5);

    final parsedLegacy = VoiceClipInfo.fromJson(const {
      'mediaHash': 'def456',
      'durationSec': 4.0,
    });
    expect(parsedLegacy.isSystemAudio, isFalse);
    expect(parsedLegacy.source, 'mic');
    expect(parsedLegacy.toJson().containsKey('source'), isFalse);
  });

  testWidgets('VoiceTile 为 system_audio 展示「桌面音频」标识并可点击回放', (tester) async {
    final voiceBridge = _FakeVoiceBridge();
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: VoiceTile(
            voiceClip: const VoiceClipInfo(
              mediaHash: 'hash_sys_1',
              durationSec: 11.0,
              source: 'system_audio',
            ),
            profile: const ConnectionProfile(
              baseUrl: 'http://127.0.0.1:3847',
              token: 'tok',
              deviceId: 'dev_1',
              instanceId: 'inst_1',
              deviceName: 'Mac',
            ),
            foregroundColor: Colors.black87,
            bridge: voiceBridge,
          ),
        ),
      ),
    );

    expect(find.text('桌面音频'), findsOneWidget);
    expect(find.text('0:11'), findsOneWidget);
    await tester.tap(find.byKey(const Key('voice_tile_hash_sys_1')));
    await tester.pump();
    expect(voiceBridge.lastPlayedId, 'hash_sys_1');
  });

  testWidgets('AdaptiveComposer 支持录一段电脑声音进入待发区及无声提示拦截', (tester) async {
    final sysBridge = _FakeSystemAudioBridge(
      nextResult: SystemAudioCaptureResult(
        bytes: Uint8List.fromList(<int>[1, 2, 3, 4]),
        durationSec: 6.2,
        hasAudio: true,
      ),
    );
    final textCtrl = TextEditingController();
    PendingSystemAudioClip? captured;

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
            body: StatefulBuilder(
              builder: (context, setState) => AdaptiveComposer(
                door: DoorStatus.initial,
                controller: textCtrl,
              pendingAttachments: const <PendingAttachment>[],
              pendingSystemAudioClip: captured,
              uploadingImage: false,
              sending: false,
              onPickImage: () {},
              onOpenStickers: () {},
              onRemoveAttachment: (_) {},
              systemAudioBridge: sysBridge,
              onCapturedSystemAudio: (clip) => setState(() => captured = clip),
              onRemoveSystemAudioClip: () => setState(() => captured = null),
              onSend: ({bool urgent = false, bool doorNote = false}) async => true,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('capture_system_audio_button')), findsOneWidget);
    await tester.tap(find.byKey(const Key('capture_system_audio_button')));
    await tester.pump();

    expect(sysBridge.startCount, 1);
    expect(find.byKey(const Key('system_audio_recording_card')), findsOneWidget);

    await tester.tap(find.byKey(const Key('system_audio_done_button')));
    await tester.pumpAndSettle();

    expect(captured, isNotNull);
    expect(captured!.durationSec, 6.2);
    expect(find.byKey(const Key('pending_system_audio_chip')), findsOneWidget);
    expect(find.text('电脑音频'), findsOneWidget);

    // 测试无声片段不进入待发区并弹出提示
    await tester.tap(find.descendant(
      of: find.byKey(const Key('pending_system_audio_chip')),
      matching: find.byType(InkWell),
    ));
    await tester.pump();
    expect(captured, isNull);

    sysBridge.nextResult = SystemAudioCaptureResult(
      bytes: Uint8List(0),
      durationSec: 3.0,
      hasAudio: false,
      framesCaptured: 48000,
    );
    await tester.tap(find.byKey(const Key('capture_system_audio_button')));
    await tester.pump();
    await tester.tap(find.byKey(const Key('system_audio_done_button')));
    await tester.pumpAndSettle();

    expect(captured, isNull);
    expect(find.textContaining('未录到声音'), findsOneWidget);

    // 审查回归：startCapture 尚未完成时点取消，返回后自动补 cancelCapture 且停留在空闲态
    final gate = Completer<void>();
    sysBridge.startGate = gate;
    final prevCancel = sysBridge.cancelCount;
    await tester.tap(find.byKey(const Key('capture_system_audio_button')));
    await tester.pump();
    expect(find.byKey(const Key('system_audio_recording_card')), findsOneWidget);

    await tester.tap(find.byKey(const Key('system_audio_cancel_button')));
    await tester.pump();
    expect(find.byKey(const Key('system_audio_recording_card')), findsNothing);
    expect(sysBridge.cancelCount, prevCancel + 1);

    gate.complete();
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('system_audio_recording_card')), findsNothing);
    expect(sysBridge.cancelCount, prevCancel + 2);

    await sysBridge.dispose();
    textCtrl.dispose();
  });

  testWidgets('纯系统音频气泡展示听觉摘要状态微标并支持查看摘要弹窗', (tester) async {
    final controller = AppController(
      api: HttpPsyberApiClient(),
      storage: MemorySessionStorage(),
    );
    controller.profileNotifier.value = const ConnectionProfile(
      baseUrl: 'http://127.0.0.1:3847',
      token: 'tok',
      deviceId: 'dev_1',
      instanceId: 'inst_1',
      deviceName: 'Mac',
    );
    final voiceBridge = _FakeVoiceBridge();
    const item = TimelineItem(
      id: 'ev_sys_audio_digest_1',
      seq: 1,
      sessionId: 'sess_1',
      role: 'user',
      kind: 'chat',
      content: '听听这首',
      createdAt: 1700000000000,
      voiceClip: VoiceClipInfo(
        mediaHash: 'hash_sys_digest_1',
        durationSec: 12,
        source: 'system_audio',
      ),
      attachmentDigest: '轻快的木吉他伴奏，女声清唱。',
      attachmentDigestStatus: 'done',
    );

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: MessageBubbleRow(
            item: item,
            controller: controller,
            doorState: DoorState.open,
            isLatestUserMessage: true,
            showRecallBar: false,
            voiceBridge: voiceBridge,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    final doneFinder = find.byKey(const Key('digest_status_done_ev_sys_audio_digest_1'));
    expect(doneFinder, findsOneWidget);
    await tester.tap(doneFinder);
    await tester.pumpAndSettle();
    expect(find.text('听觉摘要'), findsOneWidget);
    expect(find.text('轻快的木吉他伴奏，女声清唱。'), findsOneWidget);

    controller.dispose();
  });
}
