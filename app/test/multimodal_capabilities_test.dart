import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';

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
}
