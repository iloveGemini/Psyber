/// Spec 09 · 共享书桌（Desk）与双向对称抽屉（Drawer）客户端模型。

class DeskCardItem {
  const DeskCardItem({
    required this.path,
    required this.title,
    required this.action,
    this.excerpt,
    this.kind,
    this.pinned = false,
    this.isMarkdown = true,
    this.mimeType,
    this.size,
    this.unlockAt,
    this.capsuleState = 'none',
  });

  final String path;
  final String title;
  final String action; // created | updated | moved
  final String? excerpt;
  final String? kind; // note | checklist
  final bool pinned;
  final bool isMarkdown;
  final String? mimeType;
  final int? size;
  final String? unlockAt;
  final String capsuleState; // none | sealed | ready | unsealed

  bool get isCapsuleConcealed => capsuleState == 'sealed' || capsuleState == 'ready';

  String get actionLabel {
    if (pinned) {
      return action == 'updated' ? '更新了便利贴' : '粘了张便利贴';
    }
    switch (action) {
      case 'moved':
        return '搬上了书桌';
      case 'updated':
        return '更新了书桌';
      default:
        return '放在了书桌';
    }
  }

  factory DeskCardItem.fromJson(Map<String, dynamic> json) {
    return DeskCardItem(
      path: json['path'] as String? ?? '',
      title: json['title'] as String? ?? '书桌便签',
      action: json['action'] as String? ?? 'created',
      excerpt: json['excerpt'] as String?,
      kind: json['kind'] as String?,
      pinned: json['pinned'] == true,
      isMarkdown: json['isMarkdown'] != false,
      mimeType: json['mimeType'] as String?,
      size: (json['size'] as num?)?.toInt(),
      unlockAt: json['unlockAt'] as String?,
      capsuleState: json['capsuleState'] as String? ?? 'none',
    );
  }
}

class UserShareCardItem {
  const UserShareCardItem({
    this.noteId,
    this.requestId,
    required this.title,
    required this.content,
    this.images = const <String>[],
    this.oneTime = true,
  });

  final String? noteId;
  final String? requestId;
  final String title;
  final String content;
  final List<String> images;
  final bool oneTime;

  factory UserShareCardItem.fromJson(Map<String, dynamic> json) {
    final rawImages = json['images'];
    return UserShareCardItem(
      noteId: json['noteId'] as String?,
      requestId: json['requestId'] as String?,
      title: json['title'] as String? ?? '抽屉便签',
      content: json['content'] as String? ?? '',
      images: rawImages is List
          ? rawImages.whereType<String>().toList(growable: false)
          : const <String>[],
      oneTime: json['oneTime'] != false,
    );
  }
}

class SpaceChecklistSummary {
  const SpaceChecklistSummary({required this.done, required this.total});

  final int done;
  final int total;

  factory SpaceChecklistSummary.fromJson(Map<String, dynamic> json) {
    return SpaceChecklistSummary(
      done: (json['done'] as num?)?.toInt() ?? 0,
      total: (json['total'] as num?)?.toInt() ?? 0,
    );
  }
}

class DeskNoteSummary {
  const DeskNoteSummary({
    required this.path,
    required this.title,
    required this.kind,
    required this.author,
    this.contributors = const <String>[],
    this.coauthored = false,
    this.canUserMoveToDrawer = false,
    required this.pinned,
    required this.excerpt,
    this.checklistSummary,
    this.images = const <String>[],
    this.unlockAt,
    this.unsealedAt,
    this.capsuleState = 'none',
    required this.createdAt,
    required this.updatedAt,
    this.hasUnreadUpdate = false,
  });

  final String path;
  final String title;
  final String kind; // note | checklist
  final String author; // user | resident
  final List<String> contributors;
  final bool coauthored;
  final bool canUserMoveToDrawer;
  final bool pinned;
  final String excerpt;
  final SpaceChecklistSummary? checklistSummary;
  final List<String> images;
  final String? unlockAt;
  final String? unsealedAt;
  final String capsuleState; // none | sealed | ready | unsealed
  final int createdAt;
  final int updatedAt;
  final bool hasUnreadUpdate;

  bool get isChecklist => kind == 'checklist';
  bool get isByUser => author == 'user';
  bool get isCapsuleSealed => capsuleState == 'sealed';
  bool get isCapsuleReady => capsuleState == 'ready';
  bool get isCapsuleUnsealed => capsuleState == 'unsealed';
  bool get isCapsuleConcealed => isCapsuleSealed || isCapsuleReady;

  factory DeskNoteSummary.fromJson(Map<String, dynamic> json) {
    final rawChecklist = json['checklistSummary'];
    final rawImages = json['images'];
    final author = json['author'] as String? ?? 'resident';
    final rawContributors = json['contributors'];
    final contributors = rawContributors is List
        ? rawContributors.whereType<String>().toList(growable: false)
        : <String>[author];
    final coauthored = json['coauthored'] == true ||
        (contributors.contains('user') && contributors.contains('resident'));
    final canUserMoveToDrawer = json.containsKey('canUserMoveToDrawer')
        ? json['canUserMoveToDrawer'] == true
        : (author == 'user' && !coauthored);
    final unlockAt = json['unlockAt'] as String?;
    final unsealedAt = json['unsealedAt'] as String?;
    final capsuleState = json['capsuleState'] as String? ??
        _inferFallbackCapsuleState(unlockAt, unsealedAt);
    return DeskNoteSummary(
      path: json['path'] as String? ?? '',
      title: json['title'] as String? ?? '未命名便签',
      kind: json['kind'] as String? ?? 'note',
      author: author,
      contributors: contributors,
      coauthored: coauthored,
      canUserMoveToDrawer: canUserMoveToDrawer,
      pinned: json['pinned'] == true,
      excerpt: json['excerpt'] as String? ?? '',
      checklistSummary: rawChecklist is Map<String, dynamic>
          ? SpaceChecklistSummary.fromJson(rawChecklist)
          : null,
      images: rawImages is List
          ? rawImages.whereType<String>().toList(growable: false)
          : const <String>[],
      unlockAt: unlockAt,
      unsealedAt: unsealedAt,
      capsuleState: capsuleState,
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
      hasUnreadUpdate: json['hasUnreadUpdate'] == true,
    );
  }
}

class DeskNoteDetail extends DeskNoteSummary {
  const DeskNoteDetail({
    required super.path,
    required super.title,
    required super.kind,
    required super.author,
    super.contributors,
    super.coauthored,
    super.canUserMoveToDrawer,
    required super.pinned,
    required super.excerpt,
    super.checklistSummary,
    super.images,
    super.unlockAt,
    super.unsealedAt,
    super.capsuleState,
    required super.createdAt,
    required super.updatedAt,
    required this.content,
    required this.raw,
    this.mimeType,
    this.size,
    this.isBinary = false,
    this.tooLargeForPreview = false,
  });

  final String content;
  final String raw;
  final String? mimeType;
  final int? size;
  final bool isBinary;
  final bool tooLargeForPreview;

  factory DeskNoteDetail.fromJson(Map<String, dynamic> json) {
    final base = DeskNoteSummary.fromJson(json);
    return DeskNoteDetail(
      path: base.path,
      title: base.title,
      kind: base.kind,
      author: base.author,
      contributors: base.contributors,
      coauthored: base.coauthored,
      canUserMoveToDrawer: base.canUserMoveToDrawer,
      pinned: base.pinned,
      excerpt: base.excerpt,
      checklistSummary: base.checklistSummary,
      images: base.images,
      unlockAt: base.unlockAt,
      unsealedAt: base.unsealedAt,
      capsuleState: base.capsuleState,
      createdAt: base.createdAt,
      updatedAt: base.updatedAt,
      content: json['content'] as String? ?? '',
      raw: json['raw'] as String? ?? '',
      mimeType: json['mimeType'] as String?,
      size: (json['size'] as num?)?.toInt(),
      isBinary: json['isBinary'] == true,
      tooLargeForPreview: json['tooLargeForPreview'] == true,
    );
  }
}

class DeskFileSummary {
  const DeskFileSummary({
    required this.path,
    required this.name,
    required this.mimeType,
    required this.isImage,
    required this.size,
    required this.updatedAt,
    this.hasUnreadUpdate = false,
  });

  final String path;
  final String name;
  final String mimeType;
  final bool isImage;
  final int size;
  final int updatedAt;
  final bool hasUnreadUpdate;

  factory DeskFileSummary.fromJson(Map<String, dynamic> json) {
    return DeskFileSummary(
      path: json['path'] as String? ?? '',
      name: json['name'] as String? ?? '',
      mimeType: json['mimeType'] as String? ?? 'application/octet-stream',
      isImage: json['isImage'] == true,
      size: (json['size'] as num?)?.toInt() ?? 0,
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
      hasUnreadUpdate: json['hasUnreadUpdate'] == true,
    );
  }
}

class DeskDoorNoteItem {
  const DeskDoorNoteItem({
    required this.id,
    required this.role,
    required this.content,
    required this.createdAt,
    this.openedAt,
    this.readByResident,
  });

  final String id;
  final String role; // user | assistant
  final String content;
  final int createdAt;
  final int? openedAt;
  final bool? readByResident;

  factory DeskDoorNoteItem.fromJson(Map<String, dynamic> json) {
    return DeskDoorNoteItem(
      id: json['id'] as String? ?? '',
      role: json['role'] as String? ?? 'user',
      content: json['content'] as String? ?? '',
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      openedAt: (json['openedAt'] as num?)?.toInt(),
      readByResident: json['readByResident'] as bool?,
    );
  }
}

class DeskOverview {
  const DeskOverview({
    this.items = const <DeskNoteSummary>[],
    this.files = const <DeskFileSummary>[],
    this.doorNotes = const <DeskDoorNoteItem>[],
    this.unseenCount = 0,
  });

  final List<DeskNoteSummary> items;
  final List<DeskFileSummary> files;
  final List<DeskDoorNoteItem> doorNotes;
  final int unseenCount;

  factory DeskOverview.fromJson(Map<String, dynamic> json) {
    final rawItems = json['items'];
    final rawFiles = json['files'];
    final rawDoors = json['doorNotes'];
    return DeskOverview(
      items: rawItems is List
          ? rawItems
              .whereType<Map<String, dynamic>>()
              .map(DeskNoteSummary.fromJson)
              .toList(growable: false)
          : const <DeskNoteSummary>[],
      files: rawFiles is List
          ? rawFiles
              .whereType<Map<String, dynamic>>()
              .map(DeskFileSummary.fromJson)
              .toList(growable: false)
          : const <DeskFileSummary>[],
      doorNotes: rawDoors is List
          ? rawDoors
              .whereType<Map<String, dynamic>>()
              .map(DeskDoorNoteItem.fromJson)
              .toList(growable: false)
          : const <DeskDoorNoteItem>[],
      unseenCount: (json['unseenCount'] as num?)?.toInt() ?? 0,
    );
  }
}

/// 书桌与各生活空间的轻量未看更新角标汇总（对应 GET /api/v1/space/unseen）。
class SpaceUnseenSummary {
  const SpaceUnseenSummary({
    this.deskCount = 0,
    this.hubCount = 0,
    this.bookUnseen = 0,
    this.musicUnseen = 0,
    this.screenUnseen = 0,
    this.deskPaths = const <String>[],
    this.hubItemIds = const <String>[],
  });

  final int deskCount;
  final int hubCount;
  final int bookUnseen;
  final int musicUnseen;
  final int screenUnseen;
  final List<String> deskPaths;
  final List<String> hubItemIds;

  factory SpaceUnseenSummary.fromJson(Map<String, dynamic> json) {
    final rawDesk = json['deskPaths'];
    final rawHub = json['hubItemIds'];
    final deskPaths = rawDesk is List
        ? rawDesk.whereType<String>().toList(growable: false)
        : const <String>[];
    final hubItemIds = rawHub is List
        ? rawHub.whereType<String>().toList(growable: false)
        : const <String>[];
    return SpaceUnseenSummary(
      deskCount: (json['deskCount'] as num?)?.toInt() ?? deskPaths.length,
      hubCount: (json['hubCount'] as num?)?.toInt() ?? hubItemIds.length,
      bookUnseen: (json['bookUnseen'] as num?)?.toInt() ?? 0,
      musicUnseen: (json['musicUnseen'] as num?)?.toInt() ?? 0,
      screenUnseen: (json['screenUnseen'] as num?)?.toInt() ?? 0,
      deskPaths: deskPaths,
      hubItemIds: hubItemIds,
    );
  }
}

class UserDrawerNoteSummary {
  const UserDrawerNoteSummary({
    required this.id,
    required this.title,
    required this.kind,
    required this.visibleTitle,
    required this.excerpt,
    this.checklistSummary,
    this.images = const <String>[],
    this.unlockAt,
    this.unsealedAt,
    this.capsuleState = 'none',
    required this.createdAt,
    required this.updatedAt,
  });

  final String id;
  final String title;
  final String kind;
  final bool visibleTitle;
  final String excerpt;
  final SpaceChecklistSummary? checklistSummary;
  final List<String> images;
  final String? unlockAt;
  final String? unsealedAt;
  final String capsuleState; // none | sealed | ready | unsealed
  final int createdAt;
  final int updatedAt;

  bool get isChecklist => kind == 'checklist';
  bool get isCapsuleSealed => capsuleState == 'sealed';
  bool get isCapsuleReady => capsuleState == 'ready';
  bool get isCapsuleUnsealed => capsuleState == 'unsealed';
  bool get isCapsuleConcealed => isCapsuleSealed || isCapsuleReady;

  factory UserDrawerNoteSummary.fromJson(Map<String, dynamic> json) {
    final rawChecklist = json['checklistSummary'];
    final rawImages = json['images'];
    final unlockAt = json['unlockAt'] as String?;
    final unsealedAt = json['unsealedAt'] as String?;
    final capsuleState = json['capsuleState'] as String? ??
        _inferFallbackCapsuleState(unlockAt, unsealedAt);
    return UserDrawerNoteSummary(
      id: json['id'] as String? ?? '',
      title: json['title'] as String? ?? '未命名笔记',
      kind: json['kind'] as String? ?? 'note',
      visibleTitle: json['visibleTitle'] == true,
      excerpt: json['excerpt'] as String? ?? '',
      checklistSummary: rawChecklist is Map<String, dynamic>
          ? SpaceChecklistSummary.fromJson(rawChecklist)
          : null,
      images: rawImages is List
          ? rawImages.whereType<String>().toList(growable: false)
          : const <String>[],
      unlockAt: unlockAt,
      unsealedAt: unsealedAt,
      capsuleState: capsuleState,
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
    );
  }
}

class UserDrawerNoteDetail extends UserDrawerNoteSummary {
  const UserDrawerNoteDetail({
    required super.id,
    required super.title,
    required super.kind,
    required super.visibleTitle,
    required super.excerpt,
    super.checklistSummary,
    super.images,
    super.unlockAt,
    super.unsealedAt,
    super.capsuleState,
    required super.createdAt,
    required super.updatedAt,
    required this.content,
    required this.raw,
  });

  final String content;
  final String raw;

  factory UserDrawerNoteDetail.fromJson(Map<String, dynamic> json) {
    final base = UserDrawerNoteSummary.fromJson(json);
    return UserDrawerNoteDetail(
      id: base.id,
      title: base.title,
      kind: base.kind,
      visibleTitle: base.visibleTitle,
      excerpt: base.excerpt,
      checklistSummary: base.checklistSummary,
      images: base.images,
      unlockAt: base.unlockAt,
      unsealedAt: base.unsealedAt,
      capsuleState: base.capsuleState,
      createdAt: base.createdAt,
      updatedAt: base.updatedAt,
      content: json['content'] as String? ?? '',
      raw: json['raw'] as String? ?? '',
    );
  }
}

String _inferFallbackCapsuleState(String? unlockAt, String? unsealedAt) {
  if (unlockAt == null || unlockAt.trim().isEmpty) return 'none';
  if (unsealedAt != null && unsealedAt.trim().isNotEmpty) return 'unsealed';
  final dt = DateTime.tryParse(unlockAt.trim());
  if (dt == null) return 'none';
  return DateTime.now().isBefore(dt) ? 'sealed' : 'ready';
}

class UserCollectionItem {
  const UserCollectionItem({
    required this.id,
    required this.kind,
    this.title,
    required this.excerpt,
    required this.note,
    this.mediaHash,
    this.mediaUrl,
    this.sourceEventId,
    this.sourceSessionId,
    this.sourceHubItemId,
    this.sourceAuthor,
    this.sourceCreatedAt,
    this.tags = const <String>[],
    required this.createdAt,
    required this.updatedAt,
  });

  final String id;
  final String kind; // quote | share | image | hub_note | voice | artwork
  final String? title;
  final String excerpt;
  final String note;
  final String? mediaHash;
  final String? mediaUrl;
  final String? sourceEventId;
  final String? sourceSessionId;
  final String? sourceHubItemId;
  final String? sourceAuthor;
  final int? sourceCreatedAt;
  final List<String> tags;
  final int createdAt;
  final int updatedAt;

  String get kindLabel {
    switch (kind) {
      case 'share':
        return '分享卡';
      case 'image':
        return '图片';
      case 'hub_note':
        return '架子批注';
      case 'voice':
        return '语音';
      case 'video':
        return '视频';
      case 'artwork':
        return '作品';
      default:
        return '原话';
    }
  }

  factory UserCollectionItem.fromJson(Map<String, dynamic> json) {
    final rawTags = json['tags'];
    return UserCollectionItem(
      id: json['id'] as String? ?? '',
      kind: json['kind'] as String? ?? 'quote',
      title: json['title'] as String?,
      excerpt: json['excerpt'] as String? ?? '',
      note: json['note'] as String? ?? '',
      mediaHash: json['mediaHash'] as String?,
      mediaUrl: json['mediaUrl'] as String?,
      sourceEventId: json['sourceEventId'] as String?,
      sourceSessionId: json['sourceSessionId'] as String?,
      sourceHubItemId: json['sourceHubItemId'] as String?,
      sourceAuthor: json['sourceAuthor'] as String?,
      sourceCreatedAt: (json['sourceCreatedAt'] as num?)?.toInt(),
      tags: rawTags is List
          ? rawTags.whereType<String>().toList(growable: false)
          : const <String>[],
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
    );
  }
}

class ResidentDrawerEntrySummary {
  const ResidentDrawerEntrySummary({
    required this.path,
    required this.title,
    required this.createdAt,
    required this.updatedAt,
    this.pendingRequestId,
  });

  final String path;
  final String title;
  final int createdAt;
  final int updatedAt;
  final String? pendingRequestId;

  bool get hasPendingRequest =>
      pendingRequestId != null && pendingRequestId!.isNotEmpty;

  factory ResidentDrawerEntrySummary.fromJson(Map<String, dynamic> json) {
    return ResidentDrawerEntrySummary(
      path: json['path'] as String? ?? (json['id'] as String? ?? ''),
      title: json['title'] as String? ?? '未命名随笔',
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
      pendingRequestId: json['pendingRequestId'] as String?,
    );
  }
}

class DrawerAccessRequestItem {
  const DrawerAccessRequestItem({
    required this.id,
    required this.requester,
    required this.targetOwner,
    required this.targetId,
    required this.targetTitle,
    required this.reason,
    required this.status,
    this.shareEventId,
    this.deskPath,
    required this.replyNote,
    required this.createdAt,
    this.decidedAt,
  });

  final String id;
  final String requester; // user | resident
  final String targetOwner; // resident | user
  final String targetId;
  final String targetTitle;
  final String reason;
  final String status; // pending | approved_once | moved_to_desk | declined | cancelled
  final String? shareEventId;
  final String? deskPath;
  final String replyNote;
  final int createdAt;
  final int? decidedAt;

  bool get isPending => status == 'pending';

  String get statusLabel {
    switch (status) {
      case 'pending':
        return '等待回应';
      case 'approved_once':
        return '已给看这一次';
      case 'moved_to_desk':
        return '已搬上书桌';
      case 'declined':
        return '暂不方便看';
      case 'cancelled':
        return '已撤回';
      default:
        return status;
    }
  }

  factory DrawerAccessRequestItem.fromJson(Map<String, dynamic> json) {
    return DrawerAccessRequestItem(
      id: json['id'] as String? ?? '',
      requester: json['requester'] as String? ?? 'user',
      targetOwner: json['targetOwner'] as String? ?? 'resident',
      targetId: json['targetId'] as String? ?? '',
      targetTitle: json['targetTitle'] as String? ?? '',
      reason: json['reason'] as String? ?? '',
      status: json['status'] as String? ?? 'pending',
      shareEventId: json['shareEventId'] as String?,
      deskPath: json['deskPath'] as String?,
      replyNote: json['replyNote'] as String? ?? '',
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      decidedAt: (json['decidedAt'] as num?)?.toInt(),
    );
  }
}

class DrawerRequestsBundle {
  const DrawerRequestsBundle({
    this.incoming = const <DrawerAccessRequestItem>[],
    this.outgoing = const <DrawerAccessRequestItem>[],
  });

  final List<DrawerAccessRequestItem> incoming;
  final List<DrawerAccessRequestItem> outgoing;

  int get pendingIncomingCount => incoming.where((r) => r.isPending).length;

  factory DrawerRequestsBundle.fromJson(Map<String, dynamic> json) {
    final rawIn = json['incoming'];
    final rawOut = json['outgoing'];
    return DrawerRequestsBundle(
      incoming: rawIn is List
          ? rawIn
              .whereType<Map<String, dynamic>>()
              .map(DrawerAccessRequestItem.fromJson)
              .toList(growable: false)
          : const <DrawerAccessRequestItem>[],
      outgoing: rawOut is List
          ? rawOut
              .whereType<Map<String, dynamic>>()
              .map(DrawerAccessRequestItem.fromJson)
              .toList(growable: false)
          : const <DrawerAccessRequestItem>[],
    );
  }
}
