import 'dart:async';
import 'dart:io';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/media/desktop_media.dart';
import '../../../core/media/image_picker.dart';
import '../../../core/media/system_audio_bridge.dart';
import '../../../core/media/voice_bridge.dart';
import '../../../core/models/models.dart';
import '../../../core/network/api_client.dart';
import '../../../core/state/app_controller.dart';
import '../../../expression/expression_renderer.dart';

import '../../../shared/link_opener.dart';
import '../../../shared/theme.dart';
import '../activities/activity_banner_slot.dart' show ActivityBannerSlot;
import '../activities/cinema_character_proposals.dart' show showCinemaProposalsDialog;

import '../settings/settings_panel.dart';
import 'widgets/adaptive_composer.dart';
import 'widgets/app_drawers.dart';
import 'widgets/ask_user_card.dart';
import 'widgets/door_threshold_bar.dart';
import 'widgets/failure_line.dart';
import 'widgets/silence_line.dart';
import 'widgets/sticker_picker_sheet.dart';
import 'widgets/timeline_items.dart';

/// 主聊天室页面：
/// - 移动端浮动顶栏（左右悬浮抽屉按钮与门态/未读纸条色点；桌面端无顶栏）
/// - Ring 1.5 活动伴看浮栏槽（日常零占位）
/// - 居中窄阅读列（680px）+ 悬停/长按消息菜单 + 局部流式轮次槽 + 回到底部胶囊
/// - 宽屏（>= 920px）居中双栏设置弹层，窄屏推入全屏两级设置页
class ChatPage extends StatefulWidget {
  const ChatPage({
    super.key,
    required this.controller,
    this.imagePicker,
    this.voiceBridge,
    this.systemAudioBridge,
    this.embedded = false,
    this.hasTopActivityBanner = false,
    this.onOpenMobileStatus,
    this.onOpenRightActivity,
    this.onOpenSettingsSection,
    this.externalVoiceToggleTrigger,
    this.bottomNavClearance = 0,
  });

  final AppController controller;
  final ImageFilePicker? imagePicker;
  final VoiceBridge? voiceBridge;
  final SystemAudioBridge? systemAudioBridge;
  final bool embedded;
  final bool hasTopActivityBanner;
  final VoidCallback? onOpenMobileStatus;
  final VoidCallback? onOpenRightActivity;
  final ValueChanged<SettingsSection?>? onOpenSettingsSection;
  final ValueListenable<int>? externalVoiceToggleTrigger;
  final double bottomNavClearance;

  @override
  State<ChatPage> createState() => _ChatPageState();
}

class _ChatPageState extends State<ChatPage> with WidgetsBindingObserver {
  final _scaffoldKey = GlobalKey<ScaffoldState>();
  final _rightActivityAnchorKey = GlobalKey();
  final _inputController = TextEditingController();
  final _scrollController = ScrollController();
  final _voiceToggleTrigger = ValueNotifier<int>(0);
  final List<PendingAttachment> _pendingAttachments = <PendingAttachment>[];
  PendingVideoClip? _pendingVideoClip;
  PendingSystemAudioClip? _pendingSystemAudioClip;
  StickerView? _pendingSticker;

  bool _sending = false;
  bool _uploadingImage = false;
  bool _loadingOlder = false;
  bool _showDesktopSidebar = true;
  bool _settingsDialogOpen = false;
  bool _showScrollToBottom = false;
  bool _isDraggingFiles = false;
  bool _autoScrollScheduled = false;
  bool _didInitialScrollToBottom = false;
  bool _initialScrollInProgress = false;
  double? _lastTimelineViewportHeight;
  double _mobileBottomControlsHeight = 0.0;
  double _pendingScrollCompensation = 0.0;
  bool _scrollCompensationScheduled = false;
  bool? _lastIsWide;
  String _lastSavedDraft = '';

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    widget.controller.expressionNotifier.addListener(_onExpression);
    widget.controller.activeTurnNotifier.addListener(_onStreamOrTimelineUpdated);
    widget.controller.timelineNotifier.addListener(_onStreamOrTimelineUpdated);
    widget.controller.pendingCinemaAudioNotifier.addListener(_onPendingCinemaAudioChanged);
    widget.controller.pendingComposerQuoteNotifier.addListener(_onPendingComposerQuoteChanged);
    widget.controller.pendingComposerAttachmentNotifier.addListener(_onPendingComposerAttachmentChanged);
    _syncPendingCinemaAudio();
    _consumePendingComposerQuote();
    _consumePendingComposerAttachment();
    _scrollController.addListener(_onScroll);
    _inputController.addListener(_onDraftChanged);
    if (widget.controller.timelineNotifier.value.isNotEmpty) {
      _scheduleInitialScrollToBottom();
    }
    widget.controller.chatDraftNotifier.addListener(_onExternalDraftChanged);
    unawaited(_restoreDraft());
    DesktopMediaBridge.listenDropEvents(
      onDragStateChanged: (active) {
        if (!mounted || active == _isDraggingFiles) return;
        setState(() => _isDraggingFiles = active);
      },
      onFilesDropped: (paths) {
        if (!mounted) return;
        setState(() => _isDraggingFiles = false);
        unawaited(_handleDesktopPaths(paths));
      },
    );
  }

  Future<void> _restoreDraft() async {
    final draft = await widget.controller.loadDraft();
    if (!mounted || draft.isEmpty || _inputController.text.isNotEmpty) return;
    _lastSavedDraft = draft;
    _inputController.value = TextEditingValue(
      text: draft,
      selection: TextSelection.collapsed(offset: draft.length),
    );
  }

  void _onExternalDraftChanged() {
    if (!mounted) return;
    final external = widget.controller.chatDraftNotifier.value;
    if (_inputController.text == external) return;
    _lastSavedDraft = external;
    _inputController.value = TextEditingValue(
      text: external,
      selection: TextSelection.collapsed(offset: external.length),
    );
  }

  void _onDraftChanged() {
    final text = _inputController.text;
    if (text == _lastSavedDraft) return;
    _lastSavedDraft = text;
    unawaited(widget.controller.saveDraft(text));
  }

  void _onScroll() {
    if (!_scrollController.hasClients || _initialScrollInProgress) return;
    final distFromBottom =
        _scrollController.position.maxScrollExtent - _scrollController.offset;
    final shouldShow = distFromBottom > 240;
    if (shouldShow != _showScrollToBottom) {
      setState(() => _showScrollToBottom = shouldShow);
    }
  }

  void _onExpression() {
    final expr = widget.controller.expressionNotifier.value;
    if (expr?.haptic != null) {
      unawaited(triggerExpressionHaptic(expr!.haptic));
    }
  }

  /// 首次打开窗口或首批历史到达时，逐帧贴底直至 ListView.builder 估算的最大滚动范围稳定。
  void _scheduleInitialScrollToBottom({int attempt = 0}) {
    if (!mounted || _didInitialScrollToBottom) return;
    if (attempt == 0 && _initialScrollInProgress) return;
    _initialScrollInProgress = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _didInitialScrollToBottom) {
        _initialScrollInProgress = false;
        return;
      }
      if (!_scrollController.hasClients) {
        if (attempt < 5) {
          _scheduleInitialScrollToBottom(attempt: attempt + 1);
        } else {
          _initialScrollInProgress = false;
        }
        return;
      }
      final maxExtent = _scrollController.position.maxScrollExtent;
      final moved = (maxExtent - _scrollController.offset).abs() > 1.0;
      if (moved) {
        _scrollController.jumpTo(maxExtent);
      }
      if (_showScrollToBottom) {
        setState(() => _showScrollToBottom = false);
      }
      if ((moved || attempt == 0) && attempt < 5) {
        _scheduleInitialScrollToBottom(attempt: attempt + 1);
      } else {
        _didInitialScrollToBottom = true;
        _initialScrollInProgress = false;
      }
    });
  }

  /// 当用户停留在底部附近时，随流式生成或新消息到来自动轻滑贴底，避免正文长出视口外。
  void _onStreamOrTimelineUpdated() {
    if (!mounted || _loadingOlder) return;
    if (!_didInitialScrollToBottom && widget.controller.timelineNotifier.value.isNotEmpty) {
      _scheduleInitialScrollToBottom();
      return;
    }
    if (!_scrollController.hasClients || _showScrollToBottom) return;
    final distFromBottom =
        _scrollController.position.maxScrollExtent - _scrollController.offset;
    if (distFromBottom > 160 || _autoScrollScheduled) return;
    _autoScrollScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _autoScrollScheduled = false;
      if (!mounted || !_scrollController.hasClients || _showScrollToBottom) return;
      final maxExtent = _scrollController.position.maxScrollExtent;
      if (_scrollController.offset < maxExtent) {
        _scrollController.jumpTo(maxExtent);
      }
    });
  }

  double _mobileBottomListPadFor(double controlsHeight) =>
      widget.bottomNavClearance + math.max(66.0, controlsHeight + 12.0);

  /// 视口因软键盘弹出或移动端输入台展开而变矮时，按缩减量同步上推聊天列表。
  /// 不能依赖 MediaQuery.viewInsetsOf(context)：在 RoomShell 中外层 Scaffold 已消费底部 inset，
  /// 直接跟踪列表可视高度与底部浮层高度才能保证消息始终浮在输入框上方。
  void _scheduleScrollCompensation(double delta) {
    if (delta <= 0.5) return;
    _pendingScrollCompensation += delta;
    if (_scrollCompensationScheduled) return;
    _scrollCompensationScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _scrollCompensationScheduled = false;
      final pending = _pendingScrollCompensation;
      _pendingScrollCompensation = 0.0;
      if (!mounted || pending <= 0.5 || !_scrollController.hasClients) return;
      final pos = _scrollController.position;
      final maxExtent = pos.maxScrollExtent;
      if (maxExtent <= 0) return;
      final target = !_showScrollToBottom
          ? maxExtent
          : (pos.pixels + pending).clamp(0.0, maxExtent);
      if ((target - pos.pixels).abs() > 0.5) {
        _scrollController.jumpTo(target);
      }
    });
  }

  void _handleTimelineViewportHeight(double viewportHeight) {
    final prev = _lastTimelineViewportHeight;
    _lastTimelineViewportHeight = viewportHeight;
    if (prev == null || _initialScrollInProgress) return;
    final shrink = prev - viewportHeight;
    if (shrink > 0.5) {
      _scheduleScrollCompensation(shrink);
    }
  }

  void _handleMobileBottomControlsHeight(double nextHeight) {
    if (!mounted || (nextHeight - _mobileBottomControlsHeight).abs() < 0.5) {
      return;
    }
    final oldPad = _mobileBottomListPadFor(_mobileBottomControlsHeight);
    final newPad = _mobileBottomListPadFor(nextHeight);
    final padDelta = newPad - oldPad;
    setState(() => _mobileBottomControlsHeight = nextHeight);
    if (padDelta > 0.5) {
      _scheduleScrollCompensation(padDelta);
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // 窗口失焦（inactive）或切后台（paused/hidden）时暂缓消费新动作，切回前台后再播放
    widget.controller.setAppForeground(state == AppLifecycleState.resumed);
    // 仅真正切入后台（paused/hidden）时中断 SSE，避免桌面窗口失焦或系统弹窗（inactive）频繁断流
    if (state == AppLifecycleState.paused || state == AppLifecycleState.hidden) {
      widget.controller.onAppPaused();
    } else if (state == AppLifecycleState.resumed) {
      widget.controller.onAppResumed();
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    widget.controller.expressionNotifier.removeListener(_onExpression);
    widget.controller.activeTurnNotifier.removeListener(_onStreamOrTimelineUpdated);
    widget.controller.timelineNotifier.removeListener(_onStreamOrTimelineUpdated);
    widget.controller.pendingCinemaAudioNotifier.removeListener(_onPendingCinemaAudioChanged);
    widget.controller.pendingComposerQuoteNotifier.removeListener(_onPendingComposerQuoteChanged);
    widget.controller.pendingComposerAttachmentNotifier.removeListener(_onPendingComposerAttachmentChanged);
    widget.controller.chatDraftNotifier.removeListener(_onExternalDraftChanged);
    _scrollController.removeListener(_onScroll);
    _inputController.removeListener(_onDraftChanged);
    DesktopMediaBridge.clearDropEvents();
    _inputController.dispose();
    _scrollController.dispose();
    _voiceToggleTrigger.dispose();
    super.dispose();
  }

  void _onPendingComposerQuoteChanged() {
    if (!mounted) return;
    _consumePendingComposerQuote();
  }

  void _consumePendingComposerQuote() {
    final quote = widget.controller.takeComposerQuote();
    if (quote == null || quote.isEmpty) return;
    final cur = _inputController.text;
    final merged = cur.trim().isEmpty ? '$quote\n' : '$cur\n$quote\n';
    _inputController.value = TextEditingValue(
      text: merged,
      selection: TextSelection.collapsed(offset: merged.length),
    );
  }

  void _onPendingComposerAttachmentChanged() {
    if (!mounted) return;
    _consumePendingComposerAttachment();
  }

  void _consumePendingComposerAttachment() {
    final staged = widget.controller.takeComposerAttachment();
    if (staged == null) return;
    setState(() {
      final exists = _pendingAttachments.any((a) => a.hash == staged.mediaHash);
      if (!exists) {
        _pendingAttachments.add(
          PendingAttachment(
            hash: staged.mediaHash,
            filename: staged.filename,
            bytes: const <int>[],
          ),
        );
      }
    });
    final draft = staged.draftText?.trim() ?? '';
    if (draft.isNotEmpty) {
      final cur = _inputController.text;
      final alreadyIncluded = cur
          .split('\n')
          .map((line) => line.trim())
          .any((line) => line == draft);
      if (!alreadyIncluded) {
        final merged = cur.trim().isEmpty ? '$draft ' : '$cur\n$draft ';
        _inputController.value = TextEditingValue(
          text: merged,
          selection: TextSelection.collapsed(offset: merged.length),
        );
      }
    }
  }

  void _syncPendingCinemaAudio() {
    final draft = widget.controller.pendingCinemaAudioNotifier.value;
    if (draft == null) {
      if (_pendingSystemAudioClip?.hasUploadedMedia == true) {
        _pendingSystemAudioClip = null;
      }
      return;
    }
    _pendingSystemAudioClip = PendingSystemAudioClip(
      durationSec: draft.durationSec,
      mediaHash: draft.mediaHash,
      mimeType: draft.mimeType,
      label: draft.label,
    );
  }

  void _onPendingCinemaAudioChanged() {
    if (!mounted) return;
    setState(_syncPendingCinemaAudio);
  }

  Future<bool> _send({bool urgent = false, bool doorNote = false}) async {
    final text = _inputController.text.trim();
    if ((text.isEmpty &&
            _pendingAttachments.isEmpty &&
            _pendingVideoClip == null &&
            _pendingSystemAudioClip == null &&
            _pendingSticker == null) ||
        _sending) {
      return false;
    }
    setState(() => _sending = true);
    try {
      final frameHashes = _pendingVideoClip?.frameHashes ?? const <String>[];
      final attachmentHashes = <String>[
        ..._pendingAttachments.map((a) => a.hash),
        ...frameHashes,
      ];
      final videoClip = _pendingVideoClip == null
          ? null
          : VideoClipInfo(
              durationSec: _pendingVideoClip!.durationSec,
              frameHashes: _pendingVideoClip!.frameHashes,
              mediaHash: _pendingVideoClip!.mediaHash,
              mimeType: _pendingVideoClip!.mimeType,
            );
      VoiceClipInfo? systemAudioVoiceClip;
      if (_pendingSystemAudioClip != null) {
        if (_pendingSystemAudioClip!.hasUploadedMedia) {
          systemAudioVoiceClip = VoiceClipInfo(
            mediaHash: _pendingSystemAudioClip!.mediaHash!,
            durationSec: _pendingSystemAudioClip!.durationSec,
            mimeType: _pendingSystemAudioClip!.mimeType,
            source: 'system_audio',
          );
        } else if (_pendingSystemAudioClip!.bytes != null &&
            _pendingSystemAudioClip!.bytes!.isNotEmpty) {
          final uploaded = await widget.controller.uploadImage(
            bytes: _pendingSystemAudioClip!.bytes!,
            filename: 'sysaudio_${DateTime.now().millisecondsSinceEpoch}.m4a',
            mimeType: _pendingSystemAudioClip!.mimeType,
          );
          if (uploaded == null || uploaded.hash.isEmpty) {
            widget.controller.turnErrorNotifier.value = '电脑音频上传失败，请重试';
            return false;
          }
          systemAudioVoiceClip = VoiceClipInfo(
            mediaHash: uploaded.hash,
            durationSec: _pendingSystemAudioClip!.durationSec,
            mimeType: uploaded.mimeType,
            source: 'system_audio',
          );
        }
      }
      await widget.controller.sendMessage(
        text,
        attachments: attachmentHashes.isEmpty ? null : attachmentHashes,
        stickerId: _pendingSticker?.id,
        videoClip: videoClip,
        voiceClip: systemAudioVoiceClip,
        urgent: urgent,
        doorNote: doorNote,
      );
      widget.controller.clearPendingCinemaAudio();
      _lastSavedDraft = '';
      _inputController.clear();
      unawaited(widget.controller.saveDraft(''));
      if (mounted) {
        setState(() {
          _pendingAttachments.clear();
          _pendingVideoClip = null;
          _pendingSystemAudioClip = null;
          _pendingSticker = null;
        });
      }
      _scrollToBottom();
      return true;
    } on ApiException catch (e) {
      widget.controller.turnErrorNotifier.value = e.message;
      return false;
    } catch (_) {
      widget.controller.turnErrorNotifier.value = '发送失败，请检查网络连接后重试';
      return false;
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<bool> _sendVoiceClip(
    VoiceRecordingResult result, {
    bool urgent = false,
    bool doorNote = false,
  }) async {
    if (_sending) return false;
    setState(() => _sending = true);
    try {
      VoiceClipInfo? voiceClip;
      if (result.bytes.isNotEmpty) {
        final uploaded = await widget.controller.uploadImage(
          bytes: result.bytes,
          filename: 'voice_${DateTime.now().millisecondsSinceEpoch}.m4a',
          mimeType: result.mimeType,
        );
        if (uploaded != null && uploaded.hash.isNotEmpty) {
          voiceClip = VoiceClipInfo(
            mediaHash: uploaded.hash,
            durationSec: result.durationSec,
            mimeType: uploaded.mimeType,
          );
        }
      }
      if (voiceClip == null && result.transcript.trim().isEmpty) {
        widget.controller.turnErrorNotifier.value = '语音录制为空，未能发送';
        return false;
      }
      await widget.controller.sendMessage(
        result.transcript,
        voiceClip: voiceClip,
        urgent: urgent,
        doorNote: doorNote,
      );
      _scrollToBottom();
      return true;
    } on ApiException catch (e) {
      widget.controller.turnErrorNotifier.value = e.message;
      return false;
    } catch (_) {
      widget.controller.turnErrorNotifier.value = '语音发送失败，请检查网络连接后重试';
      return false;
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<void> _handlePickedOrDroppedFile(PickedImage picked) async {
    if (picked.isVideo) {
      final path = picked.localPath;
      if (path == null || path.isEmpty || !DesktopMediaBridge.supportsVideoFrameExtraction) {
        widget.controller.turnErrorNotifier.value =
            '当前平台暂不支持自动抽帧短视频，请优先发送截图或图片';
        return;
      }
      const maxRawVideoBytes = 20 * 1024 * 1024;
      const inlineDirectVideoBytes = 14 * 1024 * 1024;
      const targetCompressedBytes = 13 * 1024 * 1024;
      final maxRawVideoDurationSec =
          widget.controller.settingsNotifier.value?.effectiveMaxInlineVideoDurationSec ?? 90.0;
      String? rawMediaHash;
      String? rawMimeType;
      var rawVideoTooLarge = false;
      var rawVideoNeedsServerCompress = false;
      var rawVideoTooLong = false;
      String? compressedTempPath;
      try {
        // 先抽帧获取视频可读性与准确时长，同时保留 iOS 临时原片供后续按需压缩上传
        final clip = await DesktopMediaBridge.extractVideoFrames(
          path,
          keepTempFile: true,
        );
        if (!mounted) return;
        if (clip == null || clip.frames.isEmpty) {
          widget.controller.turnErrorNotifier.value =
              '短视频读取失败，请确认格式为 mp4 / mov / m4v';
          return;
        }

        if (clip.durationSec > maxRawVideoDurationSec) {
          rawVideoTooLong = true;
        } else {
          try {
            final file = File(path);
            final rawSize = picked.bytes.isNotEmpty
                ? picked.bytes.length
                : (await file.exists() ? await file.length() : 0);
            if (!mounted) return;
            if (rawSize > 0) {
              String uploadPath = path;
              String uploadFilename = picked.filename;
              String uploadMimeType = picked.mimeType;
              int uploadSize = rawSize;
              bool usePickedBytes = picked.bytes.isNotEmpty;

              if (shouldCompressVideoBeforeUpload(
                rawSizeBytes: rawSize,
                mimeType: picked.mimeType,
              )) {
                final compressed = await DesktopMediaBridge.compressVideo(
                  path,
                  targetMaxBytes: targetCompressedBytes,
                  maxDurationSec: maxRawVideoDurationSec,
                );
                if (!mounted) return;
                if (compressed?.tooLong == true) {
                  rawVideoTooLong = true;
                } else if (compressed != null && compressed.hasFile) {
                  compressedTempPath = compressed.path;
                  if (shouldUseCompressedVideo(
                    rawSizeBytes: rawSize,
                    rawMimeType: picked.mimeType,
                    compressedSizeBytes: compressed.sizeBytes,
                    maxRawVideoBytes: maxRawVideoBytes,
                  )) {
                    uploadPath = compressed.path;
                    uploadFilename = normalizeCompressedVideoFilename(picked.filename);
                    uploadMimeType = compressed.mimeType;
                    uploadSize = compressed.sizeBytes;
                    usePickedBytes = false;
                  }
                }
              }

              if (!rawVideoTooLong) {
                if (uploadSize > maxRawVideoBytes) {
                  rawVideoTooLarge = true;
                } else {
                  final uploadBytes = usePickedBytes
                      ? picked.bytes
                      : await File(uploadPath).readAsBytes();
                  if (!mounted) return;
                  final uploadedRaw = await widget.controller.uploadImage(
                    bytes: uploadBytes,
                    filename: uploadFilename,
                    mimeType: uploadMimeType,
                  );
                  if (!mounted) return;
                  if (uploadedRaw != null && uploadedRaw.hash.isNotEmpty) {
                    rawMediaHash = uploadedRaw.hash;
                    rawMimeType = uploadedRaw.mimeType;
                    rawVideoNeedsServerCompress = uploadSize > inlineDirectVideoBytes;
                  }
                }
              }
            }
          } catch (err) {
            widget.controller.diagnosticsBuffer.record(
              level: 'warn',
              category: 'media',
              event: 'video.compress_failed',
              msg: '短视频压缩或上传失败（${err.runtimeType}），已回落关键帧',
            );
            // 原片压缩或上传失败时不阻断发送，温和回落为关键帧模式
          }
        }

        final frameHashes = <String>[];
        for (var i = 0; i < clip.frames.length; i++) {
          if (!mounted) return;
          final uploaded = await widget.controller.uploadImage(
            bytes: clip.frames[i],
            filename: 'video_frame_${i + 1}.jpg',
            mimeType: 'image/jpeg',
          );
          if (!mounted) return;
          if (uploaded != null) {
            frameHashes.add(uploaded.hash);
          }
        }
        if (!mounted || frameHashes.isEmpty) return;
        setState(() {
          _pendingVideoClip = PendingVideoClip(
            durationSec: clip.durationSec,
            frameHashes: frameHashes,
            filename: clip.filename,
            previewBytes: clip.frames.first,
            mediaHash: rawMediaHash,
            mimeType: rawMimeType,
          );
        });
        if (rawVideoTooLong && mounted) {
          ScaffoldMessenger.of(context)
            ..hideCurrentSnackBar()
            ..showSnackBar(
              SnackBar(
                content: Text(
                  '视频超过 ${maxRawVideoDurationSec.round()} 秒，已按关键帧模式附上',
                ),
                duration: const Duration(seconds: 3),
              ),
            );
        } else if (rawVideoTooLarge && mounted) {
          ScaffoldMessenger.of(context)
            ..hideCurrentSnackBar()
            ..showSnackBar(
              const SnackBar(
                content: Text('视频超过 20 MB，已按关键帧模式附上'),
                duration: Duration(seconds: 3),
              ),
            );
        } else if (rawVideoNeedsServerCompress && mounted) {
          ScaffoldMessenger.of(context)
            ..hideCurrentSnackBar()
            ..showSnackBar(
              const SnackBar(
                content: Text('视频超过 14 MiB，发送给模型时会自动尝试临时压缩（失败则改用关键帧）'),
                duration: Duration(seconds: 3),
              ),
            );
        }
      } finally {
        if (compressedTempPath != null && compressedTempPath != path) {
          try {
            await File(compressedTempPath).delete();
          } catch (_) {}
        }
        final srcFile = File(path);
        final srcName = srcFile.uri.pathSegments.isNotEmpty
            ? srcFile.uri.pathSegments.last
            : '';
        if (srcName.startsWith('psyber_video_') &&
            path.startsWith(Directory.systemTemp.path)) {
          try {
            await srcFile.delete();
          } catch (_) {}
        }
      }
      return;
    }

    final uploaded = await widget.controller.uploadImage(
      bytes: picked.bytes,
      filename: picked.filename,
      mimeType: picked.mimeType,
    );
    if (uploaded == null || !mounted) return;
    setState(() {
      _pendingAttachments.add(
        PendingAttachment(
          hash: uploaded.hash,
          filename: picked.filename,
          bytes: picked.bytes,
        ),
      );
    });
  }

  Future<void> _handleDesktopPaths(List<String> paths) async {
    if (_uploadingImage || paths.isEmpty) return;
    setState(() => _uploadingImage = true);
    try {
      for (final path in paths) {
        final picked = await loadPickedFileFromPath(path);
        if (picked == null || !mounted) continue;
        await _handlePickedOrDroppedFile(picked);
      }
    } on ApiException catch (e) {
      widget.controller.turnErrorNotifier.value = e.message;
    } catch (_) {
      widget.controller.turnErrorNotifier.value = '媒体文件上传失败，请稍后重试';
    } finally {
      if (mounted) setState(() => _uploadingImage = false);
    }
  }

  Future<bool> _handleDesktopPaste() async {
    final clip = await DesktopMediaBridge.readClipboardMedia();
    if (clip == null) return false;
    if (clip.image != null) {
      if (!_uploadingImage) {
        setState(() => _uploadingImage = true);
        try {
          await _handlePickedOrDroppedFile(clip.image!);
        } on ApiException catch (e) {
          widget.controller.turnErrorNotifier.value = e.message;
        } catch (_) {
          widget.controller.turnErrorNotifier.value = '剪贴板图片上传失败，请稍后重试';
        } finally {
          if (mounted) setState(() => _uploadingImage = false);
        }
      }
      return true;
    }
    final mediaPaths = clip.filePaths
        .where((p) => isImageFilename(p) || isVideoFilename(p))
        .toList(growable: false);
    if (mediaPaths.isNotEmpty) {
      await _handleDesktopPaths(mediaPaths);
      return true;
    }
    return false;
  }

  Future<void> _pickAndUploadImage() async {
    if (_uploadingImage) return;
    setState(() => _uploadingImage = true);
    try {
      final picker = widget.imagePicker ?? defaultPlatformImagePicker;
      final picked = await picker();
      if (picked == null || !mounted) return;
      await _handlePickedOrDroppedFile(picked);
    } on ApiException catch (e) {
      widget.controller.turnErrorNotifier.value = e.message;
    } catch (_) {
      widget.controller.turnErrorNotifier.value = '图片上传失败，请稍后重试';
    } finally {
      if (mounted) setState(() => _uploadingImage = false);
    }
  }

  void _openStickerSheet() {
    final stickersFuture = widget.controller.loadStickers();
    unawaited(
      showDialog<void>(
        context: context,
        builder: (ctx) => StickerPickerDialog(
          stickersFuture: stickersFuture,
          profile: widget.controller.profileNotifier.value,
          onSelect: (sticker) {
            if (!mounted) return;
            setState(() => _pendingSticker = sticker);
          },
          onUploadSticker: () => unawaited(
            showStickerUploadDialog(
              context,
              controller: widget.controller,
              imagePicker: widget.imagePicker,
            ),
          ),
        ),
      ),
    );
  }

  Future<void> _loadOlder() async {
    if (_loadingOlder || !widget.controller.hasMoreHistory) return;
    final beforeMaxExtent = _scrollController.hasClients
        ? _scrollController.position.maxScrollExtent
        : null;
    final beforeCount = widget.controller.timelineNotifier.value.length;
    setState(() => _loadingOlder = true);
    try {
      await widget.controller.loadOlderHistory();
    } finally {
      if (mounted) setState(() => _loadingOlder = false);
    }
    if (!mounted ||
        beforeMaxExtent == null ||
        widget.controller.timelineNotifier.value.length <= beforeCount) {
      return;
    }
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scrollController.hasClients) return;
      final pos = _scrollController.position;
      final delta = pos.maxScrollExtent - beforeMaxExtent;
      if (delta <= 0) return;
      final target = (pos.pixels + delta).clamp(0.0, pos.maxScrollExtent);
      if ((target - pos.pixels).abs() > 0.5) {
        _scrollController.jumpTo(target);
      }
    });
  }

  void _scrollToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_scrollController.hasClients) return;
      unawaited(
        _scrollController.animateTo(
          _scrollController.position.maxScrollExtent,
          duration: const Duration(milliseconds: 220),
          curve: Curves.easeOut,
        ),
      );
    });
  }

  void _openSettings({SettingsSection? initialSection}) {
    if (widget.onOpenSettingsSection != null) {
      widget.onOpenSettingsSection!(initialSection);
      return;
    }
    final wide = MediaQuery.sizeOf(context).width >= PsyberTheme.desktopBreakpoint;
    if (wide) {
      if (_settingsDialogOpen) {
        Navigator.of(context, rootNavigator: true).maybePop();
        return;
      }
      _settingsDialogOpen = true;
      unawaited(
        showSettingsDialog(
          context,
          controller: widget.controller,
          imagePicker: widget.imagePicker,
          initialSection: initialSection ?? SettingsSection.modelUsage,
        ).whenComplete(() {
          _settingsDialogOpen = false;
        }),
      );
      return;
    }
    unawaited(
      Navigator.of(context).push<void>(
        MaterialPageRoute(
          builder: (_) => SettingsPage(
            controller: widget.controller,
            imagePicker: widget.imagePicker,
            initialSection: initialSection,
          ),
        ),
      ),
    );
  }

  void _toggleSettings() => _openSettings();

  String? _previousAssistantModel(List<TimelineItem> items, int beforeIndex) {
    for (var i = beforeIndex - 1; i >= 0; i--) {
      final prev = items[i];
      if (prev.isAssistant &&
          !prev.isSilence &&
          !prev.isMemoryTask &&
          !prev.isSystemNotice &&
          prev.model != null &&
          prev.model!.isNotEmpty) {
        return prev.model;
      }
    }
    return null;
  }

  bool _shouldShowDateDivider(List<TimelineItem> items, int index) {
    if (index == 0) return items[0].createdAt > 0;
    final prev = items[index - 1].createdAt;
    final curr = items[index].createdAt;
    if (prev <= 0 || curr <= 0) return false;
    final prevDt = DateTime.fromMillisecondsSinceEpoch(prev).toLocal();
    final currDt = DateTime.fromMillisecondsSinceEpoch(curr).toLocal();
    if (prevDt.year != currDt.year ||
        prevDt.month != currDt.month ||
        prevDt.day != currDt.day) {
      return true;
    }
    return curr - prev >= 30 * 60 * 1000;
  }

  String? _findLatestUserMessageId(List<TimelineItem> items) {
    for (var i = items.length - 1; i >= 0; i--) {
      if (items[i].isUser) return items[i].id;
    }
    return null;
  }

  String? _findLatestAssistantMessageId(List<TimelineItem> items) {
    for (var i = items.length - 1; i >= 0; i--) {
      final item = items[i];
      if (item.isAssistant &&
          !item.retracted &&
          !item.isSilence &&
          !item.isMemoryTask &&
          !item.isSystemNotice &&
          !item.isShareOpened &&
          !item.isHubNoteOpened &&
          !item.isHubNoteAdded &&
          !item.isDoorNoteOpened) {
        return item.id;
      }
    }
    return null;
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isWide = MediaQuery.sizeOf(context).width >= PsyberTheme.desktopBreakpoint;
    if (_lastIsWide != null && _lastIsWide != isWide) {
      _mobileBottomControlsHeight = 0.0;
      _lastTimelineViewportHeight = null;
      _pendingScrollCompensation = 0.0;
    }
    _lastIsWide = isWide;
    final isMacOs = !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;

    final chatBody = LayoutBuilder(
      builder: (context, constraints) => Stack(
        children: [
          Column(
            children: [
                if (isWide)
                  ValueListenableBuilder<bool>(
                    valueListenable: widget.controller.showReconnectingHintNotifier,
                    builder: (context, showHint, _) {
                      if (!showHint) return const SizedBox.shrink();
                      return Container(
                        padding: const EdgeInsets.symmetric(vertical: 4),
                        alignment: Alignment.center,
                        child: Text(
                          '正在重新连接…',
                          key: const Key('gentle_reconnecting_hint'),
                          style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                        ),
                      );
                    },
                  ),
                if (!widget.embedded)
                  ValueListenableBuilder<ActivitySessionView?>(
                  valueListenable: widget.controller.activeActivityNotifier,
                  builder: (context, activity, _) {
                    if (activity == null || activity.isSoloCinema) return const SizedBox.shrink();
                    final narrowHeaderClearance =
                        MediaQuery.paddingOf(context).top + (isMacOs ? 82.0 : 62.0);
                    return ValueListenableBuilder<List<CinemaCharacterProposal>>(
                      valueListenable: widget.controller.cinemaProposalsNotifier,
                      builder: (context, proposals, _) {
                        return ValueListenableBuilder<bool>(
                          valueListenable: widget.controller.cinemaOverlay.activeNotifier,
                          builder: (context, overlayActive, _) {
                            return ValueListenableBuilder<String>(
                              valueListenable:
                                  widget.controller.cinemaOverlay.hotkeyLabelNotifier,
                              builder: (context, hotkeyLabel, _) {
                                final banner = ActivityBannerSlot(
                                  session: activity,
                                  profile: widget.controller.profileNotifier.value,
                                  onEndActivity: widget.controller.endActiveCinema,
                                  pendingProposalsCount: proposals.length,
                                  onOpenProposals: proposals.isEmpty
                                      ? null
                                      : () => unawaited(
                                            showCinemaProposalsDialog(
                                              context,
                                              widget.controller,
                                            ),
                                          ),
                                  overlaySupported:
                                      widget.controller.cinemaOverlay.isSupported,
                                  overlayActive: overlayActive,
                                  overlayHotkeyLabel: hotkeyLabel,
                                  onToggleOverlay:
                                      widget.controller.cinemaOverlay.isSupported
                                          ? () async {
                                              await widget.controller.cinemaOverlay
                                                  .toggle();
                                            }
                                          : null,
                                );
                                if (isWide) return banner;
                                return Column(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    SizedBox(height: narrowHeaderClearance),
                                    banner,
                                  ],
                                );
                              },
                            );
                          },
                        );
                      },
                    );
                  },
                ),
                Expanded(
                  child: ValueListenableBuilder<ExpressionPayload?>(
                    valueListenable: widget.controller.expressionNotifier,
                    builder: (context, expr, child) => AtmosphereOverlay(
                      atmosphere: expr?.atmosphere,
                      child: child!,
                    ),
                    child: Column(
                      children: [
                        ValueListenableBuilder<String?>(
                          valueListenable: widget.controller.turnErrorNotifier,
                          builder: (context, err, _) {
                            if (err == null || err.isEmpty) {
                              return const SizedBox.shrink();
                            }
                            return Container(
                              width: double.infinity,
                              padding: const EdgeInsets.symmetric(
                                horizontal: 16,
                                vertical: 9,
                              ),
                              color: colors.dangerSoft,
                              child: Center(
                                child: ConstrainedBox(
                                  constraints: const BoxConstraints(
                                    maxWidth: PsyberTheme.readingMaxWidth,
                                  ),
                                  child: Row(
                                    children: [
                                      Expanded(
                                        child: Text(
                                          err,
                                          key: const Key('turn_error_banner'),
                                          style: TextStyle(
                                            fontSize: 13,
                                            color: colors.dangerInk,
                                          ),
                                        ),
                                      ),
                                      ValueListenableBuilder<bool>(
                                        valueListenable:
                                            widget.controller.instanceMismatchNotifier,
                                        builder: (context, mismatch, _) {
                                          if (!mismatch) return const SizedBox.shrink();
                                          return Padding(
                                            padding: const EdgeInsets.only(right: 4),
                                            child: TextButton(
                                              key: const Key('mismatch_repair_button'),
                                              style: TextButton.styleFrom(
                                                foregroundColor: colors.dangerInk,
                                                padding: const EdgeInsets.symmetric(
                                                  horizontal: 10,
                                                  vertical: 4,
                                                ),
                                                minimumSize: Size.zero,
                                                tapTargetSize:
                                                    MaterialTapTargetSize.shrinkWrap,
                                              ),
                                              onPressed: () => unawaited(
                                                widget.controller.disconnect(
                                                  notifyServer: false,
                                                ),
                                              ),
                                              child: const Text(
                                                '重新配对',
                                                style: TextStyle(
                                                  fontSize: 12.5,
                                                  fontWeight: FontWeight.w600,
                                                ),
                                              ),
                                            ),
                                          );
                                        },
                                      ),
                                      IconButton(
                                        icon: Icon(
                                          PhosphorIconsLight.x,
                                          size: 16,
                                          color: colors.dangerInk,
                                        ),
                                        padding: EdgeInsets.zero,
                                        constraints: const BoxConstraints(
                                          minWidth: 24,
                                          minHeight: 24,
                                        ),
                                        onPressed: () =>
                                            widget.controller.turnErrorNotifier.value = null,
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            );
                          },
                        ),
                        Expanded(
                          child: Builder(
                            builder: (context) {
                              final bottomControls = Column(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  ValueListenableBuilder<PendingToolApproval?>(
                                    valueListenable: widget.controller.pendingApprovalNotifier,
                                    builder: (context, pending, _) {
                                      if (pending == null) return const SizedBox.shrink();
                                      return Container(
                                        key: const Key('tool_approval_card'),
                                        width: double.infinity,
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 16,
                                          vertical: 10,
                                        ),
                                        decoration: BoxDecoration(
                                          color: colors.accentSoft,
                                          border: Border(
                                            top: BorderSide(color: colors.accentBorder),
                                          ),
                                        ),
                                        child: Center(
                                          child: ConstrainedBox(
                                            constraints: const BoxConstraints(
                                              maxWidth: PsyberTheme.readingMaxWidth,
                                            ),
                                            child: Column(
                                              crossAxisAlignment: CrossAxisAlignment.start,
                                              children: [
                                                Row(
                                                  children: [
                                                    Icon(
                                                      PhosphorIconsLight.shieldCheck,
                                                      size: 16,
                                                      color: colors.inkDeep,
                                                    ),
                                                    const SizedBox(width: 6),
                                                    Expanded(
                                                      child: Text(
                                                        '外部工具调用确认 · ${pending.toolName}',
                                                        style: TextStyle(
                                                          fontSize: 13,
                                                          fontWeight: FontWeight.w600,
                                                          color: colors.inkDeep,
                                                        ),
                                                        overflow: TextOverflow.ellipsis,
                                                      ),
                                                    ),
                                                  ],
                                                ),
                                                if (pending.summary.isNotEmpty) ...[
                                                  const SizedBox(height: 4),
                                                  Text(
                                                    pending.summary,
                                                    style: TextStyle(
                                                      fontSize: 12,
                                                      color: colors.inkQuiet,
                                                    ),
                                                    maxLines: 2,
                                                    overflow: TextOverflow.ellipsis,
                                                  ),
                                                ],
                                                const SizedBox(height: 8),
                                                Wrap(
                                                  spacing: 8,
                                                  runSpacing: 6,
                                                  children: [
                                                    FilledButton(
                                                      key: const Key('approval_allow_once_button'),
                                                      onPressed: () => unawaited(
                                                        widget.controller.respondToApproval(
                                                          decision: 'allow',
                                                          scope: 'once',
                                                        ),
                                                      ),
                                                      style: FilledButton.styleFrom(
                                                        padding: const EdgeInsets.symmetric(
                                                          horizontal: 12,
                                                          vertical: 6,
                                                        ),
                                                        minimumSize: Size.zero,
                                                      ),
                                                      child: const Text(
                                                        '仅本次允许',
                                                        style: TextStyle(fontSize: 12),
                                                      ),
                                                    ),
                                                    OutlinedButton(
                                                      key: const Key('approval_allow_session_button'),
                                                      onPressed: () => unawaited(
                                                        widget.controller.respondToApproval(
                                                          decision: 'allow',
                                                          scope: 'session',
                                                        ),
                                                      ),
                                                      style: OutlinedButton.styleFrom(
                                                        padding: const EdgeInsets.symmetric(
                                                          horizontal: 12,
                                                          vertical: 6,
                                                        ),
                                                        minimumSize: Size.zero,
                                                      ),
                                                      child: const Text(
                                                        '本会话允许',
                                                        style: TextStyle(fontSize: 12),
                                                      ),
                                                    ),
                                                    TextButton(
                                                      key: const Key('approval_deny_button'),
                                                      onPressed: () => unawaited(
                                                        widget.controller.respondToApproval(
                                                          decision: 'deny',
                                                        ),
                                                      ),
                                                      style: TextButton.styleFrom(
                                                        padding: const EdgeInsets.symmetric(
                                                          horizontal: 10,
                                                          vertical: 6,
                                                        ),
                                                        minimumSize: Size.zero,
                                                      ),
                                                      child: Text(
                                                        '拒绝',
                                                        style: TextStyle(
                                                          fontSize: 12,
                                                          color: colors.dangerInk,
                                                        ),
                                                      ),
                                                    ),
                                                  ],
                                                ),
                                              ],
                                            ),
                                          ),
                                        ),
                                      );
                                    },
                                  ),
                                  ValueListenableBuilder<PendingAskUser?>(
                                    valueListenable: widget.controller.pendingAskUserNotifier,
                                    builder: (context, pending, _) {
                                      if (pending == null) return const SizedBox.shrink();
                                      return AskUserCard(
                                        key: ValueKey('ask_user_card_${pending.askId}'),
                                        ask: pending,
                                        onSubmit: ({selectedOptions, text}) =>
                                            widget.controller.respondToAskUser(
                                          action: 'submit',
                                          askId: pending.askId,
                                          turnId: pending.turnId,
                                          selectedOptions: selectedOptions,
                                          text: text,
                                        ),
                                        onCancel: () =>
                                            widget.controller.respondToAskUser(
                                          action: 'cancel',
                                          askId: pending.askId,
                                          turnId: pending.turnId,
                                        ),
                                      );
                                    },
                                  ),
                                  ValueListenableBuilder<bool>(
                                    valueListenable: widget.controller.wrappingUpNotifier,
                                    builder: (context, wrappingUp, _) {
                                      if (!wrappingUp) return const SizedBox.shrink();
                                      return Container(
                                        key: const Key('rollover_wrapping_banner'),
                                        width: double.infinity,
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 16,
                                          vertical: 8,
                                        ),
                                        decoration: BoxDecoration(
                                          color: colors.accentSoft,
                                          border: Border(
                                            top: BorderSide(color: colors.hairline),
                                          ),
                                        ),
                                        child: Center(
                                          child: ConstrainedBox(
                                            constraints: const BoxConstraints(
                                              maxWidth: PsyberTheme.readingMaxWidth,
                                            ),
                                            child: Row(
                                              mainAxisSize: MainAxisSize.min,
                                              children: [
                                                SizedBox(
                                                  width: 12,
                                                  height: 12,
                                                  child: CircularProgressIndicator(
                                                    strokeWidth: 1.8,
                                                    color: colors.accent,
                                                  ),
                                                ),
                                                const SizedBox(width: 8),
                                                Text(
                                                  '正在收拢这段记忆…',
                                                  style: TextStyle(
                                                    fontSize: 12.5,
                                                    color: colors.inkQuiet,
                                                    fontWeight: FontWeight.w500,
                                                  ),
                                                ),
                                              ],
                                            ),
                                          ),
                                        ),
                                      );
                                    },
                                  ),
                                  ValueListenableBuilder<bool>(
                                    valueListenable: widget.controller.memoryMcpActiveNotifier,
                                    builder: (context, mcpActive, _) {
                                      if (!mcpActive) return const SizedBox.shrink();
                                      return Container(
                                        key: const Key('memory_mcp_active_banner'),
                                        width: double.infinity,
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 16,
                                          vertical: 8,
                                        ),
                                        decoration: BoxDecoration(
                                          color: colors.accentSoft,
                                          border: Border(
                                            top: BorderSide(color: colors.accentBorder),
                                          ),
                                        ),
                                        child: Center(
                                          child: ConstrainedBox(
                                            constraints: const BoxConstraints(
                                              maxWidth: PsyberTheme.readingMaxWidth,
                                            ),
                                            child: Row(
                                              children: [
                                                Icon(
                                                  PhosphorIconsLight.plugsConnected,
                                                  size: 15,
                                                  color: colors.inkDeep,
                                                ),
                                                const SizedBox(width: 8),
                                                Expanded(
                                                  child: Text(
                                                    'Mem-mcp 出差模式已开启 · 聊天写入与主动唤醒已暂停',
                                                    style: TextStyle(
                                                      fontSize: 12.5,
                                                      color: colors.inkDeep,
                                                      fontWeight: FontWeight.w500,
                                                    ),
                                                    overflow: TextOverflow.ellipsis,
                                                  ),
                                                ),
                                                TextButton(
                                                  key: const Key('memory_mcp_open_settings_button'),
                                                  style: TextButton.styleFrom(
                                                    padding: const EdgeInsets.symmetric(
                                                      horizontal: 8,
                                                      vertical: 4,
                                                    ),
                                                    minimumSize: Size.zero,
                                                    tapTargetSize:
                                                        MaterialTapTargetSize.shrinkWrap,
                                                  ),
                                                  onPressed: () => _openSettings(
                                                    initialSection:
                                                        SettingsSection.mcpExtensions,
                                                  ),
                                                  child: const Text(
                                                    '设置',
                                                    style: TextStyle(fontSize: 12),
                                                  ),
                                                ),
                                                const SizedBox(width: 4),
                                                OutlinedButton(
                                                  key: const Key('memory_mcp_quick_disable_button'),
                                                  style: OutlinedButton.styleFrom(
                                                    padding: const EdgeInsets.symmetric(
                                                      horizontal: 10,
                                                      vertical: 4,
                                                    ),
                                                    minimumSize: Size.zero,
                                                    tapTargetSize:
                                                        MaterialTapTargetSize.shrinkWrap,
                                                  ),
                                                  onPressed: () => unawaited(
                                                    widget.controller.patchSettings({
                                                      'memoryMcp': {'enabled': false},
                                                    }),
                                                  ),
                                                  child: const Text(
                                                    '关闭',
                                                    style: TextStyle(fontSize: 12),
                                                  ),
                                                ),
                                              ],
                                            ),
                                          ),
                                        ),
                                      );
                                    },
                                  ),
                                  ValueListenableBuilder<DoorStatus>(
                                    valueListenable: widget.controller.doorNotifier,
                                    builder: (context, door, _) =>
                                        ValueListenableBuilder<ActiveTurnState?>(
                                      valueListenable: widget.controller.activeTurnNotifier,
                                      builder: (context, activeTurn, _) =>
                                          ValueListenableBuilder<IdentityInfo>(
                                        valueListenable: widget.controller.identityNotifier,
                                        builder: (context, identity, _) =>
                                            ValueListenableBuilder<String>(
                                          valueListenable:
                                              widget.controller.voiceLocaleNotifier,
                                          builder: (context, voiceLocale, _) =>
                                              ValueListenableBuilder<ContextUsageInfo?>(
                                            valueListenable:
                                                widget.controller.contextUsageNotifier,
                                            builder: (context, contextUsage, _) =>
                                                ValueListenableBuilder<bool>(
                                              valueListenable:
                                                  widget.controller.wrappingUpNotifier,
                                              builder: (context, wrappingUp, _) =>
                                                  AdaptiveComposer(
                                                door: door,
                                                residentName: identity.residentName,
                                                controller: _inputController,
                                                pendingAttachments: _pendingAttachments,
                                                pendingVideoClip: _pendingVideoClip,
                                                pendingSystemAudioClip: _pendingSystemAudioClip,
                                                pendingSticker: _pendingSticker,
                                                profile:
                                                    widget.controller.profileNotifier.value,
                                                diagnosticsBuffer:
                                                    widget.controller.diagnosticsBuffer,
                                                uploadingImage: _uploadingImage,
                                                sending: _sending,
                                                isReplying: activeTurn != null,
                                                isDraggingFiles: _isDraggingFiles,
                                                contextUsage: contextUsage,
                                                wrappingUp: wrappingUp,
                                                onWrapUp: () async {
                                                  final res = await widget.controller
                                                      .wrapUpMemorySession();
                                                  if (!context.mounted || res == null) return;
                                                  final msg = res.wrapped
                                                      ? '已收拢这段记忆，开启新一段'
                                                      : (res.queued
                                                          ? '已排入整理队列，稍后收拢这段记忆'
                                                          : '当前没有需要整理的对话');
                                                  ScaffoldMessenger.of(context)
                                                    ..hideCurrentSnackBar()
                                                    ..showSnackBar(
                                                      SnackBar(
                                                        content: Text(msg),
                                                        duration: const Duration(seconds: 2),
                                                      ),
                                                    );
                                                },
                                                floatingOverlay: !isWide,
                                                hasBottomNav: widget.bottomNavClearance > 0,
                                                onPickImage: _pickAndUploadImage,
                                                onOpenStickers: _openStickerSheet,
                                                onRemoveAttachment: (idx) {
                                                  setState(
                                                    () => _pendingAttachments.removeAt(idx),
                                                  );
                                                },
                                                onRemoveVideoClip: () {
                                                  setState(() => _pendingVideoClip = null);
                                                },
                                                onRemoveSystemAudioClip: () {
                                                  widget.controller.clearPendingCinemaAudio();
                                                  setState(() => _pendingSystemAudioClip = null);
                                                },
                                                systemAudioBridge:
                                                    widget.systemAudioBridge ??
                                                    widget.controller.systemAudioBridge,
                                                onCapturedSystemAudio: (clip) {
                                                  widget.controller.clearPendingCinemaAudio();
                                                  setState(() => _pendingSystemAudioClip = clip);
                                                },
                                                onClearSticker: () {
                                                  setState(() => _pendingSticker = null);
                                                },
                                                onPasteClipboard:
                                                    DesktopMediaBridge.isSupported
                                                        ? _handleDesktopPaste
                                                        : null,
                                                voiceBridge: widget.voiceBridge,
                                                voiceLocale: voiceLocale,
                                                onChangeVoiceLocale:
                                                    widget.controller.setVoiceLocale,
                                                voiceToggleTrigger:
                                                    widget.externalVoiceToggleTrigger ??
                                                        _voiceToggleTrigger,
                                                onSendVoiceClip: (
                                                  result, {
                                                  required urgent,
                                                  required doorNote,
                                                }) =>
                                                    _sendVoiceClip(
                                                  result,
                                                  urgent: urgent,
                                                  doorNote: doorNote,
                                                ),
                                                onAbort: () => unawaited(
                                                  widget.controller.abortActiveTurn(),
                                                ),
                                                onSend: ({
                                                  bool urgent = false,
                                                  bool doorNote = false,
                                                }) =>
                                                    _send(
                                                  urgent: urgent,
                                                  doorNote: doorNote,
                                                ),
                                              ),
                                            ),
                                          ),
                                        ),
                                      ),
                                    ),
                                  ),
                                ],
                              );

                              final timelineStack = LayoutBuilder(
                                builder: (context, timelineConstraints) {
                                  _handleTimelineViewportHeight(
                                    timelineConstraints.maxHeight,
                                  );
                                  return Stack(
                                    children: [
                                  ValueListenableBuilder<List<TimelineItem>>(
                                    valueListenable: widget.controller.timelineNotifier,
                                    builder: (context, items, _) {
                                      final hasMore = widget.controller.hasMoreHistory;
                                      final headerCount = hasMore ? 1 : 0;
                                      final latestUserId = _findLatestUserMessageId(items);
                                      final latestAssistantId =
                                          _findLatestAssistantMessageId(items);
                                      return ValueListenableBuilder<bool>(
                                        valueListenable:
                                            widget.controller.recallEvalModeNotifier,
                                        builder: (context, evalEnabled, _) {
                                          return ValueListenableBuilder<DoorStatus>(
                                            valueListenable: widget.controller.doorNotifier,
                                            builder: (context, door, _) =>
                                                ValueListenableBuilder<String?>(
                                              valueListenable:
                                                  widget.controller.activeSessionIdNotifier,
                                              builder: (context, activeSid, _) =>
                                                  ValueListenableBuilder<IdentityInfo>(
                                                valueListenable:
                                                    widget.controller.identityNotifier,
                                                builder: (context, identity, _) =>
                                                    ValueListenableBuilder<
                                                        ActivitySessionView?>(
                                                  valueListenable: widget
                                                      .controller.activeActivityNotifier,
                                                  builder: (context, activeAct, _) {
                                                    final topListPad = isWide
                                                        ? 28.0
                                                        : (widget.embedded
                                                            ? (widget.hasTopActivityBanner
                                                                ? 58.0
                                                                : MediaQuery.paddingOf(
                                                                          context,
                                                                        ).top +
                                                                    (isMacOs ? 88.0 : 68.0))
                                                            : (activeAct != null
                                                                ? 14.0
                                                                : MediaQuery.paddingOf(
                                                                          context,
                                                                        ).top +
                                                                    (isMacOs
                                                                        ? 88.0
                                                                        : 68.0)));
                                                    final bottomListPad = isWide
                                                        ? 28.0
                                                        : _mobileBottomListPadFor(
                                                            _mobileBottomControlsHeight,
                                                          );
                                                    return NotificationListener<
                                                        UserScrollNotification>(
                                                      onNotification: (_) {
                                                        if (!_didInitialScrollToBottom) {
                                                          _didInitialScrollToBottom = true;
                                                          _initialScrollInProgress = false;
                                                        }
                                                        return false;
                                                      },
                                                      child: ListView.builder(
                                                        controller: _scrollController,
                                                        padding: EdgeInsets.fromLTRB(
                                                          16,
                                                          topListPad,
                                                          16,
                                                          bottomListPad,
                                                        ),
                                                        itemCount:
                                                            headerCount + items.length + 1,
                                                        itemBuilder: (context, index) {
                                                          if (hasMore && index == 0) {
                                                            return Center(
                                                              child: TextButton(
                                                                key: const Key(
                                                                  'load_older_history_button',
                                                                ),
                                                                onPressed: _loadingOlder
                                                                    ? null
                                                                    : _loadOlder,
                                                                child: Text(
                                                                  _loadingOlder
                                                                      ? '加载中…'
                                                                      : '加载更早消息',
                                                                ),
                                                              ),
                                                            );
                                                          }
                                                          final msgIndex =
                                                              index - headerCount;
                                                          if (msgIndex == items.length) {
                                                            return ValueListenableBuilder<
                                                                ActiveTurnState?>(
                                                              valueListenable: widget
                                                                  .controller
                                                                  .activeTurnNotifier,
                                                              builder:
                                                                  (context, active, _) =>
                                                                      ValueListenableBuilder<
                                                                          TurnFailureState?>(
                                                                valueListenable: widget
                                                                    .controller
                                                                    .turnFailureNotifier,
                                                                builder: (
                                                                  context,
                                                                  failure,
                                                                  _,
                                                                ) =>
                                                                    ValueListenableBuilder<
                                                                        TurnSilenceNotice?>(
                                                                  valueListenable: widget
                                                                      .controller
                                                                      .turnSilenceNotifier,
                                                                  builder: (
                                                                    context,
                                                                    silence,
                                                                    _,
                                                                  ) =>
                                                                      ValueListenableBuilder<
                                                                          String?>(
                                                                    valueListenable: widget
                                                                        .controller
                                                                        .pendingModelSwitchNotifier,
                                                                    builder: (
                                                                      context,
                                                                      pendingModel,
                                                                      _,
                                                                    ) {
                                                                      final prevModel =
                                                                          _previousAssistantModel(
                                                                        items,
                                                                        items.length,
                                                                      );
                                                                      if (active != null) {
                                                                        final showPendingSwitch =
                                                                            pendingModel !=
                                                                                null &&
                                                                            pendingModel
                                                                                .isNotEmpty &&
                                                                            prevModel !=
                                                                                pendingModel;
                                                                        final bubble =
                                                                            ValueListenableBuilder<
                                                                                bool>(
                                                                          valueListenable:
                                                                              widget
                                                                                  .controller
                                                                                  .isAppForegroundNotifier,
                                                                          builder: (
                                                                            context,
                                                                            isForeground,
                                                                            _,
                                                                          ) =>
                                                                              StreamingAssistantBubble(
                                                                            active: active,
                                                                            isForeground:
                                                                                isForeground,
                                                                            profile: widget
                                                                                .controller
                                                                                .profileNotifier
                                                                                .value,
                                                                            onMotionStarted: () =>
                                                                                widget
                                                                                    .controller
                                                                                    .markTurnMotionStarted(
                                                                              active.turnId,
                                                                            ),
                                                                            onAbort: widget
                                                                                .controller
                                                                                .abortActiveTurn,
                                                                          ),
                                                                        );
                                                                        if (!showPendingSwitch) {
                                                                          return bubble;
                                                                        }
                                                                        return Column(
                                                                          mainAxisSize:
                                                                              MainAxisSize
                                                                                  .min,
                                                                          children: [
                                                                            ModelSwitchDivider(
                                                                              model:
                                                                                  pendingModel,
                                                                            ),
                                                                            bubble,
                                                                          ],
                                                                        );
                                                                      }

                                                                      if (items.isEmpty &&
                                                                          failure == null &&
                                                                          silence == null) {
                                                                        return Padding(
                                                                          padding:
                                                                              const EdgeInsets
                                                                                  .only(
                                                                            top: 96,
                                                                          ),
                                                                          child:
                                                                              _EmptyRoomState(
                                                                            door: door,
                                                                            residentName:
                                                                                identity
                                                                                    .residentName,
                                                                          ),
                                                                        );
                                                                      }
                                                                      if (failure == null &&
                                                                          silence == null) {
                                                                        return const SizedBox
                                                                            .shrink();
                                                                      }
                                                                      return Column(
                                                                        mainAxisSize:
                                                                            MainAxisSize
                                                                                .min,
                                                                        children: [
                                                                          if (silence !=
                                                                              null)
                                                                            SilenceLine(
                                                                              key: Key(
                                                                                'turn_silence_${silence.turnId}',
                                                                              ),
                                                                              seed: silence
                                                                                  .turnId,
                                                                              ownTime:
                                                                                  silence
                                                                                      .ownTime,
                                                                            ),
                                                                          if (failure !=
                                                                              null)
                                                                            ValueListenableBuilder<
                                                                                bool>(
                                                                              valueListenable:
                                                                                  widget
                                                                                      .controller
                                                                                      .retryingTurnNotifier,
                                                                              builder: (
                                                                                context,
                                                                                retrying,
                                                                                _,
                                                                              ) =>
                                                                                  FailureLine(
                                                                                failure:
                                                                                    failure,
                                                                                retrying:
                                                                                    retrying,
                                                                                onRetry: widget
                                                                                    .controller
                                                                                    .retryFailedTurn,
                                                                                onDismiss: () {
                                                                                  widget
                                                                                      .controller
                                                                                      .turnFailureNotifier
                                                                                      .value = null;
                                                                                },
                                                                              ),
                                                                            ),
                                                                        ],
                                                                      );
                                                                    },
                                                                  ),
                                                                ),
                                                              ),
                                                            );
                                                          }
                                                          final item = items[msgIndex];
                                                          final showDivider =
                                                              _shouldShowDateDivider(
                                                            items,
                                                            msgIndex,
                                                          );
                                                          final prevModel =
                                                              _previousAssistantModel(
                                                            items,
                                                            msgIndex,
                                                          );
                                                          final showModelSwitch =
                                                              item.isAssistant &&
                                                              !item.isSilence &&
                                                              !item.isMemoryTask &&
                                                              !item.isSystemNotice &&
                                                              item.model != null &&
                                                              item.model!.isNotEmpty &&
                                                              prevModel != null &&
                                                              prevModel != item.model;

                                                          Widget entry;
                                                          if (item.isShareOpened ||
                                                              item.isHubNoteOpened ||
                                                              item.isHubNoteAdded ||
                                                              item.isDoorNoteOpened ||
                                                              item.isCinemaRelay) {
                                                            entry = const SizedBox.shrink();
                                                          } else if (item.isWakeTrigger) {
                                                            if (item.isCinemaWakeTrigger) {
                                                              if (item.cinemaSnapshot !=
                                                                  null) {
                                                                entry =
                                                                    WakeCinemaSnapshotRow(
                                                                  key: Key(
                                                                    'wake_trigger_${item.id}',
                                                                  ),
                                                                  item: item,
                                                                  profile: widget.controller
                                                                      .profileNotifier.value,
                                                                  timelineListenable: widget
                                                                      .controller
                                                                      .timelineNotifier,
                                                                );
                                                              } else {
                                                                entry =
                                                                    const SizedBox.shrink();
                                                              }
                                                            } else {
                                                              entry = WakeTriggerRow(
                                                                key: Key(
                                                                  'wake_trigger_${item.id}',
                                                                ),
                                                                item: item,
                                                              );
                                                            }
                                                          } else if (item.retracted) {
                                                            entry = RetractedMessageRow(
                                                              item: item,
                                                              residentName:
                                                                  identity.residentName,
                                                            );
                                                          } else if (item.isMemoryTask) {
                                                            entry =
                                                                MemoryTaskRow(item: item);
                                                          } else if (item.isSilence) {
                                                            entry = (item.isSilentWake &&
                                                                    item.wakeCategories
                                                                        .isNotEmpty)
                                                                ? WakeActivityLine(
                                                                    key: Key(
                                                                      'wake_activity_${item.id}',
                                                                    ),
                                                                    item: item,
                                                                  )
                                                                : SilenceLine(
                                                                    key: Key(
                                                                      'silence_item_${item.id}',
                                                                    ),
                                                                    seed: item.id,
                                                                    ownTime: item.ownTime ||
                                                                        item.kind ==
                                                                            'wake' ||
                                                                        item.kind ==
                                                                            'silence',
                                                                  );
                                                          } else if (item.isSystemNotice) {
                                                            entry =
                                                                SystemNoticeRow(item: item);
                                                          } else {
                                                            final isInActiveSession =
                                                                activeSid == null ||
                                                                    activeSid.isEmpty ||
                                                                    item.sessionId.isEmpty ||
                                                                    item.sessionId ==
                                                                        activeSid;
                                                            final hasSubsequentInSession =
                                                                isInActiveSession &&
                                                                    item.sessionId
                                                                        .isNotEmpty &&
                                                                    items
                                                                        .skip(msgIndex + 1)
                                                                        .any(
                                                                          (next) =>
                                                                              next.sessionId ==
                                                                                  item.sessionId &&
                                                                              next.seq >
                                                                                  item.seq &&
                                                                              !next
                                                                                  .isShareOpened &&
                                                                              !next
                                                                                  .isHubNoteOpened &&
                                                                              !next
                                                                                  .isHubNoteAdded &&
                                                                              !next
                                                                                  .isDoorNoteOpened,
                                                                        );
                                                            final prevVisibleItem =
                                                                msgIndex > 0
                                                                    ? items[msgIndex - 1]
                                                                    : null;
                                                            final isNewTurn =
                                                                item.isUser &&
                                                                    !showDivider &&
                                                                    prevVisibleItem !=
                                                                        null &&
                                                                    prevVisibleItem
                                                                        .isAssistant;
                                                            entry = MessageBubbleRow(
                                                              item: item,
                                                              controller: widget.controller,
                                                              showRecallBar: evalEnabled,
                                                              isLatestUserMessage:
                                                                  item.id == latestUserId,
                                                              isLatestAssistantMessage:
                                                                  item.id ==
                                                                      latestAssistantId,
                                                              isInActiveSession:
                                                                  isInActiveSession,
                                                              hasSubsequentInSession:
                                                                  hasSubsequentInSession,
                                                              isNewTurn: isNewTurn,
                                                              doorState: door.state,
                                                              voiceBridge:
                                                                  widget.voiceBridge,
                                                            );
                                                          }

                                                          if (!showDivider &&
                                                              !showModelSwitch) {
                                                            return entry;
                                                          }
                                                          return Column(
                                                            mainAxisSize: MainAxisSize.min,
                                                            children: [
                                                              if (showDivider)
                                                                TimelineDateDivider(
                                                                  epochMs: item.createdAt,
                                                                ),
                                                              if (showModelSwitch)
                                                                ModelSwitchDivider(
                                                                  model: item.model!,
                                                                ),
                                                              entry,
                                                            ],
                                                          );
                                                        },
                                                      ),
                                                    );
                                                  },
                                                ),
                                              ),
                                            ),
                                          );
                                        },
                                      );
                                    },
                                  ),
                                  if (isWide)
                                    Positioned(
                                      top: 0,
                                      left: 0,
                                      right: 0,
                                      height: 36,
                                      child: IgnorePointer(
                                        child: DecoratedBox(
                                          decoration: BoxDecoration(
                                            gradient: LinearGradient(
                                              begin: Alignment.topCenter,
                                              end: Alignment.bottomCenter,
                                              colors: [
                                                colors.mineralCanvas,
                                                colors.mineralCanvas
                                                    .withValues(alpha: 0.8),
                                                colors.mineralCanvas
                                                    .withValues(alpha: 0.0),
                                              ],
                                              stops: const [0.0, 0.58, 1.0],
                                            ),
                                          ),
                                        ),
                                      ),
                                    ),
                                  Positioned(
                                    left: 0,
                                    right: 0,
                                    bottom: 0,
                                    height: isWide
                                        ? 22.0
                                        : widget.bottomNavClearance +
                                            math.max(78.0, _mobileBottomControlsHeight + 16.0),
                                    child: IgnorePointer(
                                      child: DecoratedBox(
                                        decoration: BoxDecoration(
                                          gradient: LinearGradient(
                                            begin: Alignment.topCenter,
                                            end: Alignment.bottomCenter,
                                            colors: isWide
                                                ? [
                                                    colors.mineralCanvas
                                                        .withValues(alpha: 0.0),
                                                    colors.mineralCanvas,
                                                  ]
                                                : [
                                                    colors.mineralCanvas
                                                        .withValues(alpha: 0.0),
                                                    colors.mineralCanvas
                                                        .withValues(alpha: 0.45),
                                                    colors.mineralCanvas
                                                        .withValues(alpha: 0.82),
                                                    colors.mineralCanvas
                                                        .withValues(alpha: 0.96),
                                                  ],
                                            stops: isWide
                                                ? null
                                                : const [0.0, 0.35, 0.72, 1.0],
                                          ),
                                        ),
                                      ),
                                    ),
                                  ),
                                  if (_showScrollToBottom && isWide)
                                    Positioned(
                                      right: 20,
                                      bottom: 14,
                                      child: Material(
                                        color: colors.letterSurface,
                                        shape: RoundedRectangleBorder(
                                          borderRadius: BorderRadius.circular(9),
                                          side: BorderSide(color: colors.hairline),
                                        ),
                                        child: InkWell(
                                          key: const Key('scroll_to_bottom_button'),
                                          borderRadius: BorderRadius.circular(9),
                                          onTap: _scrollToBottom,
                                          child: Padding(
                                            padding: const EdgeInsets.symmetric(
                                              horizontal: 12,
                                              vertical: 6,
                                            ),
                                            child: Row(
                                              mainAxisSize: MainAxisSize.min,
                                              children: [
                                                Icon(
                                                  PhosphorIconsLight.arrowDown,
                                                  size: 14,
                                                  color: colors.inkDeep,
                                                ),
                                                const SizedBox(width: 4),
                                                Text(
                                                  '回到底部',
                                                  style: TextStyle(
                                                    fontSize: 12,
                                                    fontWeight: FontWeight.w500,
                                                    color: colors.inkDeep,
                                                  ),
                                                ),
                                              ],
                                            ),
                                          ),
                                        ),
                                      ),
                                    ),
                                  if (!isWide)
                                    Positioned(
                                      left: 0,
                                      right: 0,
                                      bottom: widget.bottomNavClearance,
                                      child: Column(
                                        mainAxisSize: MainAxisSize.min,
                                        children: [
                                          if (_showScrollToBottom)
                                            Padding(
                                              padding: const EdgeInsets.only(bottom: 8),
                                              child: Center(
                                                child: Material(
                                                  color: colors.letterSurface
                                                      .withValues(alpha: 0.9),
                                                  elevation: 2,
                                                  shadowColor: Colors.black
                                                      .withValues(alpha: 0.08),
                                                  shape: CircleBorder(
                                                    side: BorderSide(color: colors.hairline),
                                                  ),
                                                  clipBehavior: Clip.antiAlias,
                                                  child: InkWell(
                                                    key: const Key('scroll_to_bottom_button'),
                                                    customBorder: const CircleBorder(),
                                                    onTap: _scrollToBottom,
                                                    child: SizedBox(
                                                      width: 34,
                                                      height: 34,
                                                      child: Icon(
                                                        PhosphorIconsLight.arrowDown,
                                                        size: 16,
                                                        color: colors.inkDeep,
                                                      ),
                                                    ),
                                                  ),
                                                ),
                                              ),
                                            ),
                                          _MeasureSize(
                                            onChange: (size) =>
                                                _handleMobileBottomControlsHeight(
                                              size.height,
                                            ),
                                            child: bottomControls,
                                          ),
                                        ],
                                      ),
                                    ),
                                ],
                                  );
                                },
                              );

                              if (!isWide) {
                                return timelineStack;
                              }
                              return Column(
                                children: [
                                  Expanded(child: timelineStack),
                                  bottomControls,
                                ],
                              );
                            },
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ],
            ),
                    if (!isWide)
                      Positioned(
                        top: 0,
                        left: 0,
                        right: 0,
                        child: ValueListenableBuilder<DoorStatus>(
                          valueListenable: widget.controller.doorNotifier,
                          builder: (context, door, _) => ValueListenableBuilder<bool>(
                            valueListenable: widget.controller.showReconnectingHintNotifier,
                            builder: (context, showHint, _) =>
                                ValueListenableBuilder<ActivitySessionView?>(
                              valueListenable: widget.controller.activeActivityNotifier,
                              builder: (context, activity, _) => MobileFloatingHeader(
                                door: door,
                                showReconnectingHint: showHint,
                                activeActivity: activity,
                                rightButtonKey: _rightActivityAnchorKey,
                                suppressTopSafeClearance: widget.hasTopActivityBanner,
                                onOpenLeftDrawer: widget.onOpenMobileStatus ??
                                    () => _scaffoldKey.currentState?.openDrawer(),
                                onOpenRightDrawer: widget.onOpenRightActivity ??
                                    () => _scaffoldKey.currentState?.openEndDrawer(),
                              ),
                            ),
                          ),
                        ),
                      ),
                    if (!widget.embedded && isWide && !_showDesktopSidebar)
                      Positioned(
                        top: 10,
                        left: isMacOs ? 76 : 12,
                        child: IconButton(
                          key: const Key('left_drawer_button'),
                          tooltip: '展开侧边栏 (⌘\\)',
                          icon: Icon(
                            PhosphorIconsLight.sidebarSimple,
                            size: 19,
                            color: colors.inkQuiet,
                          ),
                          onPressed: () => setState(() => _showDesktopSidebar = true),
                        ),
                      ),
                    if (!widget.embedded && isWide)
                      Positioned(
                        top: 10,
                        right: 12,
                        child: KeyedSubtree(
                          key: _rightActivityAnchorKey,
                          child: ValueListenableBuilder<ActivitySessionView?>(
                            valueListenable: widget.controller.activeActivityNotifier,
                            builder: (context, activity, _) => IconButton(
                              key: const Key('right_drawer_button'),
                              tooltip: '最近活动',
                              icon: Stack(
                                clipBehavior: Clip.none,
                                children: [
                                  Icon(
                                    activity != null
                                        ? PhosphorIconsLight.filmStrip
                                        : PhosphorIconsLight.squaresFour,
                                    size: 19,
                                    color: colors.inkQuiet,
                                  ),
                                  if (activity != null)
                                    Positioned(
                                      right: -2,
                                      top: -2,
                                      child: Container(
                                        width: 7,
                                        height: 7,
                                        decoration: BoxDecoration(
                                          color: colors.statusSuccess,
                                          shape: BoxShape.circle,
                                        ),
                                      ),
                                    ),
                                ],
                              ),
                              onPressed: () => unawaited(
                                showActivityPopover(
                                  context,
                                  anchorKey: _rightActivityAnchorKey,
                                  controller: widget.controller,
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
    );

    if (widget.embedded) {
      return chatBody;
    }

    return PsyberLinkScope(
      onOpenLink: (url) => unawaited(
        openPsyberLink(context, widget.controller, url),
      ),
      child: CallbackShortcuts(
      bindings: <ShortcutActivator, VoidCallback>{
        SingleActivator(
          LogicalKeyboardKey.comma,
          meta: isMacOs,
          control: !isMacOs,
        ): _toggleSettings,
        SingleActivator(
          LogicalKeyboardKey.backslash,
          meta: isMacOs,
          control: !isMacOs,
        ): () {
          if (isWide) {
            setState(() => _showDesktopSidebar = !_showDesktopSidebar);
          }
        },
        SingleActivator(
          LogicalKeyboardKey.keyM,
          meta: isMacOs,
          control: !isMacOs,
          shift: true,
        ): () {
          _voiceToggleTrigger.value += 1;
        },
      },
      child: Focus(
        autofocus: true,
        child: Scaffold(
          key: _scaffoldKey,
          drawer: isWide
              ? null
              : LeftArchiveDrawer(
                  controller: widget.controller,
                  onOpenSettings: _toggleSettings,
                  onOpenModelSettings: () => _openSettings(
                    initialSection: SettingsSection.modelUsage,
                  ),
                  imagePicker: widget.imagePicker,
                ),
          endDrawer: isWide
              ? null
              : RightActivityDrawer(
                  controller: widget.controller,
                ),
          body: Row(
            children: [
              if (isWide && _showDesktopSidebar)
                LeftArchiveSidebar(
                  controller: widget.controller,
                  onOpenSettings: _toggleSettings,
                  onOpenModelSettings: () => _openSettings(
                    initialSection: SettingsSection.modelUsage,
                  ),
                  onCollapse: () => setState(() => _showDesktopSidebar = false),
                  imagePicker: widget.imagePicker,
                ),
              Expanded(child: chatBody),
            ],
          ),
        ),
      ),
    ),
    );
  }
}

class _EmptyRoomState extends StatelessWidget {
  const _EmptyRoomState({required this.door, this.residentName});

  final DoorStatus door;
  final String? residentName;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final subject = (residentName != null && residentName!.trim().isNotEmpty)
        ? residentName!.trim()
        : 'Psyber';
    return Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              door.state.isDoorNoteMode ? '门关着，屋里安静得很。' : '门刚推开，屋里还没落笔。',
              style: PsyberTheme.editorialSerif.copyWith(
                fontSize: 17,
                color: colors.inkQuiet,
              ),
            ),
            const SizedBox(height: 6),
            Text(
              door.state.isDoorNoteMode
                  ? '可以在下方塞一张纸条，等$subject想看的时候再看。'
                  : '随便打个招呼，或者先送一张贴纸开始认识。',
              style: TextStyle(fontSize: 13, color: colors.inkFaint),
              textAlign: TextAlign.center,
            ),
          ],
        ),
      ),
    );
  }
}

/// 轻量布局尺寸监听，用于同步移动端悬浮输入台的实际高度到列表底部留白。
class _MeasureSize extends SingleChildRenderObjectWidget {
  const _MeasureSize({required this.onChange, required super.child});

  final ValueChanged<Size> onChange;

  @override
  RenderObject createRenderObject(BuildContext context) =>
      _RenderMeasureSize(onChange);

  @override
  void updateRenderObject(
      BuildContext context, _RenderMeasureSize renderObject) {
    renderObject.onChange = onChange;
  }
}

class _RenderMeasureSize extends RenderProxyBox {
  _RenderMeasureSize(this.onChange);

  ValueChanged<Size> onChange;
  Size? _lastSize;

  @override
  void performLayout() {
    super.performLayout();
    final nextSize = child?.size;
    if (nextSize == null || nextSize == _lastSize) return;
    _lastSize = nextSize;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (attached) onChange(nextSize);
    });
  }
}
