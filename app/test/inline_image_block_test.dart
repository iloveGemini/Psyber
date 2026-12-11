import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/features/chat/widgets/timeline_items.dart';
import 'package:psyber_app/shared/theme.dart';

void main() {
  test('ExpressionPayload & MessageBlock parse inline image JSON', () {
    const hash =
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    final expr = ExpressionPayload.fromJson({
      'image': {
        'hash': hash,
        'url': '/api/v1/media/$hash',
      },
    });
    expect(expr.image, isNotNull);
    expect(expr.image!.hash, hash);
    expect(expr.image!.url, '/api/v1/media/$hash');

    final block = MessageBlock.fromJson({
      'type': 'image',
      'hash': hash,
      'url': '/api/v1/media/$hash',
    });
    expect(block, isNotNull);
    expect(block!.isImage, isTrue);
    expect(block.isSticker, isFalse);
    expect(block.image!.hash, hash);
  });

  testWidgets('StreamingAssistantBubble renders inline image blocks with text',
      (tester) async {
    const hash =
        'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
    const active = ActiveTurnState(
      turnId: 'turn-img-1',
      mode: 'chat',
      text: '画好啦看看',
      blocks: [
        MessageBlock.text('画好啦'),
        MessageBlock.image(
          InlineImageView(hash: hash, url: '/api/v1/media/$hash'),
        ),
        MessageBlock.text('看看'),
      ],
    );

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: StreamingAssistantBubble(
            active: active,
            onAbort: () async {},
            profile: null,
          ),
        ),
      ),
    );

    expect(find.text('画好啦'), findsOneWidget);
    expect(find.text('[图片]'), findsOneWidget);
    expect(find.text('看看'), findsOneWidget);
  });
}
