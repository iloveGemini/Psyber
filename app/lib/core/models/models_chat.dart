part of 'models.dart';

@immutable
class StickerView {
  const StickerView({
    required this.id,
    required this.label,
    required this.url,
    this.description = '',
    this.pack = 'default',
    this.useCount = 0,
    this.userUseCount = 0,
    this.userLastUsedAt,
  });

  final String id;
  final String label;
  final String url;
  final String description;
  final String pack;
  final int useCount;
  final int userUseCount;
  final int? userLastUsedAt;

  factory StickerView.fromJson(Map<String, dynamic> json) {
    return StickerView(
      id: json['id'] as String? ?? '',
      label: json['label'] as String? ?? '',
      url: json['url'] as String? ?? '',
      description: json['description'] as String? ?? '',
      pack: json['pack'] as String? ?? 'default',
      useCount: (json['useCount'] as num?)?.toInt() ?? 0,
      userUseCount: (json['userUseCount'] as num?)?.toInt() ?? 0,
      userLastUsedAt: (json['userLastUsedAt'] as num?)?.toInt(),
    );
  }
}

@immutable
class AtmosphereSpec {
  const AtmosphereSpec({
    required this.tone,
    required this.intensity,
    required this.durationSec,
  });

  /// warm / cool / dim / bright / neutral
  final String tone;

  /// subtle / noticeable
  final String intensity;
  final int durationSec;

  factory AtmosphereSpec.fromJson(Map<String, dynamic> json) {
    return AtmosphereSpec(
      tone: json['tone'] as String? ?? 'neutral',
      intensity: json['intensity'] as String? ?? 'subtle',
      durationSec: ((json['durationSec'] as num?)?.toInt() ?? 15).clamp(3, 120),
    );
  }
}

@immutable
class InlineImageView {
  const InlineImageView({
    required this.hash,
    required this.url,
  });

  final String hash;
  final String url;

  factory InlineImageView.fromJson(Map<String, dynamic> json) {
    return InlineImageView(
      hash: (json['hash'] as String? ?? '').trim(),
      url: (json['url'] as String? ?? '').trim(),
    );
  }
}

@immutable
class ExpressionPayload {
  const ExpressionPayload({
    this.haptic,
    this.atmosphere,
    this.motion,
    this.sticker,
    this.image,
  });

  final String? haptic;
  final AtmosphereSpec? atmosphere;
  final String? motion;
  final StickerView? sticker;
  final InlineImageView? image;

  factory ExpressionPayload.fromJson(Map<String, dynamic> json) {
    final rawAtm = json['atmosphere'];
    final rawSticker = json['sticker'];
    final rawImage = json['image'];
    final parsedImage = rawImage is Map<String, dynamic>
        ? InlineImageView.fromJson(rawImage)
        : null;
    return ExpressionPayload(
      haptic: json['haptic'] as String?,
      atmosphere: rawAtm is Map<String, dynamic>
          ? AtmosphereSpec.fromJson(rawAtm)
          : null,
      motion: json['motion'] as String?,
      sticker: rawSticker is Map<String, dynamic>
          ? StickerView.fromJson(rawSticker)
          : null,
      image: parsedImage != null && parsedImage.hash.isNotEmpty && parsedImage.url.isNotEmpty
          ? parsedImage
          : null,
    );
  }
}

@immutable
class ToolSummaryItem {
  const ToolSummaryItem({
    required this.name,
    required this.label,
    required this.ok,
    this.kind = 'general',
    this.screenshotUrl,
    this.previewImageUrl,
    this.previewAudioUrl,
    this.previewDurationSec,
    this.reason,
    this.detail,
  });

  final String name;
  final String label;
  final bool ok;
  final String kind;
  final String? screenshotUrl;
  final String? previewImageUrl;
  final String? previewAudioUrl;
  final int? previewDurationSec;
  final String? reason;
  final String? detail;

  bool get isScreen => kind == 'screen' || name == 'look_at_screen';
  bool get isAudio => kind == 'audio';
  bool get isCinemaFrame => name == 'cinema.get_frame_at';
  bool get isMusicListen => name == 'music_listen';
  bool get hasPreviewImage => (previewImageUrl?.trim().isNotEmpty ?? false);
  bool get hasPreviewAudio => (previewAudioUrl?.trim().isNotEmpty ?? false);
  bool get isStandaloneCard =>
      isScreen ||
      isAudio ||
      (isCinemaFrame && (hasPreviewImage || hasPreviewAudio)) ||
      (isMusicListen && hasPreviewAudio);

  factory ToolSummaryItem.fromJson(Map<String, dynamic> json) {
    final rawDetail = json['detail'] as String?;
    return ToolSummaryItem(
      name: json['name'] as String? ?? '',
      label: json['label'] as String? ?? '',
      ok: json['ok'] != false,
      kind: json['kind'] as String? ?? 'general',
      screenshotUrl: json['screenshotUrl'] as String?,
      previewImageUrl: json['previewImageUrl'] as String?,
      previewAudioUrl: json['previewAudioUrl'] as String?,
      previewDurationSec: (json['previewDurationSec'] as num?)?.toInt(),
      reason: json['reason'] as String?,
      detail: rawDetail != null && rawDetail.trim().isNotEmpty ? rawDetail.trim() : null,
    );
  }
}

@immutable
class ToolProgressItem {
  const ToolProgressItem({
    required this.callId,
    required this.name,
    required this.label,
    required this.status,
    this.kind = 'general',
    this.step,
    this.screenshotUrl,
    this.previewImageUrl,
    this.previewAudioUrl,
    this.previewDurationSec,
    this.reason,
    this.detail,
  });

  final String callId;
  final String name;
  final String label;
  final String status;
  final String kind;
  final int? step;
  final String? screenshotUrl;
  final String? previewImageUrl;
  final String? previewAudioUrl;
  final int? previewDurationSec;
  final String? reason;
  final String? detail;

  bool get isScreen => kind == 'screen' || name == 'look_at_screen';
  bool get isAudio => kind == 'audio';
  bool get isCinemaFrame => name == 'cinema.get_frame_at';
  bool get isMusicListen => name == 'music_listen';
  bool get hasPreviewImage => (previewImageUrl?.trim().isNotEmpty ?? false);
  bool get hasPreviewAudio => (previewAudioUrl?.trim().isNotEmpty ?? false);
  bool get isStandaloneCard =>
      isScreen ||
      isAudio ||
      (isCinemaFrame && (status == 'running' || hasPreviewImage || hasPreviewAudio)) ||
      (isMusicListen && (status == 'running' || hasPreviewAudio));

  factory ToolProgressItem.fromJson(Map<String, dynamic> json) {
    final rawDetail = json['detail'] as String?;
    return ToolProgressItem(
      callId: json['callId'] as String? ?? '',
      name: json['name'] as String? ?? '',
      label: json['label'] as String? ?? (json['name'] as String? ?? ''),
      status: json['status'] as String? ?? 'running',
      kind: json['kind'] as String? ?? 'general',
      step: (json['step'] as num?)?.toInt(),
      screenshotUrl: json['screenshotUrl'] as String?,
      previewImageUrl: json['previewImageUrl'] as String?,
      previewAudioUrl: json['previewAudioUrl'] as String?,
      previewDurationSec: (json['previewDurationSec'] as num?)?.toInt(),
      reason: json['reason'] as String?,
      detail: rawDetail != null && rawDetail.trim().isNotEmpty ? rawDetail.trim() : null,
    );
  }
}

@immutable
class TurnJournalStep {
  const TurnJournalStep({
    required this.step,
    this.thinking = '',
    this.progressTools = const <ToolProgressItem>[],
    this.summaryTools = const <ToolSummaryItem>[],
  });

  final int step;
  final String thinking;
  final List<ToolProgressItem> progressTools;
  final List<ToolSummaryItem> summaryTools;

  TurnJournalStep copyWith({
    String? thinking,
    List<ToolProgressItem>? progressTools,
    List<ToolSummaryItem>? summaryTools,
  }) {
    return TurnJournalStep(
      step: step,
      thinking: thinking ?? this.thinking,
      progressTools: progressTools ?? this.progressTools,
      summaryTools: summaryTools ?? this.summaryTools,
    );
  }

  factory TurnJournalStep.fromJson(Map<String, dynamic> json) {
    final rawTools = json['tools'];
    final tools = <ToolSummaryItem>[];
    if (rawTools is List<dynamic>) {
      for (final item in rawTools) {
        if (item is Map<String, dynamic>) {
          tools.add(ToolSummaryItem.fromJson(item));
        }
      }
    }
    return TurnJournalStep(
      step: (json['step'] as num?)?.toInt() ?? 0,
      thinking: json['thinking'] as String? ?? '',
      summaryTools: tools,
    );
  }
}

@immutable
class VideoClipInfo {
  const VideoClipInfo({
    required this.durationSec,
    required this.frameHashes,
    this.mediaHash,
    this.mimeType,
  });

  final double durationSec;
  final List<String> frameHashes;
  final String? mediaHash;
  final String? mimeType;

  bool get hasRawVideo => mediaHash != null && mediaHash!.isNotEmpty;

  factory VideoClipInfo.fromJson(Map<String, dynamic> json) {
    final rawHashes = json['frameHashes'];
    final hashes = <String>[];
    if (rawHashes is List<dynamic>) {
      for (final h in rawHashes) {
        if (h is String && h.isNotEmpty) hashes.add(h);
      }
    }
    final rawMediaHash = json['mediaHash'];
    final mediaHash = rawMediaHash is String && rawMediaHash.trim().isNotEmpty
        ? rawMediaHash.trim()
        : null;
    final rawMimeType = json['mimeType'];
    final mimeType = rawMimeType is String && rawMimeType.trim().isNotEmpty
        ? rawMimeType.trim()
        : null;
    return VideoClipInfo(
      durationSec: (json['durationSec'] as num?)?.toDouble() ?? 0.0,
      frameHashes: hashes,
      mediaHash: mediaHash,
      mimeType: mimeType,
    );
  }

  Map<String, dynamic> toJson() => {
        'durationSec': durationSec,
        'frameHashes': frameHashes,
        if (mediaHash != null && mediaHash!.isNotEmpty) 'mediaHash': mediaHash,
        if (mimeType != null && mimeType!.isNotEmpty) 'mimeType': mimeType,
      };
}

@immutable
class VoiceClipInfo {
  const VoiceClipInfo({
    required this.mediaHash,
    required this.durationSec,
    this.mimeType = 'audio/mp4',
    this.source = 'mic',
  });

  final String mediaHash;
  final double durationSec;
  final String mimeType;
  final String source;

  bool get isSystemAudio => source == 'system_audio';

  factory VoiceClipInfo.fromJson(Map<String, dynamic> json) {
    final rawSource = (json['source'] as String? ?? 'mic').trim();
    return VoiceClipInfo(
      mediaHash: (json['mediaHash'] as String? ?? '').trim(),
      durationSec: (json['durationSec'] as num?)?.toDouble() ?? 0.0,
      mimeType: (json['mimeType'] as String? ?? 'audio/mp4').trim(),
      source: rawSource == 'system_audio' ? 'system_audio' : 'mic',
    );
  }

  Map<String, dynamic> toJson() => {
        'mediaHash': mediaHash,
        'durationSec': durationSec,
        'mimeType': mimeType,
        if (isSystemAudio) 'source': source,
      };
}

@immutable
class ContextUsageInfo {
  const ContextUsageInfo({
    required this.usedTokens,
    required this.limitTokens,
    required this.ratio,
  });

  final int usedTokens;
  final int limitTokens;
  final double ratio;

  factory ContextUsageInfo.fromJson(Map<String, dynamic> json) {
    return ContextUsageInfo(
      usedTokens: (json['usedTokens'] as num?)?.toInt() ?? 0,
      limitTokens: (json['limitTokens'] as num?)?.toInt() ?? 150000,
      ratio: ((json['ratio'] as num?)?.toDouble() ?? 0.0).clamp(0.0, 1.0),
    );
  }
}

@immutable
class TurnFailureState {
  const TurnFailureState({
    required this.code,
    required this.message,
    required this.retryable,
    this.turnId,
  });

  final String? turnId;
  final String code;
  final String message;
  final bool retryable;
}

@immutable
class TurnSilenceNotice {
  const TurnSilenceNotice({
    required this.turnId,
    required this.ownTime,
    required this.createdAt,
  });

  final String turnId;
  final bool ownTime;
  final int createdAt;
}

@immutable
class WrapUpResult {
  const WrapUpResult({
    required this.oldSessionId,
    required this.newSessionId,
    required this.queued,
    this.wrapped = false,
  });

  final String oldSessionId;
  final String newSessionId;
  final bool queued;
  final bool wrapped;

  factory WrapUpResult.fromJson(Map<String, dynamic> json) {
    return WrapUpResult(
      oldSessionId: json['oldSessionId'] as String? ?? '',
      newSessionId: json['newSessionId'] as String? ?? '',
      queued: json['queued'] == true,
      wrapped: json['wrapped'] == true,
    );
  }
}

@immutable
class ShareCardItem {
  const ShareCardItem({
    required this.id,
    required this.title,
    required this.content,
    this.images = const <String>[],
    this.createdAt = 0,
    this.openedAt,
  });

  final String id;
  final String title;
  final String content;
  final List<String> images;
  final int createdAt;
  final int? openedAt;

  bool get isOpened => openedAt != null;

  ShareCardItem copyWith({int? openedAt}) {
    return ShareCardItem(
      id: id,
      title: title,
      content: content,
      images: images,
      createdAt: createdAt,
      openedAt: openedAt ?? this.openedAt,
    );
  }

  factory ShareCardItem.fromJson(Map<String, dynamic> json) {
    final rawImages = json['images'];
    return ShareCardItem(
      id: json['id'] as String? ?? '',
      title: json['title'] as String? ?? '分享',
      content: json['content'] as String? ?? '',
      images: rawImages is List
          ? rawImages.whereType<String>().toList(growable: false)
          : const <String>[],
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      openedAt: (json['openedAt'] as num?)?.toInt(),
    );
  }
}

@immutable
class MessageBlock {
  const MessageBlock.text(this.text)
      : type = 'text',
        sticker = null,
        image = null;

  const MessageBlock.sticker(this.sticker)
      : type = 'sticker',
        text = '',
        image = null;

  const MessageBlock.image(this.image)
      : type = 'image',
        text = '',
        sticker = null;

  final String type;
  final String text;
  final StickerView? sticker;
  final InlineImageView? image;

  bool get isText => type == 'text';
  bool get isSticker => type == 'sticker' && sticker != null;
  bool get isImage => type == 'image' && image != null;

  static MessageBlock? fromJson(Map<String, dynamic> json) {
    final type = json['type'] as String? ?? '';
    if (type == 'text') {
      final text = json['text'] as String? ?? '';
      if (text.isEmpty) return null;
      return MessageBlock.text(text);
    }
    if (type == 'sticker') {
      final id = json['id'] as String? ?? '';
      if (id.isEmpty) return null;
      return MessageBlock.sticker(
        StickerView(
          id: id,
          label: json['label'] as String? ?? id,
          url: json['url'] as String? ?? '',
        ),
      );
    }
    if (type == 'image') {
      final hash = (json['hash'] as String? ?? '').trim();
      final url = (json['url'] as String? ?? '').trim();
      if (hash.isEmpty || url.isEmpty) return null;
      return MessageBlock.image(InlineImageView(hash: hash, url: url));
    }
    return null;
  }
}

@immutable
class TimelineItem {
  const TimelineItem({
    required this.id,
    required this.seq,
    required this.sessionId,
    required this.role,
    required this.kind,
    required this.content,
    required this.createdAt,
    this.turnId,
    this.clientMessageId,
    this.groupId,
    this.version = 1,
    this.versionCount = 1,
    this.activity,
    this.thinking,
    this.attachments = const <String>[],
    this.sticker,
    this.blocks = const <MessageBlock>[],
    this.expressions = const <ExpressionPayload>[],
    this.shares = const <ShareCardItem>[],
    this.deskCards = const <DeskCardItem>[],
    this.musicHandovers = const <MusicHandoverView>[],
    this.drawerRequests = const <DrawerAccessRequestItem>[],
    this.scheduleCards = const <ScheduleCardItem>[],
    this.cinemaProposals = const <CinemaCharacterProposal>[],
    this.watchInvites = const <WatchInviteCardItem>[],
    this.userShare,
    this.toolSummary = const <ToolSummaryItem>[],
    this.journalSteps = const <TurnJournalStep>[],
    this.model,
    this.videoClip,
    this.voiceClip,
    this.attachmentDigest,
    this.attachmentDigestStatus,
    this.cinemaSnapshot,
    this.cinemaDigest,
    this.cinemaDigestStatus,
    this.recallCount,
    this.aborted = false,
    this.retracted = false,
    this.retractedBy,
    this.urgent = false,
    this.openedAt,
    this.readByResident = false,
    this.wakePhrase,
    this.silent = false,
    this.ownTime = false,
    this.wakeCategories = const <String>[],
  });

  final String id;
  final int seq;
  final String sessionId;
  final String? turnId;
  final String? clientMessageId;
  final String? groupId;
  final int version;
  final int versionCount;
  final String? activity;
  final String role;
  final String kind;
  final String content;
  final String? thinking;
  final List<String> attachments;
  final StickerView? sticker;
  final List<MessageBlock> blocks;
  final List<ExpressionPayload> expressions;
  final List<ShareCardItem> shares;
  final List<DeskCardItem> deskCards;
  final List<MusicHandoverView> musicHandovers;
  final List<DrawerAccessRequestItem> drawerRequests;
  final List<ScheduleCardItem> scheduleCards;
  final List<CinemaCharacterProposal> cinemaProposals;
  final List<WatchInviteCardItem> watchInvites;
  final UserShareCardItem? userShare;
  final List<ToolSummaryItem> toolSummary;
  final List<TurnJournalStep> journalSteps;
  final String? model;
  final VideoClipInfo? videoClip;
  final VoiceClipInfo? voiceClip;
  final String? attachmentDigest;
  final String? attachmentDigestStatus;
  final CinemaTurnSnapshot? cinemaSnapshot;
  final String? cinemaDigest;
  final String? cinemaDigestStatus;
  final int? recallCount;
  final bool aborted;
  final bool retracted;
  final String? retractedBy;
  final bool urgent;
  final int? openedAt;
  final bool readByResident;
  final String? wakePhrase;
  final bool silent;
  final bool ownTime;
  final List<String> wakeCategories;
  final int createdAt;

  bool get isWakeTrigger => kind == 'wake_trigger';
  bool get isCinemaWakeTrigger =>
      isWakeTrigger &&
      (content.contains('一起看《') || wakePhrase == '一起看视频时醒的');
  bool get isCinemaRelay => kind == 'cinema_relay';
  bool get isSilentWake => kind == 'wake' && silent;
  bool get isUser => role == 'user' && !isWakeTrigger && !isCinemaRelay;
  bool get isAssistant => role == 'assistant';
  bool get isDoorNote => kind == 'door_note';
  bool get isOpened => openedAt != null;
  bool get isMemoryTask => kind == 'memory_task';
  bool get isSilence => kind == 'silence' || isSilentWake;
  bool get isShareOpened => kind == 'share.opened';
  bool get isHubNoteOpened => kind == 'hub.note.opened';
  bool get isHubNoteAdded => kind == 'hub.note.added';
  bool get isDoorNoteOpened => kind == 'door_note.opened';
  bool get isSystemNotice =>
      role == 'system' ||
      kind == 'door.updated' ||
      kind == 'mood.updated' ||
      kind == 'avatar.updated' ||
      kind == 'privacy.peeked' ||
      kind == 'relationship.departed' ||
      kind == 'activity_event';

  factory TimelineItem.fromJson(Map<String, dynamic> json) {
    final meta = json['metadata'];
    final metaMap = meta is Map<String, dynamic> ? meta : const <String, dynamic>{};
    final rawSticker = json['sticker'];
    final rawBlocks = json['blocks'] ?? metaMap['blocks'];
    final blocks = <MessageBlock>[];
    if (rawBlocks is List<dynamic>) {
      for (final item in rawBlocks) {
        if (item is Map<String, dynamic>) {
          final parsed = MessageBlock.fromJson(item);
          if (parsed != null) blocks.add(parsed);
        }
      }
    }
    final rawExprs = json['expressions'] ?? metaMap['expressions'];
    final expressions = <ExpressionPayload>[];
    if (rawExprs is List<dynamic>) {
      for (final item in rawExprs) {
        if (item is Map<String, dynamic>) {
          expressions.add(ExpressionPayload.fromJson(item));
        }
      }
    }
    final rawTools = json['toolSummary'] ?? metaMap['toolSummary'];
    final toolSummary = <ToolSummaryItem>[];
    if (rawTools is List<dynamic>) {
      for (final item in rawTools) {
        if (item is Map<String, dynamic>) {
          toolSummary.add(ToolSummaryItem.fromJson(item));
        }
      }
    }
    final rawJournalSteps = json['journalSteps'] ?? metaMap['journalSteps'];
    final journalSteps = <TurnJournalStep>[];
    if (rawJournalSteps is List<dynamic>) {
      for (final item in rawJournalSteps) {
        if (item is Map<String, dynamic>) {
          journalSteps.add(TurnJournalStep.fromJson(item));
        }
      }
    }
    final rawAttachments = json['attachments'] ?? metaMap['attachments'];
    final attachments = <String>[];
    if (rawAttachments is List<dynamic>) {
      for (final a in rawAttachments) {
        if (a is String && a.isNotEmpty) {
          attachments.add(a);
        } else if (a is Map<String, dynamic> && a['hash'] is String) {
          attachments.add(a['hash'] as String);
        }
      }
    }
    final rawShares = json['shares'] ?? metaMap['shares'];
    final shares = <ShareCardItem>[];
    if (rawShares is List<dynamic>) {
      for (final item in rawShares) {
        if (item is Map<String, dynamic>) {
          shares.add(ShareCardItem.fromJson(item));
        }
      }
    }
    final rawDeskCards = json['deskCards'] ?? metaMap['deskCards'];
    final deskCards = <DeskCardItem>[];
    if (rawDeskCards is List<dynamic>) {
      for (final item in rawDeskCards) {
        if (item is Map<String, dynamic>) {
          deskCards.add(DeskCardItem.fromJson(item));
        }
      }
    }
    final rawMusicHandovers =
        json['musicHandovers'] ?? metaMap['musicHandovers'];
    final musicHandovers = <MusicHandoverView>[];
    if (rawMusicHandovers is List<dynamic>) {
      for (final item in rawMusicHandovers) {
        if (item is Map<String, dynamic>) {
          final parsed = MusicHandoverView.fromJson(item);
          if (parsed.id.isNotEmpty && parsed.trackId.isNotEmpty) {
            musicHandovers.add(parsed);
          }
        }
      }
    }
    final rawDrawerRequests =
        json['drawerRequests'] ?? metaMap['drawerRequests'];
    final drawerRequests = <DrawerAccessRequestItem>[];
    if (rawDrawerRequests is List<dynamic>) {
      for (final item in rawDrawerRequests) {
        if (item is Map<String, dynamic>) {
          final parsed = DrawerAccessRequestItem.fromJson(item);
          if (parsed.id.isNotEmpty) {
            drawerRequests.add(parsed);
          }
        }
      }
    }
    final rawScheduleCards = json['scheduleCards'] ?? metaMap['scheduleCards'];
    final scheduleCards = <ScheduleCardItem>[];
    if (rawScheduleCards is List<dynamic>) {
      for (final item in rawScheduleCards) {
        if (item is Map<String, dynamic>) {
          final parsed = ScheduleCardItem.fromJson(item);
          if (parsed.kind.isNotEmpty) {
            scheduleCards.add(parsed);
          }
        }
      }
    }
    final rawCinemaProposals =
        json['cinemaProposals'] ?? metaMap['cinemaProposals'];
    final cinemaProposals = <CinemaCharacterProposal>[];
    if (rawCinemaProposals is List<dynamic>) {
      for (final item in rawCinemaProposals) {
        if (item is Map<String, dynamic>) {
          final parsed = CinemaCharacterProposal.fromJson(item);
          if (parsed.id.isNotEmpty) {
            cinemaProposals.add(parsed);
          }
        }
      }
    }
    final rawWatchInvites = json['watchInvites'] ?? metaMap['watchInvites'];
    final watchInvites = <WatchInviteCardItem>[];
    if (rawWatchInvites is List<dynamic>) {
      for (final item in rawWatchInvites) {
        if (item is Map<String, dynamic>) {
          final parsed = WatchInviteCardItem.fromJson(item);
          if (parsed.title.isNotEmpty) {
            watchInvites.add(parsed);
          }
        }
      }
    }
    final rawUserShare = json['userShare'] ?? metaMap['userShare'];
    final userShare = rawUserShare is Map<String, dynamic>
        ? UserShareCardItem.fromJson(rawUserShare)
        : null;
    final rawRecall = json['recallCount'] ?? metaMap['recallCount'];
    final rawModel = json['model'] ?? metaMap['model'];
    final rawVideoClip = json['videoClip'] ?? metaMap['videoClip'];
    final rawVoiceClip = json['voiceClip'] ?? metaMap['voiceClip'];
    final rawDigest = json['attachmentDigest'] ?? metaMap['attachmentDigest'];
    final attachmentDigest = rawDigest is String && rawDigest.trim().isNotEmpty
        ? rawDigest.trim()
        : null;
    final rawDigestStatus =
        json['attachmentDigestStatus'] ?? metaMap['attachmentDigestStatus'];
    final attachmentDigestStatus = (rawDigestStatus == 'pending' ||
            rawDigestStatus == 'done' ||
            rawDigestStatus == 'failed')
        ? rawDigestStatus as String
        : (attachmentDigest != null ? 'done' : null);
    final rawCinemaSnap = json['cinemaSnapshot'] ?? metaMap['cinemaSnapshot'];
    final cinemaSnapshot = rawCinemaSnap is Map<String, dynamic>
        ? CinemaTurnSnapshot.fromJson(rawCinemaSnap)
        : (rawCinemaSnap is Map
            ? CinemaTurnSnapshot.fromJson(
                Map<String, dynamic>.from(rawCinemaSnap),
              )
            : null);
    final rawCinemaDigest = json['cinemaDigest'] ?? metaMap['cinemaDigest'];
    final cinemaDigest = rawCinemaDigest is String && rawCinemaDigest.trim().isNotEmpty
        ? rawCinemaDigest.trim()
        : null;
    final rawCinemaDigestStatus =
        json['cinemaDigestStatus'] ?? metaMap['cinemaDigestStatus'];
    final cinemaDigestStatus = (rawCinemaDigestStatus == 'pending' ||
            rawCinemaDigestStatus == 'done' ||
            rawCinemaDigestStatus == 'failed')
        ? rawCinemaDigestStatus as String
        : (cinemaDigest != null ? 'done' : null);
    final retracted = json['retracted'] == true || json['status'] == 'retracted';
    final retractedBy = (json['retractedBy'] ?? metaMap['retractedBy']) as String?;
    final urgent = json['urgent'] == true || metaMap['urgent'] == true;
    final rawWakePhrase = json['wakePhrase'] ?? metaMap['wakePhrase'];
    final wakePhrase = rawWakePhrase is String && rawWakePhrase.trim().isNotEmpty
        ? rawWakePhrase.trim()
        : null;
    final silent = json['silent'] == true || metaMap['silent'] == true;
    final kindStr = json['kind'] as String? ?? 'chat';
    final ownTime = json['ownTime'] == true ||
        metaMap['ownTime'] == true ||
        kindStr == 'wake' ||
        kindStr == 'wake_trigger';
    final rawWakeCats = json['wakeCategories'] ?? metaMap['wakeCategories'];
    final wakeCategories = rawWakeCats is List<dynamic>
        ? rawWakeCats
            .whereType<String>()
            .map((e) => e.trim())
            .where((e) => e.isNotEmpty)
            .toList(growable: false)
        : const <String>[];
    StickerView? resolvedSticker =
        rawSticker is Map<String, dynamic> ? StickerView.fromJson(rawSticker) : null;
    if (resolvedSticker == null) {
      for (var i = expressions.length - 1; i >= 0; i--) {
        if (expressions[i].sticker != null) {
          resolvedSticker = expressions[i].sticker;
          break;
        }
      }
    }
    return TimelineItem(
      id: json['id'] as String? ?? '',
      seq: (json['seq'] as num?)?.toInt() ?? 0,
      sessionId: json['sessionId'] as String? ?? '',
      turnId: json['turnId'] as String?,
      clientMessageId: json['clientMessageId'] as String?,
      groupId: json['groupId'] as String?,
      version: (json['version'] as num?)?.toInt() ?? 1,
      versionCount: (json['versionCount'] as num?)?.toInt() ?? 1,
      activity: json['activity'] as String?,
      role: json['role'] as String? ?? 'system',
      kind: kindStr,
      content: retracted ? '' : (json['content'] as String? ?? ''),
      thinking: retracted ? null : (json['thinking'] as String?),
      attachments: retracted ? const <String>[] : attachments,
      sticker: retracted ? null : resolvedSticker,
      blocks: retracted ? const <MessageBlock>[] : blocks,
      expressions: retracted ? const <ExpressionPayload>[] : expressions,
      shares: retracted ? const <ShareCardItem>[] : shares,
      deskCards: retracted ? const <DeskCardItem>[] : deskCards,
      musicHandovers: retracted ? const <MusicHandoverView>[] : musicHandovers,
      drawerRequests:
          retracted ? const <DrawerAccessRequestItem>[] : drawerRequests,
      scheduleCards: retracted ? const <ScheduleCardItem>[] : scheduleCards,
      cinemaProposals:
          retracted ? const <CinemaCharacterProposal>[] : cinemaProposals,
      watchInvites: retracted ? const <WatchInviteCardItem>[] : watchInvites,
      userShare: retracted ? null : userShare,
      toolSummary: retracted ? const <ToolSummaryItem>[] : toolSummary,
      journalSteps: retracted ? const <TurnJournalStep>[] : journalSteps,
      model: rawModel is String && rawModel.isNotEmpty ? rawModel : null,
      videoClip: retracted
          ? null
          : (rawVideoClip is Map<String, dynamic>
              ? VideoClipInfo.fromJson(rawVideoClip)
              : null),
      voiceClip: retracted
          ? null
          : (rawVoiceClip is Map<String, dynamic>
              ? VoiceClipInfo.fromJson(rawVoiceClip)
              : null),
      attachmentDigest: retracted ? null : attachmentDigest,
      attachmentDigestStatus: retracted ? null : attachmentDigestStatus,
      cinemaSnapshot: retracted ? null : cinemaSnapshot,
      cinemaDigest: retracted ? null : cinemaDigest,
      cinemaDigestStatus: retracted ? null : cinemaDigestStatus,
      recallCount: rawRecall is num ? rawRecall.toInt() : null,
      aborted: json['aborted'] == true || metaMap['aborted'] == true,
      retracted: retracted,
      retractedBy: retractedBy,
      urgent: urgent,
      openedAt: (json['openedAt'] as num?)?.toInt() ??
          (metaMap['openedAt'] as num?)?.toInt(),
      readByResident: json['readByResident'] == true,
      wakePhrase: wakePhrase,
      silent: silent,
      ownTime: ownTime,
      wakeCategories: wakeCategories,
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
    );
  }

  TimelineItem copyWith({
    int? openedAt,
    bool clearOpenedAt = false,
    bool? readByResident,
    List<ShareCardItem>? shares,
    List<DrawerAccessRequestItem>? drawerRequests,
    String? attachmentDigest,
    String? attachmentDigestStatus,
    CinemaTurnSnapshot? cinemaSnapshot,
    String? cinemaDigest,
    String? cinemaDigestStatus,
  }) {
    return TimelineItem(
      id: id,
      seq: seq,
      sessionId: sessionId,
      turnId: turnId,
      clientMessageId: clientMessageId,
      groupId: groupId,
      version: version,
      versionCount: versionCount,
      activity: activity,
      role: role,
      kind: kind,
      content: content,
      thinking: thinking,
      attachments: attachments,
      sticker: sticker,
      blocks: blocks,
      expressions: expressions,
      shares: shares ?? this.shares,
      deskCards: deskCards,
      musicHandovers: musicHandovers,
      drawerRequests: drawerRequests ?? this.drawerRequests,
      scheduleCards: scheduleCards,
      cinemaProposals: cinemaProposals,
      watchInvites: watchInvites,
      userShare: userShare,
      toolSummary: toolSummary,
      journalSteps: journalSteps,
      model: model,
      videoClip: videoClip,
      voiceClip: voiceClip,
      attachmentDigest: attachmentDigest ?? this.attachmentDigest,
      attachmentDigestStatus:
          attachmentDigestStatus ?? this.attachmentDigestStatus,
      cinemaSnapshot: cinemaSnapshot ?? this.cinemaSnapshot,
      cinemaDigest: cinemaDigest ?? this.cinemaDigest,
      cinemaDigestStatus: cinemaDigestStatus ?? this.cinemaDigestStatus,
      recallCount: recallCount,
      aborted: aborted,
      retracted: retracted,
      retractedBy: retractedBy,
      urgent: urgent,
      openedAt: clearOpenedAt ? null : (openedAt ?? this.openedAt),
      readByResident: readByResident ?? this.readByResident,
      wakePhrase: wakePhrase,
      silent: silent,
      ownTime: ownTime,
      wakeCategories: wakeCategories,
      createdAt: createdAt,
    );
  }
}

@immutable
class ActiveTurnState {
  const ActiveTurnState({
    required this.turnId,
    required this.mode,
    this.thinking = '',
    this.text = '',
    this.blocks = const <MessageBlock>[],
    this.latestExpression,
    this.expressions = const <ExpressionPayload>[],
    this.tools = const <ToolProgressItem>[],
    this.journalSteps = const <TurnJournalStep>[],
  });

  final String turnId;
  final String mode;
  final String thinking;
  final String text;
  final List<MessageBlock> blocks;
  final ExpressionPayload? latestExpression;
  final List<ExpressionPayload> expressions;
  final List<ToolProgressItem> tools;
  final List<TurnJournalStep> journalSteps;

  bool get hasLiveContent =>
      thinking.isNotEmpty ||
      text.isNotEmpty ||
      blocks.isNotEmpty ||
      expressions.isNotEmpty ||
      tools.isNotEmpty ||
      journalSteps.isNotEmpty;

  factory ActiveTurnState.fromJson(Map<String, dynamic> json) {
    final blocks = <MessageBlock>[];
    final rawBlocks = json['blocks'];
    if (rawBlocks is List<dynamic>) {
      for (final entry in rawBlocks) {
        if (entry is Map<String, dynamic>) {
          final parsed = MessageBlock.fromJson(entry);
          if (parsed != null) blocks.add(parsed);
        }
      }
    }
    final expressions = <ExpressionPayload>[];
    final rawExpressions = json['expressions'];
    if (rawExpressions is List<dynamic>) {
      for (final entry in rawExpressions) {
        if (entry is Map<String, dynamic>) {
          expressions.add(ExpressionPayload.fromJson(entry));
        }
      }
    }
    final tools = <ToolProgressItem>[];
    final rawTools = json['tools'];
    if (rawTools is List<dynamic>) {
      for (final entry in rawTools) {
        if (entry is Map<String, dynamic>) {
          tools.add(ToolProgressItem.fromJson(entry));
        }
      }
    }
    final journalSteps = <TurnJournalStep>[];
    final rawSteps = json['journalSteps'];
    if (rawSteps is List<dynamic>) {
      for (final entry in rawSteps) {
        if (entry is Map<String, dynamic>) {
          final stepNum = (entry['step'] as num?)?.toInt() ?? journalSteps.length;
          final stepThinking = entry['thinking'] as String? ?? '';
          final stepTools = <ToolProgressItem>[];
          final rawStepTools = entry['tools'];
          if (rawStepTools is List<dynamic>) {
            for (final t in rawStepTools) {
              if (t is Map<String, dynamic>) {
                stepTools.add(ToolProgressItem.fromJson(t));
              }
            }
          }
          if (stepThinking.isNotEmpty || stepTools.isNotEmpty) {
            journalSteps.add(
              TurnJournalStep(
                step: stepNum,
                thinking: stepThinking,
                progressTools: List<ToolProgressItem>.unmodifiable(stepTools),
              ),
            );
          }
        }
      }
    }
    return ActiveTurnState(
      turnId: json['turnId'] as String? ?? '',
      mode: json['mode'] as String? ?? 'chat',
      thinking: json['thinking'] as String? ?? '',
      text: json['text'] as String? ?? '',
      blocks: List<MessageBlock>.unmodifiable(blocks),
      latestExpression: expressions.isNotEmpty ? expressions.last : null,
      expressions: List<ExpressionPayload>.unmodifiable(expressions),
      tools: List<ToolProgressItem>.unmodifiable(tools),
      journalSteps: List<TurnJournalStep>.unmodifiable(journalSteps),
    );
  }

  ActiveTurnState copyWith({
    String? mode,
    String? thinking,
    String? text,
    List<MessageBlock>? blocks,
    ExpressionPayload? latestExpression,
    List<ExpressionPayload>? expressions,
    List<ToolProgressItem>? tools,
    List<TurnJournalStep>? journalSteps,
  }) {
    return ActiveTurnState(
      turnId: turnId,
      mode: mode ?? this.mode,
      thinking: thinking ?? this.thinking,
      text: text ?? this.text,
      blocks: blocks ?? this.blocks,
      latestExpression: latestExpression ?? this.latestExpression,
      expressions: expressions ?? this.expressions,
      tools: tools ?? this.tools,
      journalSteps: journalSteps ?? this.journalSteps,
    );
  }
}

@immutable
class HistoryPage {
  const HistoryPage({
    required this.items,
    required this.hasMore,
    required this.latestEventSeq,
    this.nextBefore,
    this.activeSessionId,
    this.activeTurnId,
    this.activeTurn,
    this.pendingAskUser,
    this.latestStreamSeq,
    this.rolloverInProgress = false,
    this.identity,
    this.contextUsage,
  });

  final List<TimelineItem> items;
  final bool hasMore;
  final String? nextBefore;
  final int latestEventSeq;
  final String? activeSessionId;
  final String? activeTurnId;
  final ActiveTurnState? activeTurn;
  final PendingAskUser? pendingAskUser;
  final int? latestStreamSeq;
  final bool rolloverInProgress;
  final IdentityInfo? identity;
  final ContextUsageInfo? contextUsage;

  factory HistoryPage.fromJson(Map<String, dynamic> json) {
    final rawItems = json['items'];
    final items = <TimelineItem>[];
    if (rawItems is List<dynamic>) {
      for (final entry in rawItems) {
        if (entry is Map<String, dynamic>) {
          items.add(TimelineItem.fromJson(entry));
        }
      }
    }
    final rawUsage = json['contextUsage'];
    final rawIdentity = json['identity'];
    final rawActiveTurn = json['activeTurn'];
    final parsedActiveTurn = rawActiveTurn is Map<String, dynamic>
        ? ActiveTurnState.fromJson(rawActiveTurn)
        : null;
    final validActiveTurn =
        parsedActiveTurn != null && parsedActiveTurn.turnId.isNotEmpty
            ? parsedActiveTurn
            : null;
    final rawPendingAsk = json['pendingAskUser'];
    final parsedPendingAsk = rawPendingAsk is Map<dynamic, dynamic>
        ? PendingAskUser.fromJson(Map<String, dynamic>.from(rawPendingAsk))
        : null;
    final validPendingAsk =
        parsedPendingAsk != null && parsedPendingAsk.askId.isNotEmpty
            ? parsedPendingAsk
            : null;
    return HistoryPage(
      items: items,
      hasMore: json['hasMore'] == true,
      nextBefore: json['nextBefore'] as String?,
      latestEventSeq: (json['latestEventSeq'] as num?)?.toInt() ?? 0,
      activeSessionId: json['activeSessionId'] as String?,
      activeTurnId: json['activeTurnId'] as String? ?? validActiveTurn?.turnId,
      activeTurn: validActiveTurn,
      pendingAskUser: validPendingAsk,
      latestStreamSeq: (json['latestStreamSeq'] as num?)?.toInt(),
      rolloverInProgress: json['rolloverInProgress'] == true,
      identity: rawIdentity is Map<String, dynamic>
          ? IdentityInfo.fromJson(rawIdentity)
          : null,
      contextUsage: rawUsage is Map<String, dynamic>
          ? ContextUsageInfo.fromJson(rawUsage)
          : null,
    );
  }
}

@immutable
class SendMessageResult {
  const SendMessageResult({
    required this.message,
    required this.deliveredAs,
    this.turnId,
    this.deferredByDnd = false,
  });

  final TimelineItem message;
  final String deliveredAs;
  final String? turnId;
  final bool deferredByDnd;

  factory SendMessageResult.fromJson(Map<String, dynamic> json) {
    return SendMessageResult(
      message: TimelineItem.fromJson(
        (json['message'] as Map<String, dynamic>?) ?? const <String, dynamic>{},
      ),
      deliveredAs: json['deliveredAs'] as String? ?? 'chat',
      turnId: json['turnId'] as String?,
      deferredByDnd: json['deferredByDnd'] == true,
    );
  }
}

@immutable
class RecallTraceItem {
  const RecallTraceItem({
    required this.cardPath,
    required this.title,
    required this.track,
    required this.finalScore,
    this.semScore = 0.0,
    this.kwScore = 0.0,
    this.rerankScore,
    this.excerpt = '',
    this.fullContent,
    this.feedback,
  });

  final String cardPath;
  final String title;
  final String track;
  final double finalScore;
  final double semScore;
  final double kwScore;
  final double? rerankScore;
  final String excerpt;
  final String? fullContent;
  final String? feedback;

  bool get isVerbatim =>
      track == 'verbatim_event' || cardPath.startsWith('verbatim:#');

  factory RecallTraceItem.fromJson(Map<String, dynamic> json) {
    return RecallTraceItem(
      cardPath: json['cardPath'] as String? ?? '',
      title: json['title'] as String? ?? '',
      track: json['track'] as String? ?? 'cross_vector',
      finalScore: (json['finalScore'] as num?)?.toDouble() ?? 0.0,
      semScore: (json['semScore'] as num?)?.toDouble() ?? 0.0,
      kwScore: (json['kwScore'] as num?)?.toDouble() ?? 0.0,
      rerankScore: (json['rerankScore'] as num?)?.toDouble(),
      excerpt: json['excerpt'] as String? ?? '',
      fullContent: json['fullContent'] as String?,
      feedback: json['feedback'] as String?,
    );
  }

  RecallTraceItem copyWith({String? feedback}) {
    return RecallTraceItem(
      cardPath: cardPath,
      title: title,
      track: track,
      finalScore: finalScore,
      semScore: semScore,
      kwScore: kwScore,
      rerankScore: rerankScore,
      excerpt: excerpt,
      fullContent: fullContent,
      feedback: feedback ?? this.feedback,
    );
  }
}

@immutable
class TurnRecallLogView {
  const TurnRecallLogView({
    required this.outcome,
    this.gateScore,
    this.recalledCount = 0,
    this.topCandidatesCount = 0,
  });

  final String outcome;
  final double? gateScore;
  final int recalledCount;
  final int topCandidatesCount;

  factory TurnRecallLogView.fromJson(Map<String, dynamic> json) {
    final rawCandidates = json['topCandidates'];
    return TurnRecallLogView(
      outcome: json['outcome'] as String? ?? '',
      gateScore: (json['gateScore'] as num?)?.toDouble(),
      recalledCount: (json['recalledCount'] as num?)?.toInt() ?? 0,
      topCandidatesCount: rawCandidates is List ? rawCandidates.length : 0,
    );
  }
}

@immutable
class TurnRecallSnapshot {
  const TurnRecallSnapshot({
    required this.items,
    this.log,
  });

  final List<RecallTraceItem> items;
  final TurnRecallLogView? log;
}

@immutable
class PendingToolApproval {
  const PendingToolApproval({
    required this.approvalId,
    required this.turnId,
    required this.toolName,
    required this.summary,
    this.arguments = const <String, dynamic>{},
    this.expiresAt = 0,
  });

  final String approvalId;
  final String turnId;
  final String toolName;
  final String summary;
  final Map<String, dynamic> arguments;
  final int expiresAt;

  factory PendingToolApproval.fromJson(Map<String, dynamic> json) {
    final rawArgs = json['arguments'];
    return PendingToolApproval(
      approvalId: json['approvalId'] as String? ?? '',
      turnId: json['turnId'] as String? ?? '',
      toolName: json['toolName'] as String? ?? '',
      summary: json['summary'] as String? ?? '',
      arguments: rawArgs is Map<String, dynamic> ? rawArgs : const <String, dynamic>{},
      expiresAt: (json['expiresAt'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class AskUserOptionView {
  const AskUserOptionView({
    required this.id,
    required this.label,
    this.description,
  });

  final String id;
  final String label;
  final String? description;

  factory AskUserOptionView.fromJson(Map<String, dynamic> json) {
    return AskUserOptionView(
      id: json['id'] as String? ?? '',
      label: json['label'] as String? ?? '',
      description: json['description'] as String?,
    );
  }
}

@immutable
class AskUserBrowserFillView {
  const AskUserBrowserFillView({
    this.serverId,
    required this.ref,
    this.tabId,
    this.pressEnter = false,
    this.fieldLabel,
  });

  final String? serverId;
  final String ref;
  final int? tabId;
  final bool pressEnter;
  final String? fieldLabel;

  factory AskUserBrowserFillView.fromJson(Map<String, dynamic> json) {
    return AskUserBrowserFillView(
      serverId: json['serverId'] as String?,
      ref: json['ref'] as String? ?? '',
      tabId: (json['tabId'] as num?)?.toInt(),
      pressEnter: json['pressEnter'] == true,
      fieldLabel: json['fieldLabel'] as String?,
    );
  }
}

@immutable
class PendingAskUser {
  const PendingAskUser({
    required this.askId,
    required this.turnId,
    required this.kind,
    required this.title,
    this.description,
    this.options = const <AskUserOptionView>[],
    this.allowCustomText = false,
    this.placeholder,
    this.confirmLabel,
    this.sensitive = false,
    this.browserFill,
    this.expiresAt = 0,
  });

  final String askId;
  final String turnId;
  final String kind;
  final String title;
  final String? description;
  final List<AskUserOptionView> options;
  final bool allowCustomText;
  final String? placeholder;
  final String? confirmLabel;
  final bool sensitive;
  final AskUserBrowserFillView? browserFill;
  final int expiresAt;

  bool get isSensitive => sensitive || kind == 'sensitive_fill';

  factory PendingAskUser.fromJson(Map<String, dynamic> json) {
    final rawOptions = json['options'];
    final options = rawOptions is List
        ? rawOptions
            .whereType<Map<dynamic, dynamic>>()
            .map((e) => AskUserOptionView.fromJson(Map<String, dynamic>.from(e)))
            .toList()
        : const <AskUserOptionView>[];
    final rawFill = json['browserFill'];
    return PendingAskUser(
      askId: json['askId'] as String? ?? '',
      turnId: json['turnId'] as String? ?? '',
      kind: json['kind'] as String? ?? 'text',
      title: json['title'] as String? ?? '',
      description: (json['question'] as String?) ?? (json['description'] as String?),
      options: options,
      allowCustomText: json['allowCustomText'] == true,
      placeholder: json['placeholder'] as String?,
      confirmLabel: json['confirmLabel'] as String?,
      sensitive: json['sensitive'] == true,
      browserFill: rawFill is Map<dynamic, dynamic>
          ? AskUserBrowserFillView.fromJson(Map<String, dynamic>.from(rawFill))
          : null,
      expiresAt: (json['expiresAt'] as num?)?.toInt() ?? 0,
    );
  }
}

/// 聊天时间线内嵌的自主作息/临时闹钟通知卡。
@immutable
class ScheduleCardItem {
  const ScheduleCardItem({
    required this.kind,
    this.alarmId,
    this.at,
    this.atText,
    this.mode,
    this.note,
    this.why,
    this.summaryLines = const <String>[],
    this.dailyCount,
    this.alarmsCount,
    this.dndCount,
    this.triggersCount,
    this.updatedAt = 0,
  });

  final String kind; // add_alarm | update_schedule
  final String? alarmId;
  final int? at;
  final String? atText;
  final String? mode; // chat | solitude
  final String? note;
  final String? why;
  final List<String> summaryLines;
  final int? dailyCount;
  final int? alarmsCount;
  final int? dndCount;
  final int? triggersCount;
  final int updatedAt;

  bool get isAddAlarm => kind == 'add_alarm';
  bool get isSolitude => mode == 'solitude';

  factory ScheduleCardItem.fromJson(Map<String, dynamic> json) {
    final rawLines = json['summaryLines'];
    final lines = rawLines is List<dynamic>
        ? rawLines
            .whereType<String>()
            .map((e) => e.trim())
            .where((e) => e.isNotEmpty)
            .toList(growable: false)
        : const <String>[];
    return ScheduleCardItem(
      kind: (json['kind'] as String? ?? '').trim(),
      alarmId: (json['alarmId'] as String?)?.trim(),
      at: (json['at'] as num?)?.toInt(),
      atText: (json['atText'] as String?)?.trim(),
      mode: (json['mode'] as String?)?.trim(),
      note: (json['note'] as String?)?.trim(),
      why: (json['why'] as String?)?.trim(),
      summaryLines: lines,
      dailyCount: (json['dailyCount'] as num?)?.toInt(),
      alarmsCount: (json['alarmsCount'] as num?)?.toInt(),
      dndCount: (json['dndCount'] as num?)?.toInt(),
      triggersCount: (json['triggersCount'] as num?)?.toInt(),
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
    );
  }
}
