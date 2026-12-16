import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/media/desktop_media.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/features/chat/widgets/adaptive_composer.dart';

void main() {
  test('DiscoveredModelView parses resolvedCapabilities three-layer payload', () {
    final model = DiscoveredModelView.fromJson({
      'id': 'gpt-4o',
      'name': 'GPT-4o',
      'provider': 'relay',
      'contextWindow': 128000,
      'maxTokens': 16384,
      'inputModalities': ['text', 'image', 'audio'],
      'outputModalities': ['text'],
      'reasoning': false,
      'toolCall': true,
      'source': 'catalog',
      'resolvedCapabilities': {
        'providerId': 'relay',
        'modelId': 'gpt-4o',
        'api': 'openai-completions',
        'image': {
          'status': 'supported',
          'source': 'probe',
          'verdict': 'pass',
          'probedAt': 1765000000000,
        },
        'audio': {
          'status': 'unsupported',
          'source': 'probe',
          'verdict': 'silently_dropped',
          'reason': '网关返回 HTTP 200 但回复未识别出音频内容，疑似未透传 input_audio',
          'probedAt': 1765000000000,
        },
        'video': {
          'status': 'unsupported',
          'source': 'code_limit',
          'reason': 'openai-completions 路线暂走抽帧+音轨降级',
        },
        'toolCall': 'supported',
        'reasoning': false,
      },
    });

    final caps = model.resolvedCapabilities;
    expect(caps, isNotNull);
    expect(caps!.api, 'openai-completions');
    expect(caps.image.isProbed, isTrue);
    expect(caps.image.isSupported, isTrue);
    expect(caps.audio.isProbed, isTrue);
    expect(caps.audio.isUnsupported, isTrue);
    expect(caps.audio.verdict, 'silently_dropped');
    expect(caps.audio.reason, contains('input_audio'));
    expect(caps.video.isCodeLimited, isTrue);
    expect(caps.video.isUnsupported, isTrue);
  });

  test('LlmTestResult parses graded probe capabilities report', () {
    final result = LlmTestResult.fromJson({
      'ok': true,
      'latencyMs': 1420,
      'capabilities': {
        'text': {'status': 'supported', 'latencyMs': 310},
        'image': {
          'status': 'supported',
          'source': 'probe',
          'verdict': 'pass',
          'latencyMs': 520,
        },
        'audio': {
          'status': 'supported',
          'source': 'probe',
          'verdict': 'pass',
          'verifiedFormats': ['mp3', 'm4a'],
          'latencyMs': 590,
        },
        'video': {
          'status': 'unsupported',
          'source': 'code_limit',
          'detail': 'openai-completions 路线暂走抽帧+音轨降级',
        },
      },
    });

    expect(result.ok, isTrue);
    expect(result.latencyMs, 1420);
    expect(result.capabilities['image']?.verdict, 'pass');
    expect(result.capabilities['audio']?.verifiedFormats, ['mp3', 'm4a']);
    expect(result.capabilities['video']?.source, 'code_limit');
    expect(result.capabilities['video']?.toModalityView().isCodeLimited, isTrue);
  });

  test('VideoClipInfo preserves optional raw video mediaHash and mimeType', () {
    final withRaw = VideoClipInfo.fromJson({
      'durationSec': 8.5,
      'frameHashes': ['f1', 'f2'],
      'mediaHash': '  abc123  ',
      'mimeType': 'video/quicktime',
    });
    expect(withRaw.hasRawVideo, isTrue);
    expect(withRaw.mediaHash, 'abc123');
    expect(withRaw.mimeType, 'video/quicktime');
    expect(withRaw.toJson(), {
      'durationSec': 8.5,
      'frameHashes': ['f1', 'f2'],
      'mediaHash': 'abc123',
      'mimeType': 'video/quicktime',
    });

    final framesOnly = VideoClipInfo.fromJson({
      'durationSec': 12,
      'frameHashes': ['f1'],
      'mediaHash': '   ',
    });
    expect(framesOnly.hasRawVideo, isFalse);
    expect(framesOnly.mediaHash, isNull);
    expect(framesOnly.mimeType, isNull);
    expect(framesOnly.toJson(), {
      'durationSec': 12.0,
      'frameHashes': ['f1'],
    });
  });

  test('PendingVideoClip reports hasRawVideo accurately', () {
    const rawClip = PendingVideoClip(
      durationSec: 6.0,
      frameHashes: ['f1'],
      filename: 'clip.mov',
      mediaHash: 'deadbeef',
      mimeType: 'video/quicktime',
    );
    expect(rawClip.hasRawVideo, isTrue);

    const fallbackClip = PendingVideoClip(
      durationSec: 6.0,
      frameHashes: ['f1'],
      filename: 'clip.mov',
    );
    expect(fallbackClip.hasRawVideo, isFalse);
  });

  test('video compression trigger and filename normalization', () {
    expect(
      shouldCompressVideoBeforeUpload(
        rawSizeBytes: 5 * 1024 * 1024,
        mimeType: 'video/mp4',
      ),
      isFalse,
    );
    expect(
      shouldCompressVideoBeforeUpload(
        rawSizeBytes: 9 * 1024 * 1024,
        mimeType: 'video/mp4',
      ),
      isTrue,
    );
    expect(
      shouldCompressVideoBeforeUpload(
        rawSizeBytes: 2 * 1024 * 1024,
        mimeType: 'video/quicktime',
      ),
      isTrue,
    );
    expect(
      shouldCompressVideoBeforeUpload(
        rawSizeBytes: 0,
        mimeType: 'video/quicktime',
      ),
      isFalse,
    );

    expect(normalizeCompressedVideoFilename('IMG_1234.MOV'), 'IMG_1234.mp4');
    expect(normalizeCompressedVideoFilename('clip.mp4'), 'clip.mp4');
    expect(normalizeCompressedVideoFilename('rawvideo'), 'rawvideo.mp4');
    expect(normalizeCompressedVideoFilename('   '), 'video.mp4');
  });

  test('shouldUseCompressedVideo 仅在产物有效且满足转码/缩小条件时采用', () {
    expect(
      shouldUseCompressedVideo(
        rawSizeBytes: 5 * 1024 * 1024,
        rawMimeType: 'video/quicktime',
        compressedSizeBytes: 6 * 1024 * 1024,
      ),
      isTrue,
    );
    expect(
      shouldUseCompressedVideo(
        rawSizeBytes: 25 * 1024 * 1024,
        rawMimeType: 'video/mp4',
        compressedSizeBytes: 12 * 1024 * 1024,
      ),
      isTrue,
    );
    expect(
      shouldUseCompressedVideo(
        rawSizeBytes: 8 * 1024 * 1024,
        rawMimeType: 'video/mp4',
        compressedSizeBytes: 5 * 1024 * 1024,
      ),
      isTrue,
    );
    expect(
      shouldUseCompressedVideo(
        rawSizeBytes: 8 * 1024 * 1024,
        rawMimeType: 'video/mp4',
        compressedSizeBytes: 9 * 1024 * 1024,
      ),
      isFalse,
    );
    expect(
      shouldUseCompressedVideo(
        rawSizeBytes: 25 * 1024 * 1024,
        rawMimeType: 'video/quicktime',
        compressedSizeBytes: 21 * 1024 * 1024,
      ),
      isFalse,
    );
    expect(
      shouldUseCompressedVideo(
        rawSizeBytes: 5 * 1024 * 1024,
        rawMimeType: 'video/quicktime',
        compressedSizeBytes: 0,
      ),
      isFalse,
    );
  });
}
