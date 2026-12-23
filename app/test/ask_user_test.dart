import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/network/api_client.dart' show ApiException;
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/chat/widgets/ask_user_card.dart';
import 'package:psyber_app/main.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart' show FakePsyberApiClient;

class _AskUserFakeApiClient extends FakePsyberApiClient {
  HistoryPage? nextHistoryPage;
  ApiException? nextResolveError;

  @override
  Future<HistoryPage> getHistory(
    ConnectionProfile profile, {
    String? beforeId,
    int limit = 50,
  }) async {
    if (nextHistoryPage != null) {
      return nextHistoryPage!;
    }
    return super.getHistory(profile, beforeId: beforeId, limit: limit);
  }

  @override
  Future<void> resolveAskUser(
    ConnectionProfile profile, {
    required String turnId,
    required String askId,
    required String action,
    List<String>? selectedOptions,
    String? text,
    String? reason,
  }) async {
    if (nextResolveError != null) {
      final err = nextResolveError!;
      nextResolveError = null;
      throw err;
    }
    await super.resolveAskUser(
      profile,
      turnId: turnId,
      askId: askId,
      action: action,
      selectedOptions: selectedOptions,
      text: text,
      reason: reason,
    );
  }
}

Future<AppController> _bootAskUserController(_AskUserFakeApiClient api) async {
  final storage = MemorySessionStorage();
  await storage.save(
    const ConnectionProfile(
      baseUrl: 'http://127.0.0.1:3847',
      token: 'ask-test-token',
      deviceId: 'dev-ask',
      deviceName: 'Ask Test Device',
      instanceId: 'inst-test-001',
    ),
  );
  final controller = AppController(api: api, storage: storage);
  await controller.initialize();
  return controller;
}

void main() {
  testWidgets('AskUserCard 统一 sensitive_fill 判定、显示目标信息并在失败时清空密文提示重输', (tester) async {
    final submitted = <Map<String, Object?>>[];
    var failNext = true;

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: AskUserCard(
            ask: const PendingAskUser(
              askId: 'ask-s1',
              turnId: 'turn-s1',
              kind: 'sensitive_fill',
              title: '豆瓣登录',
              description: '请输入登录密码',
              // 故意传 sensitive: false，验证仅凭 kind == sensitive_fill 仍启用全部敏感保护
              sensitive: false,
              browserFill: AskUserBrowserFillView(
                serverId: 'huashu-chrome',
                ref: 'e12',
                tabId: 7,
                fieldLabel: '豆瓣登录密码框',
              ),
            ),
            onSubmit: ({selectedOptions, text}) async {
              submitted.add({
                'selectedOptions': selectedOptions,
                'text': text,
              });
              if (failNext) {
                failNext = false;
                return false;
              }
              return true;
            },
            onCancel: () async => true,
          ),
        ),
      ),
    );

    final targetText = tester.widget<Text>(find.byKey(const Key('ask_user_sensitive_target')));
    expect(targetText.data, contains('huashu-chrome'));
    expect(targetText.data, contains('标签页 7'));
    expect(targetText.data, contains('元素 e12'));
    expect(targetText.data, contains('豆瓣登录密码框'));

    final fieldBefore = tester.widget<TextField>(find.byKey(const Key('ask_user_text_field')));
    expect(fieldBefore.obscureText, isTrue);
    expect(fieldBefore.keyboardType, TextInputType.visiblePassword);

    await tester.enterText(find.byKey(const Key('ask_user_text_field')), '  sec!123  ');
    await tester.pump();
    await tester.tap(find.byKey(const Key('ask_user_submit_button')));
    await tester.pumpAndSettle();

    // 保留首尾空格原样提交，且失败后输入框立刻清空、显示内联错误并允许重输
    expect(submitted.first['text'], '  sec!123  ');
    expect(find.byKey(const Key('ask_user_submit_error')), findsOneWidget);
    final controller = tester.widget<TextField>(find.byKey(const Key('ask_user_text_field'))).controller!;
    expect(controller.text, isEmpty);
  });

  testWidgets('AskUserCard 常规文本卡提交失败后保留已输入内容并允许重试', (tester) async {
    var attempts = 0;

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: AskUserCard(
            ask: const PendingAskUser(
              askId: 'ask-t1',
              turnId: 'turn-t1',
              kind: 'text',
              title: '补充说明',
              description: '你想先看哪一部？',
            ),
            onSubmit: ({selectedOptions, text}) async {
              attempts += 1;
              return attempts >= 2;
            },
            onCancel: () async => true,
          ),
        ),
      ),
    );

    await tester.enterText(find.byKey(const Key('ask_user_text_field')), '沙丘2');
    await tester.pump();
    await tester.tap(find.byKey(const Key('ask_user_submit_button')));
    await tester.pumpAndSettle();

    expect(attempts, 1);
    expect(find.byKey(const Key('ask_user_submit_error')), findsOneWidget);
    final tf = tester.widget<TextField>(find.byKey(const Key('ask_user_text_field')));
    expect(tf.controller!.text, '沙丘2');

    await tester.tap(find.byKey(const Key('ask_user_submit_button')));
    await tester.pumpAndSettle();
    expect(attempts, 2);
  });

  test('AppController.respondToAskUser 失败时不提前销卡，成功或 409 时销卡；refreshSnapshot 可恢复并清理', () async {
    final api = _AskUserFakeApiClient();
    final controller = await _bootAskUserController(api);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    // 1. 服务端 history 带回 pendingAskUser 时恢复卡片
    api.nextHistoryPage = const HistoryPage(
      items: <TimelineItem>[],
      hasMore: false,
      latestEventSeq: 0,
      latestStreamSeq: 12,
      pendingAskUser: PendingAskUser(
        askId: 'ask-rec-1',
        turnId: 'turn-rec-1',
        kind: 'text',
        title: '冷启动恢复',
        description: '还在等你回复',
      ),
    );
    await controller.refreshSnapshot();
    expect(controller.pendingAskUserNotifier.value?.askId, 'ask-rec-1');

    // 2. askId / turnId 不匹配时拒绝提交且不清空当前卡片
    final mismatchOk = await controller.respondToAskUser(
      action: 'submit',
      askId: 'ask-other',
      turnId: 'turn-rec-1',
      text: 'stale',
    );
    expect(mismatchOk, isFalse);
    expect(controller.pendingAskUserNotifier.value?.askId, 'ask-rec-1');
    expect(api.resolvedAskUsers, isEmpty);

    // 3. 非 409 失败保留卡片并返回 false
    api.nextResolveError = const ApiException(
      code: 'UNAVAILABLE',
      message: '网络抖动',
      statusCode: 503,
    );
    final failedOk = await controller.respondToAskUser(
      action: 'submit',
      askId: 'ask-rec-1',
      turnId: 'turn-rec-1',
      text: 'hello',
    );
    expect(failedOk, isFalse);
    expect(controller.pendingAskUserNotifier.value?.askId, 'ask-rec-1');
    expect(controller.turnErrorNotifier.value, '网络抖动');

    // 4. 409 ASK_USER_ALREADY_RESOLVED 视为已销卡并返回 true
    api.nextResolveError = const ApiException(
      code: 'ASK_USER_ALREADY_RESOLVED',
      message: '已处理',
      statusCode: 409,
    );
    final alreadyOk = await controller.respondToAskUser(
      action: 'submit',
      askId: 'ask-rec-1',
      turnId: 'turn-rec-1',
      text: 'hello',
    );
    expect(alreadyOk, isTrue);
    expect(controller.pendingAskUserNotifier.value, isNull);

    // 5. PendingAskUser.isSensitive 统一判定
    const kindOnlySensitive = PendingAskUser(
      askId: 'ask-kind-s',
      turnId: 'turn-kind-s',
      kind: 'sensitive_fill',
      title: '盲填',
      sensitive: false,
    );
    expect(kindOnlySensitive.isSensitive, isTrue);

    // 6. 再次挂起后若 history 返回 latestStreamSeq 且无 pendingAskUser，应清理陈旧卡片
    controller.pendingAskUserNotifier.value = const PendingAskUser(
      askId: 'ask-stale-1',
      turnId: 'turn-stale-1',
      kind: 'confirm',
      title: '陈旧卡片',
    );
    api.nextHistoryPage = const HistoryPage(
      items: <TimelineItem>[],
      hasMore: false,
      latestEventSeq: 0,
      latestStreamSeq: 20,
    );
    await controller.refreshSnapshot();
    expect(controller.pendingAskUserNotifier.value, isNull);
  });

  testWidgets('桌面端生活空间下悬浮气泡提示待回复角标，展开后可直接响应 AskUserCard', (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = _AskUserFakeApiClient();
    final controller = await _bootAskUserController(api);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    await tester.tap(find.text('书架').first);
    await tester.pumpAndSettle();

    controller.pendingAskUserNotifier.value = const PendingAskUser(
      askId: 'ask-float-1',
      turnId: 'turn-float-1',
      kind: 'confirm',
      title: '需要确认操作',
      description: '扫码完成后点一下确认',
    );
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('chat_float_ask_user_badge')), findsOneWidget);

    await tester.tap(find.byKey(const Key('chat_float_bubble_button')));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('ask_user_card')), findsOneWidget);
    await tester.tap(find.byKey(const Key('ask_user_submit_button')));
    await tester.pumpAndSettle();

    expect(api.resolvedAskUsers.length, 1);
    expect(api.resolvedAskUsers.first['askId'], 'ask-float-1');
    expect(api.resolvedAskUsers.first['action'], 'submit');
    expect(controller.pendingAskUserNotifier.value, isNull);
  });
}
