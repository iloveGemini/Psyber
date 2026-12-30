part of 'app_controller.dart';

extension AppControllerSpace on AppController {
  // ==================== Spec 09：共享书桌与双向对称抽屉 ====================

  String? deskRawUrl(
    String relPath, {
    bool peek = false,
    bool includeToken = true,
  }) {
    final profile = profileNotifier.value;
    if (profile == null || relPath.trim().isEmpty) return null;
    final base = profile.baseUrl.trim().replaceAll(RegExp(r'/+$'), '');
    final uri = Uri.parse('$base/api/v1/desk/raw').replace(
      queryParameters: <String, String>{
        'path': relPath,
        if (peek) 'peek': '1',
        if (includeToken && profile.token.isNotEmpty) 'token': profile.token,
      },
    );
    return uri.toString();
  }

  Future<DeskOverview> loadDeskOverview({int doorLimit = 30}) async {
    final profile = profileNotifier.value;
    if (profile == null) return const DeskOverview();
    final overview = await _api.getDeskOverview(profile, doorLimit: doorLimit);
    if (!_disposed) {
      deskUnseenCountNotifier.value = overview.unseenCount;
    }
    return overview;
  }

  Future<DeskNoteDetail?> loadDeskFile(String path, {bool markSeen = true}) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final detail = await _api.getDeskFile(profile, path, markSeen: markSeen);
    if (markSeen) {
      unawaited(refreshSpaceUnseen());
    }
    return detail;
  }

  Future<List<int>?> loadDeskRawBytes(String path) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final bytes = await _api.getDeskRawBytes(profile, path);
    unawaited(refreshSpaceUnseen());
    return bytes;
  }

  Future<DeskNoteDetail?> createDeskNote({
    String? title,
    String kind = 'note',
    required String content,
    bool pinned = false,
    List<String> images = const <String>[],
    String? unlockAt,
    String? folder,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.createDeskNote(
      profile,
      title: title,
      kind: kind,
      content: content,
      pinned: pinned,
      images: images,
      unlockAt: unlockAt,
      folder: folder,
    );
    deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
    return item;
  }

  Future<DeskNoteDetail?> updateDeskFile({
    required String path,
    String? title,
    String? content,
    String? kind,
    bool? pinned,
    List<String>? images,
    String? unlockAt,
    bool clearUnlockAt = false,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.updateDeskFile(
      profile,
      path: path,
      title: title,
      content: content,
      kind: kind,
      pinned: pinned,
      images: images,
      unlockAt: unlockAt,
      clearUnlockAt: clearUnlockAt,
    );
    deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
    return item;
  }

  Future<DeskNoteDetail?> unsealDeskNote(String path) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.unsealDeskNote(profile, path);
    deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
    return item;
  }

  Future<void> deleteDeskFile(String path) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteDeskFile(profile, path);
    deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
  }

  Future<UserDrawerNoteDetail?> moveDeskToUserDrawer(String path) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final note = await _api.moveDeskToUserDrawer(profile, path);
    deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return note;
  }

  Future<List<UserDrawerNoteSummary>> listMyDrawerNotes({
    String? kind,
    String? query,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <UserDrawerNoteSummary>[];
    return _api.listMyDrawerNotes(profile, kind: kind, query: query);
  }

  Future<UserDrawerNoteDetail?> loadMyDrawerNote(String id) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getMyDrawerNote(profile, id);
  }

  Future<UserDrawerNoteDetail?> createMyDrawerNote({
    String? title,
    String kind = 'note',
    required String content,
    bool visibleTitle = false,
    List<String> images = const <String>[],
    String? unlockAt,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.createMyDrawerNote(
      profile,
      title: title,
      kind: kind,
      content: content,
      visibleTitle: visibleTitle,
      images: images,
      unlockAt: unlockAt,
    );
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return item;
  }

  Future<UserDrawerNoteDetail?> updateMyDrawerNote(
    String id, {
    String? title,
    String? content,
    String? kind,
    bool? visibleTitle,
    List<String>? images,
    String? unlockAt,
    bool clearUnlockAt = false,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.updateMyDrawerNote(
      profile,
      id,
      title: title,
      content: content,
      kind: kind,
      visibleTitle: visibleTitle,
      images: images,
      unlockAt: unlockAt,
      clearUnlockAt: clearUnlockAt,
    );
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return item;
  }

  Future<UserDrawerNoteDetail?> unsealMyDrawerNote(String id) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.unsealMyDrawerNote(profile, id);
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return item;
  }

  Future<void> deleteMyDrawerNote(String id) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteMyDrawerNote(profile, id);
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
  }

  Future<DeskNoteDetail?> moveMyDrawerNoteToDesk(String id) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.moveMyDrawerNoteToDesk(profile, id);
    deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return item;
  }

  Future<void> shareMyDrawerNoteOnce(String id, {String? message}) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.shareMyDrawerNoteOnce(profile, id, message: message);
  }

  Future<List<UserCollectionItem>> listMyCollections({
    String? kind,
    String? query,
    int limit = 50,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <UserCollectionItem>[];
    return _api.listMyCollections(profile, kind: kind, query: query, limit: limit);
  }

  Future<UserCollectionItem?> createMyCollection({
    required String kind,
    String? title,
    String excerpt = '',
    String note = '',
    String? mediaHash,
    String? sourceEventId,
    String? sourceSessionId,
    String? sourceHubItemId,
    String? sourceAuthor,
    int? sourceCreatedAt,
    List<String> tags = const <String>[],
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.createMyCollection(
      profile,
      kind: kind,
      title: title,
      excerpt: excerpt,
      note: note,
      mediaHash: mediaHash,
      sourceEventId: sourceEventId,
      sourceSessionId: sourceSessionId,
      sourceHubItemId: sourceHubItemId,
      sourceAuthor: sourceAuthor,
      sourceCreatedAt: sourceCreatedAt,
      tags: tags,
    );
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return item;
  }

  Future<UserCollectionItem?> updateMyCollection(
    String id, {
    String? title,
    String? note,
    List<String>? tags,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final item = await _api.updateMyCollection(
      profile,
      id,
      title: title,
      note: note,
      tags: tags,
    );
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return item;
  }

  Future<void> deleteMyCollection(String id) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteMyCollection(profile, id);
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
  }

  Future<List<ResidentDrawerEntrySummary>> listResidentDrawer() async {
    final profile = profileNotifier.value;
    if (profile == null) return const <ResidentDrawerEntrySummary>[];
    return _api.listResidentDrawer(profile);
  }

  Future<DrawerRequestsBundle> listDrawerRequests() async {
    final profile = profileNotifier.value;
    if (profile == null) return const DrawerRequestsBundle();
    final bundle = await _api.listDrawerRequests(profile);
    pendingIncomingDrawerRequestCountNotifier.value = bundle.pendingIncomingCount;
    return bundle;
  }

  Future<void> refreshSpaceUnseen() async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    try {
      final summary = await _api.getSpaceUnseen(profile);
      if (!_disposed) {
        deskUnseenCountNotifier.value = summary.deskCount;
        hubUnseenCountNotifier.value = summary.hubCount;
        bookUnseenCountNotifier.value = summary.bookUnseen;
        musicUnseenCountNotifier.value = summary.musicUnseen;
        screenUnseenCountNotifier.value = summary.screenUnseen;
      }
    } catch (_) {
      // 忽略旧版服务端不支持或静默探测异常
    }
  }

  Future<void> refreshDrawerRequestCount() async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    try {
      final bundle = await _api.listDrawerRequests(profile);
      if (!_disposed) {
        pendingIncomingDrawerRequestCountNotifier.value =
            bundle.pendingIncomingCount;
      }
    } catch (_) {
      // 忽略静默探测异常
    }
  }

  Future<DrawerAccessRequestItem?> requestResidentDrawerEntry({
    required String targetPath,
    String reason = '',
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final req = await _api.requestResidentDrawerEntry(
      profile,
      targetPath: targetPath,
      reason: reason,
    );
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return req;
  }

  Future<DrawerAccessRequestItem?> decideIncomingDrawerRequest(
    String requestId, {
    required String decision,
    String replyNote = '',
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final req = await _api.decideIncomingDrawerRequest(
      profile,
      requestId,
      decision: decision,
      replyNote: replyNote,
    );
    _updateDrawerRequestInTimeline(req);
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    if (decision == 'move_to_desk') {
      deskRevisionNotifier.value = deskRevisionNotifier.value + 1;
    }
    unawaited(refreshDrawerRequestCount());
    return req;
  }

  Future<DrawerAccessRequestItem?> cancelOutgoingDrawerRequest(
    String requestId,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final req = await _api.cancelOutgoingDrawerRequest(profile, requestId);
    drawerRevisionNotifier.value = drawerRevisionNotifier.value + 1;
    return req;
  }

  String? webcamImageUrl(
    String webcamId, {
    bool refresh = false,
    int? cacheBust,
  }) {
    final profile = profileNotifier.value;
    final id = webcamId.trim();
    if (profile == null || id.isEmpty) return null;
    final base = profile.baseUrl.trim().replaceAll(RegExp(r'/+$'), '');
    final encodedId = Uri.encodeComponent(id);
    final uri = Uri.parse('$base/api/v1/webcams/$encodedId/image').replace(
      queryParameters: <String, String>{
        'token': profile.token,
        if (refresh) 'refresh': '1',
        if (cacheBust != null) 'v': '$cacheBust',
      },
    );
    return uri.toString();
  }

  Future<WebcamWindowState?> loadWebcamWindow() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getWebcamWindow(profile);
  }

  Future<WebcamWindowState?> openWebcamWindow({
    String? webcamId,
    String? country,
    String? category,
    double? lat,
    double? lng,
    int? radiusKm,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final state = await _api.openWebcamWindow(
      profile,
      webcamId: webcamId,
      country: country,
      category: category,
      lat: lat,
      lng: lng,
      radiusKm: radiusKm,
    );
    webcamWindowUnseenNotifier.value = false;
    return state;
  }

  Future<WebcamSnapshotResult?> snapshotWebcamToMedia(String webcamId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.snapshotWebcamToMedia(profile, webcamId);
  }

  Future<List<WebcamFavoriteItem>> addWebcamFavorite({
    required String webcamId,
    String? title,
    String? location,
    String? detailUrl,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <WebcamFavoriteItem>[];
    return _api.addWebcamFavorite(
      profile,
      webcamId: webcamId,
      title: title,
      location: location,
      detailUrl: detailUrl,
    );
  }

  Future<List<WebcamFavoriteItem>> removeWebcamFavorite(String webcamId) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <WebcamFavoriteItem>[];
    return _api.removeWebcamFavorite(profile, webcamId);
  }

  void markWebcamWindowSeen() {
    if (webcamWindowUnseenNotifier.value) {
      webcamWindowUnseenNotifier.value = false;
    }
  }
}
