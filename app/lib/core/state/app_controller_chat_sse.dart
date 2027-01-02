part of 'app_controller.dart';

extension AppControllerChatSse on AppController {
  Future<UploadedMedia?> uploadImage({
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.uploadMedia(
      profile,
      bytes: bytes,
      filename: filename,
      mimeType: mimeType,
    );
  }

  Future<List<StickerView>> loadStickers() async {
    final profile = profileNotifier.value;
    if (profile == null) return const <StickerView>[];
    return _api.listStickers(profile);
  }

  Future<StickerView?> uploadSticker({
    required List<int> bytes,
    required String filename,
    required String mimeType,
    required String id,
    required String label,
    String pack = 'default',
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.uploadSticker(
      profile,
      bytes: bytes,
      filename: filename,
      mimeType: mimeType,
      id: id,
      label: label,
      pack: pack,
    );
  }

  Future<SendMessageResult?> sendMessage(
    String rawText, {
    List<String>? attachments,
    String? stickerId,
    VideoClipInfo? videoClip,
    VoiceClipInfo? voiceClip,
    bool urgent = false,
    bool doorNote = false,
  }) async {
    final profile = profileNotifier.value;
    final text = rawText.trim();
    final hasAttachments = attachments != null && attachments.isNotEmpty;
    final hasSticker = stickerId != null && stickerId.trim().isNotEmpty;
    final hasVideo = videoClip != null && (videoClip.frameHashes.isNotEmpty || videoClip.hasRawVideo);
    final hasVoice = voiceClip != null && voiceClip.mediaHash.isNotEmpty;
    if (profile == null ||
        (text.isEmpty && !hasAttachments && !hasSticker && !hasVideo && !hasVoice)) {
      return null;
    }

    turnErrorNotifier.value = null;
    turnFailureNotifier.value = null;
    turnSilenceNotifier.value = null;
    final clientMessageId = _generateClientMessageId();
    final res = await _api.sendMessage(
      profile,
      clientMessageId: clientMessageId,
      content: text,
      attachments: attachments,
      stickerId: hasSticker ? stickerId.trim() : null,
      videoClip: videoClip,
      voiceClip: voiceClip,
      urgent: urgent,
      doorNote: doorNote,
    );
    if (_disposed) return res;
    _upsertTimelineItem(res.message);
    if (res.deliveredAs == 'door_note') {
      doorNotifier.value = doorNotifier.value.copyWith(
        unreadDoorNotes: doorNotifier.value.unreadDoorNotes + 1,
      );
    } else if (res.deferredByDnd) {
      final name = identityNotifier.value.displayResidentName;
      turnErrorNotifier.value = '$name 当前处于自设勿扰时段，出勿扰后会看这条消息';
    }
    return res;
  }

  /// 失败轮次原地无痕重试（不重复插入用户消息）。
  Future<void> retryFailedTurn() async {
    final profile = profileNotifier.value;
    final failure = turnFailureNotifier.value;
    final turnId = failure?.turnId;
    if (profile == null || turnId == null || turnId.isEmpty || retryingTurnNotifier.value) {
      return;
    }
    retryingTurnNotifier.value = true;
    try {
      await _api.retryTurn(profile, turnId);
      if (!_disposed) {
        turnFailureNotifier.value = null;
        turnErrorNotifier.value = null;
      }
    } on ApiException catch (e) {
      if (!_disposed) {
        turnFailureNotifier.value = TurnFailureState(
          turnId: turnId,
          code: e.code,
          message: e.message,
          retryable: e.statusCode >= 500 || e.code == 'RATE_LIMITED',
        );
      }
    } catch (_) {
      if (!_disposed) {
        turnErrorNotifier.value = '重试失败，请检查网络连接';
      }
    } finally {
      if (!_disposed) {
        retryingTurnNotifier.value = false;
      }
    }
  }

  /// 手动触发「存记忆换段」：先同步完成旧段整理再切新 session_id。
  Future<WrapUpResult?> wrapUpMemorySession() async {
    final profile = profileNotifier.value;
    if (profile == null || wrappingUpNotifier.value) return null;
    _manualWrapUpInFlight = true;
    wrappingUpNotifier.value = true;
    try {
      final res = await _api.wrapUpSession(profile);
      if (_disposed) return res;
      final cur = contextUsageNotifier.value;
      contextUsageNotifier.value = ContextUsageInfo(
        usedTokens: 0,
        limitTokens: cur?.limitTokens ?? 150000,
        ratio: 0.0,
      );
      unawaited(refreshSnapshot());
      return res;
    } finally {
      _manualWrapUpInFlight = false;
      if (!_disposed) {
        wrappingUpNotifier.value = false;
      }
    }
  }

  Future<void> deleteMessage(String messageId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteMessage(profile, messageId);
    if (_disposed) return;
    final targetIdx = timelineNotifier.value.indexWhere((e) => e.id == messageId);
    if (targetIdx < 0) return;
    final target = timelineNotifier.value[targetIdx];
    timelineNotifier.value = List<TimelineItem>.unmodifiable(
      timelineNotifier.value.where(
        (e) =>
            e.id != messageId &&
            !(target.sessionId.isNotEmpty &&
                e.sessionId == target.sessionId &&
                e.seq >= target.seq),
      ),
    );
    unawaited(refreshSnapshot());
  }

  Future<void> retractMessage(String messageId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    final updated = await _api.retractMessage(profile, messageId);
    if (_disposed) return;
    if (updated.id.isNotEmpty) {
      _upsertTimelineItem(updated);
    }
  }

  /// 重新触发指定消息的附件摘要生成（失败点击提醒图标或主动重生成）。
  Future<void> retryAttachmentDigest(String messageId) async {
    final profile = profileNotifier.value;
    if (profile == null || messageId.isEmpty) return;
    _setLocalAttachmentDigestStatus(messageId, 'pending');
    try {
      await _api.retryAttachmentDigest(profile, messageId);
    } catch (_) {
      if (!_disposed) {
        _setLocalAttachmentDigestStatus(messageId, 'failed');
      }
    }
  }

  void _setLocalAttachmentDigestStatus(String messageId, String status) {
    var changed = false;
    final next = timelineNotifier.value.map((item) {
      if (item.id != messageId || item.attachmentDigestStatus == status) {
        return item;
      }
      changed = true;
      return item.copyWith(attachmentDigestStatus: status);
    }).toList(growable: false);
    if (changed) {
      timelineNotifier.value = List<TimelineItem>.unmodifiable(next);
    }
  }

  /// 重新触发指定消息的伴看当轮剧情摘要生成（失败点击提醒图标或主动重生成）。
  Future<void> retryCinemaDigest(String messageId) async {
    final profile = profileNotifier.value;
    if (profile == null || messageId.isEmpty) return;
    _setLocalCinemaDigestStatus(messageId, 'pending');
    try {
      await _api.retryAttachmentDigest(profile, messageId, kind: 'cinema');
    } catch (_) {
      if (!_disposed) {
        _setLocalCinemaDigestStatus(messageId, 'failed');
      }
    }
  }

  void _setLocalCinemaDigestStatus(String messageId, String status) {
    var changed = false;
    final next = timelineNotifier.value.map((item) {
      if (item.id != messageId || item.cinemaDigestStatus == status) {
        return item;
      }
      changed = true;
      return item.copyWith(cinemaDigestStatus: status);
    }).toList(growable: false);
    if (changed) {
      timelineNotifier.value = List<TimelineItem>.unmodifiable(next);
    }
  }

  Future<void> openShare(String shareId) async {
    final profile = profileNotifier.value;
    if (profile == null || shareId.isEmpty) return;
    try {
      final openedAt = await _api.openShare(profile, shareId);
      if (_disposed || openedAt == null) return;
      _markShareOpenedLocal(shareId, openedAt);
    } catch (_) {
      // 拆阅回执网络失败静默降级，不打断阅读
    }
  }

  Future<int?> openDoorNote(String messageId) async {
    final profile = profileNotifier.value;
    if (profile == null || messageId.isEmpty) return null;
    int? previousOpenedAt;
    for (final item in timelineNotifier.value) {
      if (item.id == messageId) {
        previousOpenedAt = item.openedAt;
        break;
      }
    }
    final localNow = DateTime.now().millisecondsSinceEpoch;
    _markDoorNoteOpenedLocal(messageId, localNow);
    try {
      final openedAt = await _api.openDoorNote(profile, messageId);
      if (_disposed) return openedAt;
      if (openedAt != null) {
        _markDoorNoteOpenedLocal(messageId, openedAt);
        return openedAt;
      }
      _restoreDoorNoteOpenedLocal(messageId, previousOpenedAt);
      return null;
    } catch (_) {
      // 网络失败时回滚本地乐观标记，便于下次点开重试补发回执
      if (!_disposed) {
        _restoreDoorNoteOpenedLocal(messageId, previousOpenedAt);
      }
      return null;
    }
  }

  Future<void> updateUserStatus({
    String? moodText,
    bool clearMood = false,
    bool? undisturbed,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    final next = await _api.updateUserStatus(
      profile,
      moodText: moodText,
      clearMood: clearMood,
      undisturbed: undisturbed,
    );
    if (!_disposed) {
      userStatusNotifier.value = next;
    }
  }

  Future<void> editMessage(String messageId, String newContent) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    final updated = await _api.editMessage(profile, messageId, newContent);
    if (_disposed) return;
    if (updated.id.isNotEmpty) {
      _replaceGroupAndUpsertTimelineItem(updated);
    }
    await refreshSnapshot();
  }

  Future<void> rerollMessage(String messageId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.rerollMessage(profile, messageId);
  }

  Future<void> switchMessageVersion(String messageId, int version) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    final activated = await _api.switchMessageVersion(profile, messageId, version);
    if (_disposed) return;
    if (activated.id.isNotEmpty) {
      _replaceGroupAndUpsertTimelineItem(activated);
    }
    unawaited(refreshSnapshot());
  }

  void stageComposerQuote(String text) {
    final trimmed = text.trim();
    if (trimmed.isEmpty) return;
    pendingComposerQuoteNotifier.value = trimmed;
  }

  String? takeComposerQuote() {
    final v = pendingComposerQuoteNotifier.value;
    pendingComposerQuoteNotifier.value = null;
    return v;
  }

  void stageComposerAttachment({
    required String mediaHash,
    required String filename,
    String? draftText,
  }) {
    final hash = mediaHash.trim();
    if (hash.isEmpty) return;
    pendingComposerAttachmentNotifier.value = (
      mediaHash: hash,
      filename: filename.trim().isEmpty ? 'window.jpg' : filename.trim(),
      draftText: draftText?.trim(),
    );
  }

  ({String mediaHash, String filename, String? draftText})? takeComposerAttachment() {
    final v = pendingComposerAttachmentNotifier.value;
    pendingComposerAttachmentNotifier.value = null;
    return v;
  }

  Future<void> respondToApproval({
    required String decision,
    String scope = 'once',
  }) async {
    final profile = profileNotifier.value;
    final pending = pendingApprovalNotifier.value;
    if (profile == null || pending == null) return;
    pendingApprovalNotifier.value = null;
    try {
      await _api.resolveToolApproval(
        profile,
        turnId: pending.turnId,
        approvalId: pending.approvalId,
        decision: decision,
        scope: scope,
      );
    } on ApiException catch (e) {
      if (e.code != 'APPROVAL_ALREADY_RESOLVED' && !_disposed) {
        turnErrorNotifier.value = e.message;
      }
    } catch (_) {
      if (!_disposed) {
        turnErrorNotifier.value = '审批提交失败，请检查网络连接';
      }
    }
  }

  Future<bool> respondToAskUser({
    required String action,
    String? askId,
    String? turnId,
    List<String>? selectedOptions,
    String? text,
    String? reason,
  }) async {
    final profile = profileNotifier.value;
    final pending = pendingAskUserNotifier.value;
    if (profile == null || pending == null) return false;
    if ((askId != null && pending.askId != askId) ||
        (turnId != null && pending.turnId != turnId)) {
      return false;
    }
    try {
      await _api.resolveAskUser(
        profile,
        turnId: pending.turnId,
        askId: pending.askId,
        action: action,
        selectedOptions: selectedOptions,
        text: text,
        reason: reason,
      );
      if (!_disposed && pendingAskUserNotifier.value?.askId == pending.askId) {
        _askUserEpoch += 1;
        pendingAskUserNotifier.value = null;
      }
      return true;
    } on ApiException catch (e) {
      if (e.code == 'ASK_USER_ALREADY_RESOLVED') {
        if (!_disposed && pendingAskUserNotifier.value?.askId == pending.askId) {
          _askUserEpoch += 1;
          pendingAskUserNotifier.value = null;
        }
        return true;
      }
      if (!_disposed) {
        turnErrorNotifier.value = e.message;
      }
      return false;
    } catch (_) {
      if (!_disposed) {
        turnErrorNotifier.value = '回复提交失败，请检查网络连接';
      }
      return false;
    }
  }

  Future<void> abortActiveTurn() async {
    final profile = profileNotifier.value;
    final active = activeTurnNotifier.value;
    if (profile == null || active == null) return;
    activeTurnNotifier.value = null;
    try {
      await _api.abortTurn(profile, active.turnId);
    } catch (_) {
      // 容错忽略网络异常
    }
    unawaited(refreshSnapshot());
  }

  void _startSse(ConnectionProfile profile, {bool foreground = true}) {
    unawaited(_sseSub?.cancel());
    _sseSub = null;
    final gen = ++_sseGeneration;
    _sseSub = _api
        .openEventStream(
          profile,
          foreground: foreground,
          lastEventId: _lastStreamSeq,
        )
        .listen(
      (frame) {
        if (_disposed || gen != _sseGeneration) return;
        _handleSseFrame(frame);
      },
      onError: (Object err) {
        if (_disposed || _isPaused || gen != _sseGeneration || err is CanceledException) {
          return;
        }
        diagnosticsBuffer.record(
          level: 'warn',
          category: 'sse',
          event: 'sse.error',
          msg: '实时流连接中断（${err.runtimeType}）',
          statusCode: err is ApiException ? err.statusCode : null,
          meta: <String, dynamic>{
            if (err is ApiException) 'code': err.code,
          },
        );
        _scheduleReconnect();
      },
      onDone: () {
        if (_disposed || _isPaused || gen != _sseGeneration) return;
        diagnosticsBuffer.record(
          level: 'info',
          category: 'sse',
          event: 'sse.closed',
          msg: '实时流被服务端关闭，准备重连',
        );
        _scheduleReconnect();
      },
    );
  }

  ActiveTurnState? _ensureActiveTurn(String? turnId) {
    final current = activeTurnNotifier.value;
    if (current != null) return current;
    if (turnId == null || turnId.isEmpty) return null;
    final alreadyPersisted = timelineNotifier.value.any(
      (e) => e.isAssistant && e.turnId == turnId,
    );
    if (alreadyPersisted) return null;
    final recovered = ActiveTurnState(turnId: turnId, mode: 'chat');
    activeTurnNotifier.value = recovered;
    return recovered;
  }

  void _handleSseFrame(SseEventFrame frame) {
    if (_disposed) return;
    if (connectionNotifier.value != ConnectionPhase.connected) {
      _reconnectAttempt = 0;
      _offlineHintTimer?.cancel();
      _offlineHintTimer = null;
      showReconnectingHintNotifier.value = false;
      connectionNotifier.value = ConnectionPhase.connected;
    }
    if (frame.id != null && frame.id!.isNotEmpty) {
      if (frame.event != 'ping' && frame.event != 'sync.reset') {
        final incomingId = int.tryParse(frame.id!);
        final lastId = _lastStreamSeq != null ? int.tryParse(_lastStreamSeq!) : null;
        if (incomingId != null && lastId != null && incomingId <= lastId) {
          return;
        }
      }
      _lastStreamSeq = frame.id;
    }
    switch (frame.event) {
      case 'ping':
        return;
      case 'message.created':
        final rawMsg = frame.data['message'];
        if (rawMsg is Map<String, dynamic>) {
          final item = TimelineItem.fromJson(rawMsg);
          _recordTurnMotionFromItem(item);
          _upsertTimelineItem(item);
          if (item.isSilentWake) {
            turnSilenceNotifier.value = null;
          }
          if (item.isAssistant &&
              item.turnId != null &&
              activeTurnNotifier.value?.turnId == item.turnId) {
            activeTurnNotifier.value = null;
          }
          final readerOverlay = readerOverlayNotifier.value;
          final awayFromChat = activeRoomSpaceNotifier.value != 'chat' ||
              (readerOverlay.active && !readerOverlay.wideSidePanelOpen);
          if (item.isAssistant &&
              !item.isSilence &&
              !item.isMemoryTask &&
              !item.isShareOpened &&
              !item.isHubNoteOpened &&
              !item.isHubNoteAdded &&
              !item.isDoorNoteOpened &&
              !item.isCinemaRelay &&
              !item.retracted &&
              awayFromChat &&
              !floatChatExpandedNotifier.value) {
            floatChatUnreadCountNotifier.value += 1;
          }
          _maybeNotifyMessageInBackground(item);
        }
        return;
      case 'message.updated':
        final action = frame.data['action'] as String?;
        if (action == 'delete') {
          final deletedId = frame.data['deletedId'] as String?;
          if (deletedId != null) {
            timelineNotifier.value = List<TimelineItem>.unmodifiable(
              timelineNotifier.value.where((e) => e.id != deletedId),
            );
          }
        } else {
          final rawMsg = frame.data['message'];
          if (rawMsg is Map<String, dynamic>) {
            _replaceGroupAndUpsertTimelineItem(TimelineItem.fromJson(rawMsg));
          }
        }
        return;
      case 'door.updated':
        final prevDoorState = doorNotifier.value.state;
        final nextState = DoorState.fromWire(frame.data['state'] as String?);
        final rawUnread = frame.data['unreadDoorNotes'];
        final nextUnread = rawUnread is num
            ? rawUnread.toInt()
            : (nextState == DoorState.open
                ? 0
                : doorNotifier.value.unreadDoorNotes);
        final nextNote = frame.data['note'] as String?;
        if (nextState != prevDoorState) {
          _maybeNotifyDoorInBackground(nextState, nextNote);
        }
        doorNotifier.value = doorNotifier.value.copyWith(
          state: nextState,
          note: frame.data['note'] as String?,
          clearNote: frame.data['note'] == null,
          updatedAt: (frame.data['updatedAt'] as num?)?.toInt() ??
              doorNotifier.value.updatedAt,
          unreadDoorNotes: nextUnread,
          coolingOffStartedAt:
              (frame.data['coolingOffStartedAt'] as num?)?.toInt(),
          clearCoolingOffStartedAt: nextState != DoorState.coolingOff,
          departedAt: (frame.data['departedAt'] as num?)?.toInt(),
          farewell: frame.data['farewell'] as String?,
          residentDndActive: frame.data['residentDndActive'] is bool
              ? frame.data['residentDndActive'] as bool
              : null,
        );
        return;
      case 'identity.updated':
        identityNotifier.value = IdentityInfo.fromJson(frame.data);
        return;
      case 'avatars.updated':
        final userUrl = frame.data['userUrl'] as String?;
        final residentUrl = frame.data['residentUrl'] as String?;
        final current = settingsNotifier.value ?? const SettingsSnapshot();
        settingsNotifier.value = current.copyWith(
          userAvatarUrl: userUrl,
          residentAvatarUrl: residentUrl,
        );
        return;
      case 'user_status.updated':
        userStatusNotifier.value = UserStatus.fromJson(frame.data);
        return;
      case 'resident_status.updated':
        residentStatusNotifier.value = ResidentStatus.fromJson(frame.data);
        return;
      case 'memory_mcp.updated':
        final mcpEnabled = frame.data['enabled'] == true;
        _memoryMcpRev += 1;
        memoryMcpActiveNotifier.value = mcpEnabled;
        if (settingsNotifier.value != null) {
          unawaited(loadSettings(syncMemoryMcp: false));
        }
        if (!mcpEnabled) {
          unawaited(refreshSnapshot());
        }
        return;
      case 'share.opened':
        final shareId = frame.data['shareId'] as String?;
        final openedAt = (frame.data['openedAt'] as num?)?.toInt();
        if (shareId != null && shareId.isNotEmpty && openedAt != null) {
          _markShareOpenedLocal(shareId, openedAt);
        }
        return;
      case 'door_note.opened':
        final noteId = frame.data['id'] as String?;
        final openedAt = (frame.data['openedAt'] as num?)?.toInt();
        if (noteId != null && noteId.isNotEmpty && openedAt != null) {
          _markDoorNoteOpenedLocal(noteId, openedAt);
        }
        return;
      case 'door_notes.read':
        final upToId = frame.data['upToId'] as String?;
        if (upToId != null && upToId.isNotEmpty) {
          _markDoorNotesReadLocal(upToId);
        }
        return;
      case 'turn.start':
        final turnId = frame.data['turnId'] as String? ?? '';
        final mode = frame.data['mode'] as String? ?? 'chat';
        if (turnId.isNotEmpty &&
            timelineNotifier.value.any(
              (e) => e.isAssistant && e.turnId == turnId,
            )) {
          return;
        }
        turnErrorNotifier.value = null;
        turnFailureNotifier.value = null;
        turnSilenceNotifier.value = null;
        final existingActive = activeTurnNotifier.value;
        if (existingActive != null && existingActive.turnId == turnId) {
          activeTurnNotifier.value = existingActive.copyWith(mode: mode);
        } else {
          activeTurnNotifier.value = ActiveTurnState(turnId: turnId, mode: mode);
        }
        return;
      case 'turn.thinking':
        final delta = frame.data['delta'] as String? ?? '';
        if (delta.isNotEmpty) {
          final current = _ensureActiveTurn(frame.data['turnId'] as String?);
          if (current != null) {
            final rawStep = (frame.data['step'] as num?)?.toInt();
            final steps = List<TurnJournalStep>.from(current.journalSteps);
            final targetStep = rawStep ??
                (steps.isEmpty
                    ? 0
                    : (steps.last.progressTools.isNotEmpty
                        ? steps.last.step + 1
                        : steps.last.step));
            final idx = steps.indexWhere((s) => s.step == targetStep);
            if (idx >= 0) {
              steps[idx] = steps[idx].copyWith(
                thinking: steps[idx].thinking + delta,
              );
            } else {
              steps.add(TurnJournalStep(step: targetStep, thinking: delta));
            }
            final sep = (current.thinking.isNotEmpty &&
                    idx < 0 &&
                    !current.thinking.endsWith('\n\n'))
                ? '\n\n'
                : '';
            activeTurnNotifier.value = current.copyWith(
              thinking: '${current.thinking}$sep$delta',
              journalSteps: List<TurnJournalStep>.unmodifiable(steps),
            );
          }
        }
        return;
      case 'turn.tool':
        final current = _ensureActiveTurn(frame.data['turnId'] as String?);
        if (current != null) {
          final tool = ToolProgressItem.fromJson(frame.data);
          final nextTools = List<ToolProgressItem>.from(current.tools);
          final idx = nextTools.indexWhere(
            (t) => t.callId.isNotEmpty && t.callId == tool.callId,
          );
          if (idx >= 0) {
            nextTools[idx] = tool;
          } else {
            nextTools.add(tool);
          }
          final steps = List<TurnJournalStep>.from(current.journalSteps);
          if (!tool.isScreen && !tool.isAudio) {
            final targetStep = tool.step ?? (steps.isEmpty ? 0 : steps.last.step);
            final sIdx = steps.indexWhere((s) => s.step == targetStep);
            if (sIdx >= 0) {
              final stTools = List<ToolProgressItem>.from(steps[sIdx].progressTools);
              final tIdx = stTools.indexWhere(
                (t) => t.callId.isNotEmpty && t.callId == tool.callId,
              );
              if (tIdx >= 0) {
                stTools[tIdx] = tool;
              } else {
                stTools.add(tool);
              }
              steps[sIdx] = steps[sIdx].copyWith(
                progressTools: List<ToolProgressItem>.unmodifiable(stTools),
              );
            } else {
              steps.add(
                TurnJournalStep(
                  step: targetStep,
                  progressTools: <ToolProgressItem>[tool],
                ),
              );
            }
          }
          activeTurnNotifier.value = current.copyWith(
            tools: nextTools,
            journalSteps: List<TurnJournalStep>.unmodifiable(steps),
          );
        }
        return;
      case 'turn.text':
        final delta = frame.data['delta'] as String? ?? '';
        if (delta.isNotEmpty) {
          final current = _ensureActiveTurn(frame.data['turnId'] as String?);
          if (current != null) {
            final nextBlocks = List<MessageBlock>.from(current.blocks);
            if (nextBlocks.isNotEmpty && nextBlocks.last.isText) {
              nextBlocks[nextBlocks.length - 1] = MessageBlock.text(
                nextBlocks.last.text + delta,
              );
            } else {
              nextBlocks.add(MessageBlock.text(delta));
            }
            activeTurnNotifier.value = current.copyWith(
              text: current.text + delta,
              blocks: List<MessageBlock>.unmodifiable(nextBlocks),
            );
          }
        }
        return;
      case 'turn.expression':
        final payload = ExpressionPayload.fromJson(frame.data);
        expressionNotifier.value = payload;
        final current = _ensureActiveTurn(frame.data['turnId'] as String?);
        final exprTurnId =
            (frame.data['turnId'] as String?) ?? current?.turnId;
        if (payload.motion != null &&
            payload.motion!.isNotEmpty &&
            exprTurnId != null &&
            exprTurnId.isNotEmpty) {
          _liveTurnMotions[exprTurnId] = payload.motion!;
        }
        if (current != null) {
          final nextExprs = List<ExpressionPayload>.unmodifiable(
            <ExpressionPayload>[...current.expressions, payload],
          );
          var nextBlocks = current.blocks;
          if (payload.sticker != null) {
            nextBlocks = List<MessageBlock>.unmodifiable(
              <MessageBlock>[...nextBlocks, MessageBlock.sticker(payload.sticker!)],
            );
          }
          if (payload.image != null) {
            nextBlocks = List<MessageBlock>.unmodifiable(
              <MessageBlock>[...nextBlocks, MessageBlock.image(payload.image!)],
            );
          }
          activeTurnNotifier.value = current.copyWith(
            latestExpression: payload,
            expressions: nextExprs,
            blocks: nextBlocks,
          );
        }
        return;
      case 'turn.error':
        final errTurnId = frame.data['turnId'] as String?;
        final errCode = frame.data['code'] as String? ?? 'PROVIDER_ERROR';
        final errMsg =
            frame.data['message'] as String? ?? '生成遇到了一点问题，请稍后重试';
        final retryable = frame.data['retryable'] != false;
        if (errTurnId != null && errTurnId.isNotEmpty) {
          turnFailureNotifier.value = TurnFailureState(
            turnId: errTurnId,
            code: errCode,
            message: errMsg,
            retryable: retryable,
          );
          turnErrorNotifier.value = null;
        } else {
          turnErrorNotifier.value = errMsg;
        }
        _askUserEpoch += 1;
        pendingAskUserNotifier.value = null;
        activeTurnNotifier.value = null;
        return;
      case 'turn.silence':
        final silenceTurnId = frame.data['turnId'] as String? ?? 'silence';
        activeTurnNotifier.value = null;
        final alreadyPersistedSilent = timelineNotifier.value.any(
          (e) => e.isSilentWake && e.turnId == silenceTurnId,
        );
        if (!alreadyPersistedSilent) {
          turnSilenceNotifier.value = TurnSilenceNotice(
            turnId: silenceTurnId,
            ownTime: frame.data['ownTime'] == true,
            createdAt: DateTime.now().millisecondsSinceEpoch,
          );
        }
        return;
      case 'turn.model_switched':
        final nextModel = frame.data['model'] as String?;
        if (nextModel != null && nextModel.isNotEmpty) {
          pendingModelSwitchNotifier.value = nextModel;
        }
        return;
      case 'turn.approval_required':
        final approval = PendingToolApproval.fromJson(frame.data);
        pendingApprovalNotifier.value = approval;
        _maybeNotifyApprovalInBackground(approval);
        return;
      case 'turn.approval_resolved':
        final resolvedId = frame.data['approvalId'] as String?;
        if (pendingApprovalNotifier.value?.approvalId == resolvedId) {
          pendingApprovalNotifier.value = null;
        }
        return;
      case 'turn.ask_user_required':
        final ask = PendingAskUser.fromJson(frame.data);
        _askUserEpoch += 1;
        pendingAskUserNotifier.value = ask;
        _maybeNotifyAskUserInBackground(ask);
        return;
      case 'turn.ask_user_resolved':
        final resolvedAskId = frame.data['askId'] as String?;
        if (pendingAskUserNotifier.value?.askId == resolvedAskId) {
          _askUserEpoch += 1;
          pendingAskUserNotifier.value = null;
        }
        return;
      case 'turn.tidy':
        final tidyPhase = frame.data['phase'] as String? ?? '';
        if (tidyPhase == 'started') {
          wrappingUpNotifier.value = true;
        } else {
          if (!_manualWrapUpInFlight) {
            wrappingUpNotifier.value = false;
          }
          if (tidyPhase == 'error') {
            final msg = frame.data['message'] as String?;
            if (msg != null && msg.isNotEmpty) {
              turnErrorNotifier.value = msg;
            }
          }
        }
        return;
      case 'turn.rollover':
        final phase = frame.data['phase'] as String? ?? '';
        if (phase == 'wrapping') {
          wrappingUpNotifier.value = true;
        } else {
          if (!_manualWrapUpInFlight) {
            wrappingUpNotifier.value = false;
          }
          final newSessionId = frame.data['newSessionId'] as String?;
          if (phase == 'done' && newSessionId != null && newSessionId.isNotEmpty) {
            activeSessionIdNotifier.value = newSessionId;
          }
          final rawUsage = frame.data['contextUsage'];
          if (rawUsage is Map<String, dynamic>) {
            contextUsageNotifier.value = ContextUsageInfo.fromJson(rawUsage);
          }
          if (phase == 'error') {
            final msg = frame.data['message'] as String?;
            if (msg != null && msg.isNotEmpty) {
              turnErrorNotifier.value = msg;
            }
          }
        }
        return;
      case 'turn.done':
        final rawUsage = frame.data['contextUsage'];
        if (rawUsage is Map<String, dynamic>) {
          contextUsageNotifier.value = ContextUsageInfo.fromJson(rawUsage);
        }
        turnFailureNotifier.value = null;
        pendingModelSwitchNotifier.value = null;
        pendingApprovalNotifier.value = null;
        _askUserEpoch += 1;
        pendingAskUserNotifier.value = null;
        activeTurnNotifier.value = null;
        // 补齐最新落盘的助手消息与门状态（确保 recallCount 与持久化 ID 精确一致）
        unawaited(refreshSnapshot());
        return;
      case 'activity.updated':
        final rawSession = frame.data['session'];
        if (rawSession is Map<String, dynamic>) {
          final parsed = ActivitySessionView.fromJson(rawSession);
          activeActivityNotifier.value = parsed.isEnded ? null : parsed;
          if (parsed.isEnded) {
            cinemaCharactersNotifier.value = const <CinemaCharacterItem>[];
            cinemaProposalsNotifier.value = const <CinemaCharacterProposal>[];
            cinemaProposalsLoadedNotifier.value = true;
            pendingCinemaAudioNotifier.value = null;
          } else if (parsed.slug == 'cinema') {
            cinemaProposalsLoadedNotifier.value = false;
            unawaited(refreshCinemaBridgeStatus());
            unawaited(refreshCinemaCharacters());
          }
        } else {
          activeActivityNotifier.value = null;
          cinemaCharactersNotifier.value = const <CinemaCharacterItem>[];
          cinemaProposalsNotifier.value = const <CinemaCharacterProposal>[];
          cinemaProposalsLoadedNotifier.value = true;
          pendingCinemaAudioNotifier.value = null;
        }
        return;
      case 'cinema.proposals.updated':
        final rawProposals = frame.data['proposals'];
        if (rawProposals is List<dynamic>) {
          cinemaProposalsNotifier.value = rawProposals
              .whereType<Map<String, dynamic>>()
              .map(CinemaCharacterProposal.fromJson)
              .where((p) => p.id.isNotEmpty)
              .toList(growable: false);
          cinemaProposalsLoadedNotifier.value = true;
        }
        return;
      case 'music.updated':
        final rawMusicState = frame.data['state'];
        if (rawMusicState is Map<String, dynamic>) {
          unawaited(
            musicController.handleSseState(
              MusicPlaybackStateView.fromJson(rawMusicState),
              queueOnly: frame.data['queueOnly'] == true,
            ),
          );
        }
        return;
      case 'music.resident_updated':
        final rawPlayback = frame.data['playback'];
        if (rawPlayback is Map<String, dynamic>) {
          musicController.handleSseResidentState(
            ResidentPlaybackStateView.fromJson(rawPlayback),
          );
        }
        return;
      case 'music.handover':
        final rawHandover = frame.data['handover'];
        if (rawHandover is Map<String, dynamic>) {
          final parsed = MusicHandoverView.fromJson(rawHandover);
          final action = frame.data['action'] as String?;
          final showBanner =
              action == 'created' &&
              parsed.isPending &&
              activeRoomSpaceNotifier.value != 'turntable';
          musicController.handleSseHandover(
            handover: parsed,
            showBanner: showBanner,
          );
        }
        unawaited(refreshSpaceUnseen());
        return;
      case 'hub.updated':
        hubRevisionNotifier.value = hubRevisionNotifier.value + 1;
        unawaited(refreshSpaceUnseen());
        final rawNoteEvent = frame.data['noteEvent'];
        if (rawNoteEvent is Map<String, dynamic>) {
          _maybeNotifyHubNoteInBackground(rawNoteEvent);
        }
        return;
      case 'desk.updated':
      case 'turn.desk_card':
        deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
        unawaited(refreshSpaceUnseen());
        return;
      case 'turn.music_handover':
        final rawCard = frame.data['card'];
        if (rawCard is Map<String, dynamic>) {
          final parsed = MusicHandoverView.fromJson(rawCard);
          final showBanner =
              parsed.isQueueNext && activeRoomSpaceNotifier.value != 'turntable';
          musicController.handleSseHandover(
            handover: parsed,
            showBanner: showBanner,
          );
        }
        unawaited(refreshSpaceUnseen());
        return;
      case 'turn.drawer_request':
        final rawCard = frame.data['card'];
        if (rawCard is Map<String, dynamic>) {
          final parsed = DrawerAccessRequestItem.fromJson(rawCard);
          if (parsed.id.isNotEmpty) {
            _updateDrawerRequestInTimeline(parsed);
          }
        }
        // drawer.request.updated 已紧随此前触发 revision 与徽标计数刷新，此处不再重复拉取
        return;
      case 'turn.schedule_card':
        unawaited(loadSettings(syncMemoryMcp: false));
        return;
      case 'turn.cinema_proposal':
        final rawCard = frame.data['card'];
        if (rawCard is Map<String, dynamic>) {
          final parsed = CinemaCharacterProposal.fromJson(rawCard);
          if (parsed.id.isNotEmpty) {
            final next = List<CinemaCharacterProposal>.from(
              cinemaProposalsNotifier.value,
            );
            final idx = next.indexWhere((p) => p.id == parsed.id);
            if (idx >= 0) {
              next[idx] = parsed;
            } else {
              next.add(parsed);
            }
            cinemaProposalsNotifier.value =
                List<CinemaCharacterProposal>.unmodifiable(next);
          }
        }
        return;
      case 'turn.watch_invite':
        // 卡片随 message.created 落库呈现；此处预留流式事件消费，避免触发未处理日志
        return;
      case 'drawer.updated':
        drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
        return;
      case 'drawer.request.updated':
        final rawRequest = frame.data['request'];
        if (rawRequest is Map<String, dynamic>) {
          final parsed = DrawerAccessRequestItem.fromJson(rawRequest);
          if (parsed.id.isNotEmpty) {
            _updateDrawerRequestInTimeline(parsed);
          }
        }
        drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
        unawaited(refreshDrawerRequestCount());
        return;
      case 'webcam_window.updated':
        // 先置未读再递增 revision，确保前台可见的 WindowPage 在监听回调里能同步销掉红点
        final rawWindow = frame.data['window'];
        if (rawWindow is Map && rawWindow['openedBy'] == 'resident') {
          webcamWindowUnseenNotifier.value = true;
        }
        webcamWindowRevisionNotifier.value =
            webcamWindowRevisionNotifier.value + 1;
        return;
      case 'sync.reset':
        final reason = (frame.data['reason'] as String?)?.trim() ?? 'unknown';
        diagnosticsBuffer.record(
          level: 'warn',
          category: 'sse',
          event: 'sse.sync_reset',
          msg: '实时流触发 sync.reset（原因：$reason）',
          meta: <String, dynamic>{'reason': reason},
        );
        final latestSeq = frame.data['latestStreamSeq'];
        if (latestSeq != null) {
          _lastStreamSeq = '$latestSeq';
        } else {
          _lastStreamSeq = null;
        }
        unawaited(refreshSnapshot());
        unawaited(musicController.refreshHandovers());
        unawaited(musicController.refreshResidentState());
        return;
    }
  }

  void _replaceGroupAndUpsertTimelineItem(TimelineItem item) {
    if (item.id.isEmpty) return;
    if (item.groupId != null) {
      final list = List<TimelineItem>.from(timelineNotifier.value);
      list.removeWhere(
        (e) => e.groupId == item.groupId && e.role == item.role && e.id != item.id,
      );
      timelineNotifier.value = List<TimelineItem>.unmodifiable(list);
    }
    _upsertTimelineItem(item);
  }

  void _recordTurnMotionFromItem(TimelineItem item) {
    final tid = item.turnId;
    if (!item.isAssistant || tid == null || tid.isEmpty) return;
    if (_consumedMotionTurnIds.contains(tid) || _liveTurnMotions.containsKey(tid)) {
      return;
    }
    for (var i = item.expressions.length - 1; i >= 0; i--) {
      final motion = item.expressions[i].motion;
      if (motion != null && motion.isNotEmpty) {
        _liveTurnMotions[tid] = motion;
        return;
      }
    }
  }

  void _upsertTimelineItem(TimelineItem item) {
    if (item.id.isEmpty) return;
    if (item.seq > _highestSeqSeen) {
      _highestSeqSeen = item.seq;
    }
    final list = List<TimelineItem>.from(timelineNotifier.value);
    final idx = list.indexWhere((e) => e.id == item.id);
    if (idx >= 0) {
      final seqChanged = list[idx].seq != item.seq;
      list[idx] = item;
      if (seqChanged) {
        list.sort((a, b) => a.seq.compareTo(b.seq));
      }
    } else {
      list.add(item);
      list.sort((a, b) => a.seq.compareTo(b.seq));
    }
    timelineNotifier.value = List<TimelineItem>.unmodifiable(list);
  }

  void _markShareOpenedLocal(String shareId, int openedAt) {
    var changed = false;
    final next = timelineNotifier.value.map((item) {
      if (item.shares.isEmpty) return item;
      final hasTarget = item.shares.any((s) => s.id == shareId && s.openedAt == null);
      if (!hasTarget) return item;
      changed = true;
      return item.copyWith(
        shares: item.shares
            .map((s) => s.id == shareId ? s.copyWith(openedAt: openedAt) : s)
            .toList(growable: false),
      );
    }).toList(growable: false);
    if (changed) {
      timelineNotifier.value = List<TimelineItem>.unmodifiable(next);
    }
  }

  void _updateDrawerRequestInTimeline(DrawerAccessRequestItem updated) {
    var changed = false;
    final next = timelineNotifier.value.map((item) {
      if (item.drawerRequests.isEmpty) return item;
      final hasTarget = item.drawerRequests.any((r) => r.id == updated.id);
      if (!hasTarget) return item;
      changed = true;
      return item.copyWith(
        drawerRequests: item.drawerRequests
            .map((r) => r.id == updated.id ? updated : r)
            .toList(growable: false),
      );
    }).toList(growable: false);
    if (changed) {
      timelineNotifier.value = List<TimelineItem>.unmodifiable(next);
    }
  }

  void _markDoorNoteOpenedLocal(String messageId, int openedAt) {
    var changed = false;
    final next = timelineNotifier.value.map((item) {
      if (item.id != messageId || item.openedAt == openedAt) return item;
      changed = true;
      return item.copyWith(openedAt: openedAt);
    }).toList(growable: false);
    if (changed) {
      timelineNotifier.value = List<TimelineItem>.unmodifiable(next);
    }
  }

  void _restoreDoorNoteOpenedLocal(String messageId, int? previousOpenedAt) {
    var changed = false;
    final next = timelineNotifier.value.map((item) {
      if (item.id != messageId || item.openedAt == previousOpenedAt) return item;
      changed = true;
      return previousOpenedAt == null
          ? item.copyWith(clearOpenedAt: true)
          : item.copyWith(openedAt: previousOpenedAt);
    }).toList(growable: false);
    if (changed) {
      timelineNotifier.value = List<TimelineItem>.unmodifiable(next);
    }
  }

  void _markDoorNotesReadLocal(String upToId) {
    var changed = false;
    final next = timelineNotifier.value.map((item) {
      if (!item.isUser || !item.isDoorNote || item.readByResident) return item;
      if (item.id.compareTo(upToId) > 0) return item;
      changed = true;
      return item.copyWith(readByResident: true);
    }).toList(growable: false);
    if (changed) {
      timelineNotifier.value = List<TimelineItem>.unmodifiable(next);
    }
  }

  void _maybeNotifyHubNoteInBackground(Map<String, dynamic> data) {
    if (userStatusNotifier.value.undisturbed) return;
    final noteId = (data['noteId'] as String? ?? '').trim();
    if (noteId.isEmpty) return;
    final itemTitle = (data['itemTitle'] as String? ?? '').trim();
    final itemKind = (data['itemKind'] as String? ?? '').trim();
    final kindLabel = switch (itemKind) {
      'book' => '书房批注',
      'screen' => '影院批注',
      'music' => '唱片批注',
      _ => '架上批注',
    };
    final anchorLabel = (data['anchorLabel'] as String? ?? '').trim();
    final isReplyToUser = data['isReplyToUser'] == true;
    final lockedForUser = data['lockedForUser'] == true;
    final rawExcerpt = (data['bodyExcerpt'] as String? ?? '')
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();
    final residentName = identityNotifier.value.displayResidentName;
    final title = itemTitle.isNotEmpty
        ? '$residentName · 《$itemTitle》'
        : '$residentName · $kindLabel';
    final String body;
    if (lockedForUser) {
      final loc = anchorLabel.isNotEmpty ? anchorLabel : '后面进度';
      body = isReplyToUser
          ? '回复了你在$loc的批注（防剧透已折叠）'
          : '在$loc留了一条防剧透批注';
    } else {
      final prefix = isReplyToUser
          ? (anchorLabel.isNotEmpty ? '回复了你在$anchorLabel的批注：' : '回复了你的批注：')
          : (anchorLabel.isNotEmpty ? '在$anchorLabel留了批注：' : '留了一条新批注：');
      final excerptRunes = rawExcerpt.runes;
      final excerpt = rawExcerpt.isNotEmpty
          ? (excerptRunes.length > 72
              ? '${String.fromCharCodes(excerptRunes.take(72))}…'
              : rawExcerpt)
          : '（点击查看）';
      body = '$prefix$excerpt';
    }
    _dispatchBackgroundLocalNotification(
      id: 'hub_note_$noteId',
      title: title,
      body: body,
    );
  }

  void _maybeNotifyMessageInBackground(TimelineItem item) {
    if (!item.isAssistant ||
        item.isDoorNote ||
        item.isSilence ||
        item.isMemoryTask ||
        item.isShareOpened ||
        item.isHubNoteOpened ||
        item.isHubNoteAdded ||
        item.retracted) {
      return;
    }
    if (userStatusNotifier.value.undisturbed && !item.urgent) return;
    final raw = item.content.replaceAll(RegExp(r'\s+'), ' ').trim();
    final hasInlineImage = item.blocks.any((b) => b.isImage);
    final body = raw.isNotEmpty
        ? (raw.length > 80 ? '${raw.substring(0, 80)}…' : raw)
        : (item.voiceClip != null
            ? '[发来一条语音]'
            : (item.sticker != null
                ? '[贴纸：${item.sticker!.label}]'
                : (hasInlineImage || item.attachments.isNotEmpty
                    ? '[发来一张图片]'
                    : '发来一条新消息')));
    _dispatchBackgroundLocalNotification(
      id: 'msg_${item.id}',
      title: item.urgent
          ? '${identityNotifier.value.displayResidentName} · 紧急消息'
          : identityNotifier.value.displayResidentName,
      body: body,
    );
  }

  void _maybeNotifyDoorInBackground(DoorState nextState, String? note) {
    if (userStatusNotifier.value.undisturbed) return;
    final trimmed = note?.trim() ?? '';
    final body = switch (nextState) {
      DoorState.open => trimmed.isNotEmpty ? '门打开了：$trimmed' : '门打开了',
      DoorState.closed => trimmed.isNotEmpty ? '门关上了：$trimmed' : '门关上了',
      DoorState.quiet => trimmed.isNotEmpty ? '安静一会儿：$trimmed' : '安静一会儿',
      DoorState.coolingOff => '暂时静一静',
      DoorState.departed => '已经离开',
    };
    _dispatchBackgroundLocalNotification(
      id: 'door_${nextState.name}_${DateTime.now().millisecondsSinceEpoch ~/ 5000}',
      title: identityNotifier.value.displayResidentName,
      body: body,
    );
  }

  void _maybeNotifyApprovalInBackground(PendingToolApproval approval) {
    _dispatchBackgroundLocalNotification(
      id: 'apr_${approval.approvalId}',
      title: '需要确认 · ${approval.toolName}',
      body: approval.summary.isNotEmpty
          ? approval.summary
          : '有外部工具调用正在等待你的确认',
    );
  }

  void _maybeNotifyAskUserInBackground(PendingAskUser ask) {
    final fallbackBody = ask.description?.trim().isNotEmpty == true
        ? ask.description!.trim()
        : (ask.title.isNotEmpty ? ask.title : '正在等待你的确认或输入');
    _dispatchBackgroundLocalNotification(
      id: 'ask_${ask.askId}',
      title: ask.isSensitive
          ? '需要安全盲填'
          : (ask.title.isNotEmpty ? ask.title : '需要你的回复'),
      body: fallbackBody,
    );
  }

  void _dispatchBackgroundLocalNotification({
    required String id,
    required String title,
    required String body,
  }) {
    if (isAppForegroundNotifier.value) return;
    if (!(settingsNotifier.value?.desktopNotifyEnabled ?? true)) return;
    final sender = _localNotifier ??
        (LocalNotificationService.isSupported ? LocalNotificationService.show : null);
    if (sender == null) return;
    if (!_notifiedEventIds.add(id)) return;
    if (_notifiedEventIds.length > 200) {
      _notifiedEventIds.remove(_notifiedEventIds.first);
    }
    unawaited(sender(id: id, title: title, body: body));
  }
}
