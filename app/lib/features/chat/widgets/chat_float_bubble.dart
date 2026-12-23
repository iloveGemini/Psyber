import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/models/models.dart';
import '../../../core/network/api_client.dart' show ApiException;
import '../../../core/state/app_controller.dart';
import '../../../shared/glass_surface.dart';
import '../../../shared/theme.dart';
import 'ask_user_card.dart';

/// 全局悬浮对话气泡（Spec 12 Phase 2）：
/// - 收起态：右下角克制的浅玻璃圆形气泡，离开主对话页期间有新回复或流式生成时轻度提示；
/// - 桌面端展开态：右下角浅玻璃小窗（360–400px 宽，最大高度 65% 视口），原地收发消息；
/// - 移动端展开态：通过根 Navigator 弹出可拖拽浅玻璃半屏抽屉，收起后原封不动停留在当前页；
/// - 共享主线 [AppController] 时间线、流式状态与草稿，绝不向用户消息拼接任何场景前缀。
class ChatFloatBubble extends StatefulWidget {
  const ChatFloatBubble({
    super.key,
    required this.controller,
    required this.navigatorKey,
    required this.viewportSize,
    required this.bottomClearance,
    required this.onOpenFullChat,
  });

  final AppController controller;
  final GlobalKey<NavigatorState> navigatorKey;
  final Size viewportSize;
  final double bottomClearance;
  final VoidCallback onOpenFullChat;

  @override
  State<ChatFloatBubble> createState() => _ChatFloatBubbleState();
}

class _ChatFloatBubbleState extends State<ChatFloatBubble>
    with SingleTickerProviderStateMixin {
  late final AnimationController _pulseController;
  bool _mobileSheetOpen = false;

  @override
  void initState() {
    super.initState();
    _pulseController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1400),
    );
    widget.controller.activeTurnNotifier.addListener(_syncPulse);
    widget.controller.floatChatOpenRequestNotifier
        .addListener(_syncPendingOpenRequest);
    _syncPulse();
    _syncPendingOpenRequest();
  }

  @override
  void didUpdateWidget(covariant ChatFloatBubble oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.activeTurnNotifier.removeListener(_syncPulse);
      oldWidget.controller.floatChatOpenRequestNotifier
          .removeListener(_syncPendingOpenRequest);
      widget.controller.activeTurnNotifier.addListener(_syncPulse);
      widget.controller.floatChatOpenRequestNotifier
          .addListener(_syncPendingOpenRequest);
      _syncPulse();
      _syncPendingOpenRequest();
    }
    final wasWide = oldWidget.viewportSize.width >= PsyberTheme.desktopBreakpoint;
    if (wasWide &&
        !_isWide &&
        !_mobileSheetOpen &&
        widget.controller.floatChatExpandedNotifier.value) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        widget.controller.setFloatChatExpanded(false);
      });
    }
  }

  @override
  void dispose() {
    widget.controller.activeTurnNotifier.removeListener(_syncPulse);
    widget.controller.floatChatOpenRequestNotifier
        .removeListener(_syncPendingOpenRequest);
    _pulseController.dispose();
    super.dispose();
  }

  void _syncPendingOpenRequest() {
    if (!mounted || _mobileSheetOpen) return;
    if (!widget.controller.hasPendingFloatChatOpen) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      if (_isWide) {
        widget.controller.consumeFloatChatOpenRequest();
        return;
      }
      if (_mobileSheetOpen) return;
      if (!widget.controller.consumeFloatChatOpenRequest()) return;
      _openMobileSheet();
    });
  }

  void _syncPulse() {
    final streaming = widget.controller.activeTurnNotifier.value != null;
    if (streaming) {
      if (!_pulseController.isAnimating) {
        _pulseController.repeat(reverse: true);
      }
    } else {
      if (_pulseController.isAnimating) {
        _pulseController.stop();
        _pulseController.value = 0;
      }
    }
  }

  bool get _isWide => widget.viewportSize.width >= PsyberTheme.desktopBreakpoint;

  void _handleBubbleTap() {
    if (_isWide) {
      widget.controller.setFloatChatExpanded(
        !widget.controller.floatChatExpandedNotifier.value,
      );
      return;
    }
    _openMobileSheet();
  }

  void _openMobileSheet() {
    if (_mobileSheetOpen) return;
    final navContext = widget.navigatorKey.currentContext;
    if (navContext == null) return;
    _mobileSheetOpen = true;
    widget.controller.setFloatChatExpanded(true);
    unawaited(
      showModalBottomSheet<void>(
        context: navContext,
        isScrollControlled: true,
        backgroundColor: Colors.transparent,
        barrierColor: Colors.black.withValues(alpha: 0.24),
        builder: (sheetCtx) {
          final bottomInset = MediaQuery.viewInsetsOf(sheetCtx).bottom;
          return Padding(
            padding: EdgeInsets.only(bottom: bottomInset),
            child: DraggableScrollableSheet(
              initialChildSize: 0.62,
              minChildSize: 0.38,
              maxChildSize: 0.90,
              expand: false,
              builder: (ctx, scrollController) {
                return PsyberGlassSurface(
                  key: const Key('chat_float_mobile_sheet'),
                  borderRadius: const BorderRadius.vertical(
                    top: Radius.circular(24),
                  ),
                  blurSigma: 22,
                  tintOpacity: ctx.colors.isDark ? 0.88 : 0.92,
                  child: Material(
                    type: MaterialType.transparency,
                    child: SafeArea(
                      top: false,
                      child: _FloatChatPanelBody(
                        controller: widget.controller,
                        headerDragController: scrollController,
                        onClose: () {
                          widget.controller.setFloatChatExpanded(false);
                          Navigator.of(sheetCtx).maybePop();
                        },
                        onOpenFullChat: () {
                          widget.controller.setFloatChatExpanded(false);
                          Navigator.of(sheetCtx).pop();
                          widget.onOpenFullChat();
                        },
                      ),
                    ),
                  ),
                );
              },
            ),
          );
        },
      ).whenComplete(() {
        _mobileSheetOpen = false;
        widget.controller.setFloatChatExpanded(false);
      }),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return ValueListenableBuilder<bool>(
      valueListenable: widget.controller.floatChatExpandedNotifier,
      builder: (context, expanded, _) {
        if (!_isWide && (expanded || _mobileSheetOpen)) {
          return const SizedBox.shrink();
        }
        if (_isWide && expanded) {
          final panelWidth = math.min(
            384.0,
            math.max(300.0, widget.viewportSize.width - 32.0),
          );
          final panelHeight = math.min(
            540.0,
            math.max(320.0, widget.viewportSize.height * 0.65),
          );
          return Positioned(
            right: 16,
            bottom: widget.bottomClearance,
            child: SizedBox(
              width: panelWidth,
              height: panelHeight,
              child: PsyberGlassSurface(
                key: const Key('chat_float_desktop_panel'),
                borderRadius: BorderRadius.circular(22),
                blurSigma: 22,
                tintOpacity: colors.isDark ? 0.86 : 0.90,
                child: Material(
                  type: MaterialType.transparency,
                  child: _FloatChatPanelBody(
                    controller: widget.controller,
                    onClose: () =>
                        widget.controller.setFloatChatExpanded(false),
                    onOpenFullChat: () {
                      widget.controller.setFloatChatExpanded(false);
                      widget.onOpenFullChat();
                    },
                  ),
                ),
              ),
            ),
          );
        }

        return Positioned(
          right: 16,
          bottom: widget.bottomClearance,
          child: ValueListenableBuilder<int>(
            valueListenable: widget.controller.floatChatUnreadCountNotifier,
            builder: (context, unreadCount, _) {
              return ValueListenableBuilder<PendingAskUser?>(
                valueListenable: widget.controller.pendingAskUserNotifier,
                builder: (context, pendingAsk, _) {
                  return ValueListenableBuilder<ActiveTurnState?>(
                    valueListenable: widget.controller.activeTurnNotifier,
                    builder: (context, activeTurn, _) {
                      final isStreaming = activeTurn != null;
                      final hasPendingAsk = pendingAsk != null;
                      return Material(
                        type: MaterialType.transparency,
                        child: Tooltip(
                          message: hasPendingAsk ? '需要你的回复' : '随时聊聊',
                          child: InkWell(
                            key: const Key('chat_float_bubble_button'),
                            onTap: _handleBubbleTap,
                            borderRadius: BorderRadius.circular(999),
                            child: Stack(
                              clipBehavior: Clip.none,
                              children: [
                                PsyberGlassSurface(
                                  borderRadius: BorderRadius.circular(999),
                                  blurSigma: 18,
                                  tintOpacity: colors.isDark ? 0.78 : 0.86,
                                  padding: const EdgeInsets.all(13),
                                  child: Icon(
                                    PhosphorIconsLight.chatCircleText,
                                    size: 22,
                                    color: (isStreaming || hasPendingAsk)
                                        ? colors.accent
                                        : colors.inkDeep,
                                  ),
                                ),
                                if (hasPendingAsk)
                                  Positioned(
                                    right: -2,
                                    top: -2,
                                    child: Container(
                                      key: const Key('chat_float_ask_user_badge'),
                                      constraints: const BoxConstraints(
                                        minWidth: 18,
                                        minHeight: 18,
                                      ),
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 5,
                                        vertical: 1,
                                      ),
                                      decoration: BoxDecoration(
                                        color: colors.accent,
                                        borderRadius: BorderRadius.circular(999),
                                        border: Border.all(
                                          color: colors.letterSurface,
                                          width: 1.5,
                                        ),
                                      ),
                                      alignment: Alignment.center,
                                      child: const Text(
                                        '!',
                                        style: TextStyle(
                                          color: Colors.white,
                                          fontSize: 10.5,
                                          fontWeight: FontWeight.w700,
                                          height: 1.1,
                                        ),
                                      ),
                                    ),
                                  )
                                else if (unreadCount > 0)
                                  Positioned(
                                    right: -2,
                                    top: -2,
                                    child: Container(
                                      key: const Key('chat_float_unread_badge'),
                                      constraints: const BoxConstraints(
                                        minWidth: 18,
                                        minHeight: 18,
                                      ),
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 5,
                                        vertical: 1,
                                      ),
                                      decoration: BoxDecoration(
                                        color: colors.accent,
                                        borderRadius: BorderRadius.circular(999),
                                        border: Border.all(
                                          color: colors.letterSurface,
                                          width: 1.5,
                                        ),
                                      ),
                                      alignment: Alignment.center,
                                      child: Text(
                                        unreadCount > 99 ? '99+' : '$unreadCount',
                                        style: const TextStyle(
                                          color: Colors.white,
                                          fontSize: 10,
                                          fontWeight: FontWeight.w600,
                                          height: 1.1,
                                        ),
                                      ),
                                    ),
                                  )
                                else if (isStreaming)
                                  Positioned(
                                    right: 2,
                                    top: 2,
                                    child: AnimatedBuilder(
                                      animation: _pulseController,
                                      builder: (context, _) {
                                        final alpha =
                                            0.45 + 0.55 * _pulseController.value;
                                        return Container(
                                          key: const Key('chat_float_streaming_dot'),
                                          width: 10,
                                          height: 10,
                                          decoration: BoxDecoration(
                                            color: colors.accent
                                                .withValues(alpha: alpha),
                                            shape: BoxShape.circle,
                                            border: Border.all(
                                              color: colors.letterSurface,
                                              width: 1.5,
                                            ),
                                          ),
                                        );
                                      },
                                    ),
                                  ),
                              ],
                            ),
                          ),
                        ),
                      );
                    },
                  );
                },
              );
            },
          ),
        );
      },
    );
  }
}

class _FloatChatPanelBody extends StatefulWidget {
  const _FloatChatPanelBody({
    required this.controller,
    required this.onClose,
    required this.onOpenFullChat,
    this.headerDragController,
  });

  final AppController controller;
  final VoidCallback onClose;
  final VoidCallback onOpenFullChat;
  final ScrollController? headerDragController;

  @override
  State<_FloatChatPanelBody> createState() => _FloatChatPanelBodyState();
}

class _FloatChatPanelBodyState extends State<_FloatChatPanelBody> {
  late final TextEditingController _inputController;
  late final FocusNode _inputFocusNode;
  final ScrollController _listScrollController = ScrollController();
  bool _sending = false;
  String? _sendError;

  @override
  void initState() {
    super.initState();
    _inputController = TextEditingController(
      text: widget.controller.chatDraftNotifier.value,
    );
    _inputFocusNode = FocusNode(onKeyEvent: _handleKeyEvent);
    widget.controller.chatDraftNotifier.addListener(_onExternalDraftChanged);
    widget.controller.timelineNotifier.addListener(_scheduleScrollIfNearBottom);
    widget.controller.activeTurnNotifier
        .addListener(_scheduleScrollIfNearBottom);
    WidgetsBinding.instance
        .addPostFrameCallback((_) => _scrollToBottom(force: true));
  }

  @override
  void didUpdateWidget(covariant _FloatChatPanelBody oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.chatDraftNotifier
          .removeListener(_onExternalDraftChanged);
      oldWidget.controller.timelineNotifier
          .removeListener(_scheduleScrollIfNearBottom);
      oldWidget.controller.activeTurnNotifier
          .removeListener(_scheduleScrollIfNearBottom);
      widget.controller.chatDraftNotifier.addListener(_onExternalDraftChanged);
      widget.controller.timelineNotifier
          .addListener(_scheduleScrollIfNearBottom);
      widget.controller.activeTurnNotifier
          .addListener(_scheduleScrollIfNearBottom);
      _onExternalDraftChanged();
    }
  }

  @override
  void dispose() {
    widget.controller.chatDraftNotifier.removeListener(_onExternalDraftChanged);
    widget.controller.timelineNotifier
        .removeListener(_scheduleScrollIfNearBottom);
    widget.controller.activeTurnNotifier
        .removeListener(_scheduleScrollIfNearBottom);
    _inputController.dispose();
    _inputFocusNode.dispose();
    _listScrollController.dispose();
    super.dispose();
  }

  void _onExternalDraftChanged() {
    final external = widget.controller.chatDraftNotifier.value;
    if (_inputController.text == external) return;
    _inputController.value = TextEditingValue(
      text: external,
      selection: TextSelection.collapsed(offset: external.length),
    );
  }

  void _scheduleScrollIfNearBottom() {
    WidgetsBinding.instance
        .addPostFrameCallback((_) => _scrollToBottom(force: false));
  }

  void _scrollToBottom({required bool force}) {
    if (!mounted) return;
    final sc = _listScrollController;
    if (!sc.hasClients) return;
    if (!force && sc.offset > 96.0) {
      return;
    }
    sc.jumpTo(0.0);
  }

  KeyEventResult _handleKeyEvent(FocusNode node, KeyEvent event) {
    if (event is KeyDownEvent &&
        event.logicalKey == LogicalKeyboardKey.enter &&
        !HardwareKeyboard.instance.isShiftPressed) {
      final composing = _inputController.value.composing;
      if (composing.isValid && !composing.isCollapsed) {
        return KeyEventResult.ignored;
      }
      unawaited(_handleSend());
      return KeyEventResult.handled;
    }
    return KeyEventResult.ignored;
  }

  Future<void> _handleSend() async {
    if (_sending) return;
    final text = _inputController.text.trim();
    if (text.isEmpty) return;
    setState(() {
      _sending = true;
      _sendError = null;
    });
    _inputController.clear();
    unawaited(widget.controller.saveDraft(''));
    try {
      // 严禁拼接场景前缀，直接发送纯用户文本走同一条主线对话流
      await widget.controller.sendMessage(text);
      WidgetsBinding.instance
          .addPostFrameCallback((_) => _scrollToBottom(force: true));
    } on ApiException catch (e) {
      if (mounted) {
        if (_inputController.text.isEmpty) {
          _inputController.value = TextEditingValue(
            text: text,
            selection: TextSelection.collapsed(offset: text.length),
          );
          unawaited(widget.controller.saveDraft(text));
        }
        setState(() => _sendError = e.message);
      }
    } catch (_) {
      if (mounted) {
        if (_inputController.text.isEmpty) {
          _inputController.value = TextEditingValue(
            text: text,
            selection: TextSelection.collapsed(offset: text.length),
          );
          unawaited(widget.controller.saveDraft(text));
        }
        setState(() => _sendError = '发送失败，请稍后重试');
      }
    } finally {
      if (mounted) {
        setState(() => _sending = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final headerContent = Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        if (widget.headerDragController != null)
          Padding(
            padding: const EdgeInsets.only(top: 10, bottom: 2),
            child: Center(
              child: Container(
                width: 36,
                height: 4,
                decoration: BoxDecoration(
                  color: colors.hairline,
                  borderRadius: BorderRadius.circular(999),
                ),
              ),
            ),
          ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 10, 8, 8),
          child: Row(
            children: [
              ValueListenableBuilder<IdentityInfo>(
                valueListenable: widget.controller.identityNotifier,
                builder: (context, identity, _) {
                  final name = identity.displayResidentName;
                  return Text(
                    name,
                    style: TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                    ),
                  );
                },
              ),
              const SizedBox(width: 8),
              ValueListenableBuilder<ActiveTurnState?>(
                valueListenable: widget.controller.activeTurnNotifier,
                builder: (context, activeTurn, _) {
                  if (activeTurn == null) return const SizedBox.shrink();
                  return Text(
                    '正在回应…',
                    style: TextStyle(
                      fontSize: 11.5,
                      color: colors.accent,
                    ),
                  );
                },
              ),
              const Spacer(),
              TextButton.icon(
                key: const Key('chat_float_open_full_chat_btn'),
                onPressed: widget.onOpenFullChat,
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 4,
                  ),
                  minimumSize: Size.zero,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  foregroundColor: colors.inkQuiet,
                ),
                icon: const Icon(
                  PhosphorIconsLight.arrowSquareOut,
                  size: 14,
                ),
                label: const Text(
                  '回到完整对话页',
                  style: TextStyle(fontSize: 12),
                ),
              ),
              IconButton(
                key: const Key('chat_float_close_btn'),
                tooltip: '收起',
                visualDensity: VisualDensity.compact,
                icon: Icon(
                  PhosphorIconsLight.x,
                  size: 16,
                  color: colors.inkQuiet,
                ),
                onPressed: widget.onClose,
              ),
            ],
          ),
        ),
        Divider(
          height: 1,
          thickness: 0.5,
          color: colors.hairline.withValues(alpha: 0.7),
        ),
      ],
    );

    return Column(
      children: [
        if (widget.headerDragController != null)
          // 将抓手条与整行标题栏并入 DraggableScrollableSheet 的滚动控制器，增大移动端拖拽热区
          SingleChildScrollView(
            key: const Key('chat_float_mobile_drag_header'),
            controller: widget.headerDragController,
            physics: const AlwaysScrollableScrollPhysics(),
            child: headerContent,
          )
        else
          headerContent,
        Expanded(
          child: ValueListenableBuilder<List<TimelineItem>>(
            valueListenable: widget.controller.timelineNotifier,
            builder: (context, messages, _) {
              return ValueListenableBuilder<ActiveTurnState?>(
                valueListenable: widget.controller.activeTurnNotifier,
                builder: (context, activeTurn, _) {
                  final visible = messages
                      .where(
                        (m) =>
                            !m.isSilence &&
                            !m.isMemoryTask &&
                            !m.isShareOpened &&
                            !m.isHubNoteOpened &&
                            !m.isHubNoteAdded &&
                            !m.isDoorNoteOpened &&
                            !m.isCinemaRelay &&
                            !m.isSystemNotice &&
                            !m.isWakeTrigger &&
                            !m.retracted &&
                            m.content.trim().isNotEmpty,
                      )
                      .toList(growable: false);
                  final recent = visible.length > 30
                      ? visible.sublist(visible.length - 30)
                      : visible;
                  final hasStreaming =
                      activeTurn != null && activeTurn.text.trim().isNotEmpty;

                  if (recent.isEmpty && !hasStreaming) {
                    return Center(
                      child: Padding(
                        padding: const EdgeInsets.all(24),
                        child: Text(
                          '随时说点什么，对话会和主对话页保持同步',
                          textAlign: TextAlign.center,
                          style: TextStyle(
                            fontSize: 13,
                            color: colors.inkFaint,
                          ),
                        ),
                      ),
                    );
                  }

                  final totalCount = recent.length + (hasStreaming ? 1 : 0);
                  return ListView.separated(
                    reverse: true,
                    controller: _listScrollController,
                    padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
                    itemCount: totalCount,
                    separatorBuilder: (_, __) => const SizedBox(height: 8),
                    itemBuilder: (context, index) {
                      if (hasStreaming) {
                        if (index == 0) {
                          return _FloatMessageBubble(
                            text: activeTurn.text,
                            isUser: false,
                            isStreaming: true,
                          );
                        }
                        final msg = recent[recent.length - index];
                        return _FloatMessageBubble(
                          text: msg.content,
                          isUser: msg.isUser,
                        );
                      }
                      final msg = recent[recent.length - 1 - index];
                      return _FloatMessageBubble(
                        text: msg.content,
                        isUser: msg.isUser,
                      );
                    },
                  );
                },
              );
            },
          ),
        ),
        Divider(
          height: 1,
          thickness: 0.5,
          color: colors.hairline.withValues(alpha: 0.7),
        ),
        ValueListenableBuilder<PendingAskUser?>(
          valueListenable: widget.controller.pendingAskUserNotifier,
          builder: (context, pendingAsk, _) {
            if (pendingAsk == null) return const SizedBox.shrink();
            return ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 260),
              child: SingleChildScrollView(
                child: AskUserCard(
                  key: ValueKey('float_ask_user_card_${pendingAsk.askId}'),
                  ask: pendingAsk,
                  compact: true,
                  onSubmit: ({selectedOptions, text}) =>
                      widget.controller.respondToAskUser(
                    action: 'submit',
                    askId: pendingAsk.askId,
                    turnId: pendingAsk.turnId,
                    selectedOptions: selectedOptions,
                    text: text,
                  ),
                  onCancel: () => widget.controller.respondToAskUser(
                    action: 'cancel',
                    askId: pendingAsk.askId,
                    turnId: pendingAsk.turnId,
                  ),
                ),
              ),
            );
          },
        ),
        if (_sendError != null)
          Container(
            key: const Key('chat_float_send_error'),
            width: double.infinity,
            padding: const EdgeInsets.fromLTRB(12, 6, 12, 6),
            color: colors.dangerSoft,
            child: Text(
              _sendError!,
              style: TextStyle(fontSize: 11.5, color: colors.dangerInk),
            ),
          ),
        Padding(
          padding: const EdgeInsets.fromLTRB(12, 8, 10, 10),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              Expanded(
                child: TextField(
                  key: const Key('chat_float_composer_input'),
                  controller: _inputController,
                  focusNode: _inputFocusNode,
                  minLines: 1,
                  maxLines: 4,
                  textInputAction: TextInputAction.send,
                  onSubmitted: (_) => unawaited(_handleSend()),
                  onChanged: (value) =>
                      unawaited(widget.controller.saveDraft(value)),
                  style: TextStyle(
                    fontSize: 13.5,
                    color: colors.inkDeep,
                    height: 1.4,
                  ),
                  decoration: InputDecoration(
                    hintText: '顺手说一句…',
                    hintStyle: TextStyle(
                      fontSize: 13.5,
                      color: colors.inkFaint,
                    ),
                    isDense: true,
                    filled: true,
                    fillColor: colors.mineralCanvas.withValues(alpha: 0.68),
                    contentPadding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 9,
                    ),
                    border: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(14),
                      borderSide: BorderSide(
                        color: colors.hairline.withValues(alpha: 0.75),
                        width: 0.8,
                      ),
                    ),
                    enabledBorder: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(14),
                      borderSide: BorderSide(
                        color: colors.hairline.withValues(alpha: 0.75),
                        width: 0.8,
                      ),
                    ),
                    focusedBorder: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(14),
                      borderSide: BorderSide(
                        color: colors.accent.withValues(alpha: 0.7),
                        width: 1,
                      ),
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 6),
              IconButton(
                key: const Key('chat_float_send_btn'),
                tooltip: '发送',
                onPressed: _sending ? null : () => unawaited(_handleSend()),
                style: IconButton.styleFrom(
                  backgroundColor: colors.accent,
                  foregroundColor: Colors.white,
                  disabledBackgroundColor: colors.hairline,
                  minimumSize: const Size(34, 34),
                  padding: EdgeInsets.zero,
                ),
                icon: const Icon(PhosphorIconsLight.paperPlaneTilt, size: 16),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class _FloatMessageBubble extends StatelessWidget {
  const _FloatMessageBubble({
    required this.text,
    required this.isUser,
    this.isStreaming = false,
  });

  final String text;
  final bool isUser;
  final bool isStreaming;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Align(
      alignment: isUser ? Alignment.centerRight : Alignment.centerLeft,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 280),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 8),
          decoration: BoxDecoration(
            color: isUser
                ? colors.accent.withValues(alpha: colors.isDark ? 0.24 : 0.14)
                : colors.mineralCanvas.withValues(alpha: colors.isDark ? 0.82 : 0.92),
            borderRadius: BorderRadius.circular(14),
            border: Border.all(
              color: isUser
                  ? colors.accent.withValues(alpha: 0.28)
                  : colors.hairline.withValues(alpha: 0.7),
              width: 0.6,
            ),
          ),
          child: Text(
            isStreaming ? '$text ▍' : text,
            style: TextStyle(
              fontSize: 13,
              height: 1.48,
              color: colors.inkDeep,
            ),
          ),
        ),
      ),
    );
  }
}
