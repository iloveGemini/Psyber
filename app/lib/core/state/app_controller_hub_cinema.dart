part of 'app_controller.dart';

extension AppControllerHubCinema on AppController {
  Future<CinemaBridgeInfo?> refreshCinemaBridgeStatus() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    try {
      final info = await _api.getCinemaBridgeStatus(profile);
      if (!_disposed) {
        cinemaBridgeNotifier.value = info;
      }
      return info;
    } catch (_) {
      return null;
    }
  }

  Future<CinemaCharactersSnapshot?> refreshCinemaCharacters({String? drama}) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    try {
      final snap = await _api.listCinemaCharacters(profile, drama: drama);
      if (!_disposed) {
        cinemaCharactersNotifier.value = snap.characters;
        cinemaProposalsNotifier.value = snap.proposals;
        cinemaProposalsLoadedNotifier.value = true;
      }
      return snap;
    } catch (_) {
      return null;
    }
  }

  Future<void> decideCinemaProposal(
    String proposalId, {
    required String action,
    String? name,
    String? aliases,
    String? visualTraits,
    String? currentOutfit,
    String? speechRelations,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    final remaining = await _api.decideCinemaProposal(
      profile,
      proposalId,
      action: action,
      name: name,
      aliases: aliases,
      visualTraits: visualTraits,
      currentOutfit: currentOutfit,
      speechRelations: speechRelations,
    );
    if (!_disposed) {
      cinemaProposalsNotifier.value = remaining;
      cinemaProposalsLoadedNotifier.value = true;
      unawaited(refreshCinemaCharacters());
    }
  }

  Future<void> deleteCinemaCharacter(String name, {String? drama}) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteCinemaCharacter(profile, name, drama: drama);
    if (!_disposed) {
      unawaited(refreshCinemaCharacters(drama: drama));
    }
  }

  Future<CinemaCastCandidatesResponse?> fetchCinemaCastCandidates({
    String? drama,
    String? query,
    int? tmdbId,
    String? mediaType,
    int limit = 20,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.fetchCinemaCastCandidates(
      profile,
      drama: drama,
      query: query,
      tmdbId: tmdbId,
      mediaType: mediaType,
      limit: limit,
    );
  }

  Future<CinemaBindResult?> bindCinemaTmdb({
    required int tmdbId,
    required String mediaType,
    String? sourceAlias,
    String? titleHint,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.bindCinemaTmdb(
      profile,
      tmdbId: tmdbId,
      mediaType: mediaType,
      sourceAlias: sourceAlias,
      titleHint: titleHint,
    );
    if (!_disposed) {
      unawaited(
        refreshCinemaCharacters(
          drama: res.drama.isNotEmpty ? res.drama : null,
        ),
      );
    }
    return res;
  }

  Future<CinemaCastImportResult?> importCinemaCast({
    String? drama,
    bool overwriteAvatar = false,
    int? bindTmdbId,
    String? bindMediaType,
    String? bindSourceAlias,
    String? bindTitleHint,
    required List<CinemaCastImportItem> items,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.importCinemaCast(
      profile,
      drama: drama,
      overwriteAvatar: overwriteAvatar,
      bindTmdbId: bindTmdbId,
      bindMediaType: bindMediaType,
      bindSourceAlias: bindSourceAlias,
      bindTitleHint: bindTitleHint,
      items: items,
    );
    if (!_disposed) {
      cinemaCharactersNotifier.value = res.characters;
    }
    return res;
  }

  Future<CinemaStartResult?> startCinemaActivity({
    String? title,
    String mode = 'together',
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final result = await _api.startCinemaActivity(
      profile,
      title: title,
      mode: mode,
    );
    if (!_disposed) {
      activeActivityNotifier.value = result.session;
      if (result.bridge != null) {
        cinemaBridgeNotifier.value = result.bridge;
      } else {
        unawaited(refreshCinemaBridgeStatus());
      }
      if (!result.session.isSoloCinema) {
        unawaited(refreshCinemaCharacters());
      }
    }
    return result;
  }

  /// Spec 12 §4.1：运行中热切换观影模式（'solo' ↔ 'together'），不断前情不重选窗口。
  Future<ActivitySessionView?> setCinemaWatchMode(String mode) async {
    final profile = profileNotifier.value;
    final current = activeActivityNotifier.value;
    if (profile == null || current == null || !current.isCinema) return null;
    final updated = await _api.setCinemaWatchMode(
      profile,
      mode,
      sessionId: current.id,
    );
    if (!_disposed) {
      activeActivityNotifier.value = updated;
      if (!updated.isSoloCinema) {
        unawaited(refreshCinemaCharacters());
      } else {
        cinemaProposalsNotifier.value = const <CinemaCharacterProposal>[];
        cinemaProposalsLoadedNotifier.value = true;
      }
      unawaited(refreshCinemaBridgeStatus());
    }
    return updated;
  }

  Future<CinemaWindowList> listCinemaWindows() async {
    final profile = profileNotifier.value;
    if (profile == null) return const CinemaWindowList();
    return _api.listCinemaWindows(profile);
  }

  Future<void> selectCinemaWindow(int windowId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.selectCinemaWindow(profile, windowId);
    await Future.wait<void>([
      refreshCinemaBridgeStatus(),
      _refreshActivitySlot(profile),
    ]);
    unawaited(refreshCinemaCharacters());
  }

  Future<void> setCinemaMode(String mode) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.setCinemaMode(profile, mode);
    await Future.wait<void>([
      refreshCinemaBridgeStatus(),
      _refreshActivitySlot(profile),
    ]);
  }

  /// 按会话 ID 复用在途结束伴看请求，避免顶部横幅/抽屉/控制台或跨页重建时重复提交 POST /end。
  Future<void> endActiveCinema() {
    final profile = profileNotifier.value;
    final session = activeActivityNotifier.value;
    if (profile == null || session == null) return Future<void>.value();
    final existing = _endingCinemaFutures[session.id];
    if (existing != null) return existing;
    final reqSessionId = session.id;
    late final Future<void> task;
    task = () async {
      try {
        await _api.endCinemaActivity(profile, sessionId: reqSessionId);
        if (!_disposed && activeActivityNotifier.value?.id == reqSessionId) {
          activeActivityNotifier.value = null;
          cinemaCharactersNotifier.value = const <CinemaCharacterItem>[];
          cinemaProposalsNotifier.value = const <CinemaCharacterProposal>[];
          cinemaProposalsLoadedNotifier.value = true;
          unawaited(refreshCinemaBridgeStatus());
        }
      } finally {
        if (identical(_endingCinemaFutures[reqSessionId], task)) {
          // Map.remove 返回被摘除的已完成 Future，并非发起新异步操作；赋给 _ 消除 unawaited_futures 误报
          final _ = _endingCinemaFutures.remove(reqSessionId);
        }
      }
    }();
    _endingCinemaFutures[reqSessionId] = task;
    return task;
  }

  // ── 架子（Activity Hub Phase 1a 影视 + Phase 1b 音乐，底层预留 book） ────

  Future<List<HubItemSummary>> listHubItems({
    String kind = 'screen',
    String? status,
    String? actor,
    String? query,
    int? limit,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <HubItemSummary>[];
    return _api.listHubItems(
      profile,
      kind: kind,
      status: status,
      actor: actor,
      query: query,
      limit: limit,
    );
  }

  Future<HubItemSummary?> createHubItem({
    String kind = 'screen',
    required String title,
    String? status,
    int? tmdbId,
    String? mediaType,
    String? musicType,
    String? neteaseId,
    bool isCustomPlaylist = false,
    String? creator,
    int? year,
    String? overview,
    List<String>? tags,
    String? isbn,
    String? publisher,
    String? albumName,
    int? durationSec,
    String? coverUrl,
    List<HubMusicTrackEntry>? tracks,
    bool autoEnrich = true,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.createHubItem(
      profile,
      kind: kind,
      title: title,
      status: status,
      tmdbId: tmdbId,
      mediaType: mediaType,
      musicType: musicType,
      neteaseId: neteaseId,
      isCustomPlaylist: isCustomPlaylist,
      creator: creator,
      year: year,
      overview: overview,
      tags: tags,
      isbn: isbn,
      publisher: publisher,
      albumName: albumName,
      durationSec: durationSec,
      coverUrl: coverUrl,
      tracks: tracks,
      autoEnrich: autoEnrich,
    );
  }

  Future<HubItemDetail?> getHubItemDetail(String itemId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final detail = await _api.getHubItemDetail(profile, itemId);
    unawaited(refreshSpaceUnseen());
    return detail;
  }

  Future<HubItemRecord?> patchHubItem(
    String itemId,
    Map<String, Object?> patch,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.patchHubItem(profile, itemId, patch);
  }

  Future<void> deleteHubItem(String itemId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteHubItem(profile, itemId);
  }

  Future<HubMergeResult?> mergeHubItems(
    String targetItemId, {
    required String sourceItemId,
    bool? preferSourceWatchSource,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.mergeHubItems(
      profile,
      targetItemId,
      sourceItemId: sourceItemId,
      preferSourceWatchSource: preferSourceWatchSource,
    );
  }

  Future<HubItemRecord?> enrichHubItem(
    String itemId, {
    int? tmdbId,
    String? mediaType,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.enrichHubItem(
      profile,
      itemId,
      tmdbId: tmdbId,
      mediaType: mediaType,
    );
  }

  Future<List<TmdbSearchCandidate>> searchHubTmdb(String query) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <TmdbSearchCandidate>[];
    return _api.searchHubTmdb(profile, query);
  }

  Future<List<HubMusicSearchCandidate>> searchHubMusic(
    String query, {
    String type = 'track',
    int limit = 15,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return const <HubMusicSearchCandidate>[];
    return _api.searchHubMusic(profile, query, type: type, limit: limit);
  }

  Future<List<MusicPlaylistSummaryView>> listHubNeteasePlaylists() async {
    final profile = profileNotifier.value;
    if (profile == null) return const <MusicPlaylistSummaryView>[];
    return _api.listHubNeteasePlaylists(profile);
  }

  Future<MusicPlaybackStateView?> playHubMusicItem(
    String itemId, {
    String? trackId,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final state = await _api.playHubMusicItem(profile, itemId, trackId: trackId);
    await musicController.playFromServerState(state);
    return state;
  }

  Future<HubMusicLyricsView?> getHubMusicLyrics(String itemId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getHubMusicLyrics(profile, itemId);
  }

  Future<HubItemRecord?> addHubPlaylistTrack(
    String itemId, {
    required String neteaseId,
    String? title,
    String? artist,
    String? album,
    int? durationSec,
    String? coverUrl,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.addHubPlaylistTrack(
      profile,
      itemId,
      neteaseId: neteaseId,
      title: title,
      artist: artist,
      album: album,
      durationSec: durationSec,
      coverUrl: coverUrl,
    );
  }

  Future<HubItemRecord?> removeHubPlaylistTrack(
    String itemId,
    String trackId,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.removeHubPlaylistTrack(profile, itemId, trackId);
  }

  Future<bool> getHubTmdbKeyConfigured() async {
    final profile = profileNotifier.value;
    if (profile == null) return false;
    return _api.getHubTmdbKeyConfigured(profile);
  }

  Future<bool> setHubTmdbKey(String? key) async {
    final profile = profileNotifier.value;
    if (profile == null) return false;
    return _api.setHubTmdbKey(profile, key);
  }

  Future<HubOpenListConfig?> getHubOpenListConfig() async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getHubOpenListConfig(profile);
  }

  Future<HubOpenListConfig?> updateHubOpenListConfig(Map<String, Object?> patch) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.updateHubOpenListConfig(profile, patch);
  }

  Future<HubOpenListTestResult?> testHubOpenListConnection({
    Map<String, Object?>? draft,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.testHubOpenListConnection(profile, draft: draft);
  }

  Future<HubOpenListBrowseResult?> browseHubOpenList({
    String? path,
    bool refresh = false,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.browseHubOpenList(profile, path: path, refresh: refresh);
  }

  Future<HubOpenListImportResult?> importFromHubOpenList(
    Map<String, Object?> payload,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.importFromHubOpenList(profile, payload);
  }

  Future<HubOpenListPlayback?> resolveHubOpenListPlayback({
    String? itemId,
    String? path,
    bool? isDir,
    String? episodePath,
    int? season,
    int? episode,
    bool? recordLastFile,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.resolveHubOpenListPlayback(
      profile,
      itemId: itemId,
      path: path,
      isDir: isDir,
      episodePath: episodePath,
      season: season,
      episode: episode,
      recordLastFile: recordLastFile,
    );
  }

  Future<void> _ensureCinemaModeAfterLaunch(
    String? startCinemaMode, {
    String? title,
  }) async {
    final mode = startCinemaMode;
    if (mode == null || (mode != 'together' && mode != 'solo')) return;
    final active = activeActivityNotifier.value;
    if (active == null) {
      await startCinemaActivity(title: title, mode: mode);
    } else if (active.isCinema) {
      final currentMode = active.isSoloCinema ? 'solo' : 'together';
      if (currentMode != mode) {
        await setCinemaWatchMode(mode);
      } else {
        unawaited(refreshCinemaBridgeStatus());
      }
    }
  }

  Future<WatchSourceLaunchResult> _finishLaunchWithCinemaMode(
    WatchSourceLaunchResult launched, {
    required String title,
    required String? startCinemaMode,
  }) async {
    if (!launched.ok || startCinemaMode == null) return launched;
    String? warning;
    try {
      await _ensureCinemaModeAfterLaunch(startCinemaMode, title: title);
    } on ApiException catch (e) {
      final modeLabel = startCinemaMode == 'solo' ? '独看记录' : '一起看';
      warning = '已打开播放，但未能开启$modeLabel：${e.message}';
    } catch (e) {
      final modeLabel = startCinemaMode == 'solo' ? '独看记录' : '一起看';
      warning = '已打开播放，但未能开启$modeLabel：$e';
    }
    if (warning == null) return launched;
    return WatchSourceLaunchResult(
      ok: true,
      launchedTarget: launched.launchedTarget,
      warning: warning,
    );
  }

  Future<WatchSourceLaunchResult> _launchPlaybackSource({
    required String title,
    required bool isOpenList,
    String? itemId,
    String? openlistPath,
    bool? openlistIsDir,
    String? episodePath,
    String? appName,
    String? bundleId,
    String? url,
    String? startCinemaMode,
  }) async {
    final cleanUrl = (url ?? '').trim();
    if (isOpenList) {
      // 移动端 / Web 若已补充网页或分享链接，优先回退外链唤起（Spec 12 §4.2）
      if ((kIsWeb || defaultTargetPlatform != TargetPlatform.macOS) &&
          cleanUrl.isNotEmpty) {
        final fallback = await DesktopMediaBridge.launchWatchSource(
          url: cleanUrl,
        );
        return _finishLaunchWithCinemaMode(
          fallback,
          title: title,
          startCinemaMode: startCinemaMode,
        );
      }
      try {
        final playback = await resolveHubOpenListPlayback(
          itemId: itemId,
          path: itemId == null ? openlistPath : null,
          isDir: itemId == null ? openlistIsDir : null,
          episodePath: episodePath,
        );
        if (playback == null || playback.iinaUrl.isEmpty) {
          return const WatchSourceLaunchResult(ok: false, message: '未能解析 OpenList 播放链接');
        }
        final launched = await DesktopMediaBridge.launchIinaStream(
          playback.iinaUrl,
          title: title,
        );
        if (!launched.ok) {
          diagnosticsBuffer.record(
            level: 'warn',
            category: 'cowatch',
            event: 'iina.launch_failed',
            msg: '未能唤起 IINA 播放器',
          );
        }
        return await _finishLaunchWithCinemaMode(
          launched,
          title: title,
          startCinemaMode: startCinemaMode,
        );
      } on ApiException catch (e) {
        return WatchSourceLaunchResult(ok: false, message: e.message);
      } catch (e) {
        return WatchSourceLaunchResult(ok: false, message: '解析 OpenList 播放链接失败：$e');
      }
    }

    final launched = await DesktopMediaBridge.launchWatchSource(
      appName: appName,
      bundleId: bundleId,
      url: url,
    );
    return _finishLaunchWithCinemaMode(
      launched,
      title: title,
      startCinemaMode: startCinemaMode,
    );
  }

  /// 统一拉起影视作品的观看来源：
  /// - OpenList 片源：实时向服务端换取新鲜签名直链并唤起 macOS IINA；
  /// - 原生 App / 网页链接：沿用原生 NSWorkspace / 外链唤起；
  /// - 可选顺手联动开启或切换「一起看 / 独看记录」。
  Future<WatchSourceLaunchResult> launchHubWatchSource(
    HubItemRecord item, {
    String? episodePath,
    String? startCinemaMode,
  }) async {
    final ws = item.watchSource;
    if (ws == null || !ws.canLaunch) {
      return const WatchSourceLaunchResult(ok: false, message: '暂未记录可拉起的观看来源');
    }
    return _launchPlaybackSource(
      title: item.title,
      isOpenList: ws.isOpenList,
      itemId: item.id,
      openlistPath: ws.openlistPath,
      openlistIsDir: ws.openlistIsDir,
      episodePath: episodePath,
      appName: ws.appName,
      bundleId: ws.bundleId,
      url: ws.url,
      startCinemaMode: startCinemaMode,
    );
  }

  /// 直接从 OpenList 片库浏览器用 IINA 播放指定文件或目录（可选同时开启一起看/独看）。
  Future<WatchSourceLaunchResult> launchOpenListPath({
    required String path,
    bool? isDir,
    String? episodePath,
    String? title,
    String? startCinemaMode,
  }) async {
    try {
      final playback = await resolveHubOpenListPlayback(
        path: path,
        isDir: isDir,
        episodePath: episodePath,
      );
      if (playback == null || playback.iinaUrl.isEmpty) {
        return const WatchSourceLaunchResult(ok: false, message: '未能解析 OpenList 播放链接');
      }
      final launched = await DesktopMediaBridge.launchIinaStream(
        playback.iinaUrl,
        title: title ?? playback.fileName,
      );
      if (!launched.ok) {
        diagnosticsBuffer.record(
          level: 'warn',
          category: 'cowatch',
          event: 'iina.launch_failed',
          msg: '未能唤起 IINA 播放器',
        );
      }
      return await _finishLaunchWithCinemaMode(
        launched,
        title: title ?? playback.fileName,
        startCinemaMode: startCinemaMode,
      );
    } on ApiException catch (e) {
      return WatchSourceLaunchResult(ok: false, message: e.message);
    } catch (e) {
      return WatchSourceLaunchResult(ok: false, message: '解析 OpenList 播放链接失败：$e');
    }
  }

  /// 响应聊天流里的「一起看电影」邀请卡：
  /// - 附带 OpenList 片源：实时换取新鲜签名直链并用 IINA 播放，再按需联动开启伴看；
  /// - 附带网页或原生播放器来源：直接唤起并联动伴看；
  /// - 无直连片源：直接开启「一起看」伴看模式。
  Future<WatchSourceLaunchResult> acceptWatchInvite(
    WatchInviteCardItem invite, {
    String? startCinemaMode = 'together',
  }) async {
    final ws = invite.watchSource;
    if (ws != null && ((ws.isOpenList && ws.hasOpenListPath) || ws.canLaunch)) {
      return _launchPlaybackSource(
        title: invite.title,
        isOpenList: ws.isOpenList && ws.hasOpenListPath,
        itemId: invite.itemId,
        openlistPath: ws.openlistPath,
        openlistIsDir: ws.openlistIsDir,
        // 已关联 itemId 时不传卡片里的旧 openlistLastFile 快照，交由服务端按最新进度续播
        episodePath: invite.itemId != null
            ? invite.episodePath
            : (invite.episodePath ?? ws.openlistLastFile),
        appName: ws.appName,
        bundleId: ws.bundleId,
        url: ws.url,
        startCinemaMode: startCinemaMode,
      );
    }

    try {
      await _ensureCinemaModeAfterLaunch(
        startCinemaMode ?? 'together',
        title: invite.title,
      );
      return const WatchSourceLaunchResult(ok: true, message: '已开启一起看模式');
    } on ApiException catch (e) {
      return WatchSourceLaunchResult(ok: false, message: e.message);
    } catch (e) {
      return WatchSourceLaunchResult(ok: false, message: '开启一起看模式失败：$e');
    }
  }

  Future<HubParticipantRecord?> updateHubUserParticipant(
    String itemId,
    Map<String, Object?> patch,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.updateHubUserParticipant(profile, itemId, patch);
  }

  Future<HubNoteView?> addHubNote(
    String itemId, {
    required String body,
    String noteType = 'note',
    String? quoteText,
    int? season,
    int? episode,
    int? chapter,
    int? para,
    String? anchorLabel,
    bool? spoilerGuard,
    String? replyToNoteId,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.addHubNote(
      profile,
      itemId,
      body: body,
      noteType: noteType,
      quoteText: quoteText,
      season: season,
      episode: episode,
      chapter: chapter,
      para: para,
      anchorLabel: anchorLabel,
      spoilerGuard: spoilerGuard,
      replyToNoteId: replyToNoteId,
    );
  }

  Future<HubNoteView?> updateHubNote(
    String itemId,
    String noteId,
    Map<String, Object?> patch,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.updateHubNote(profile, itemId, noteId, patch);
  }

  Future<void> deleteHubNote(String itemId, String noteId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteHubNote(profile, itemId, noteId);
  }

  Future<HubNoteView?> openHubNote(String itemId, String noteId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.openHubNote(profile, itemId, noteId);
  }

  Future<HubPlotEntryView?> revealHubPlot(String itemId, String plotId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.revealHubPlot(profile, itemId, plotId);
  }

  Future<HubPlotEntryView?> resynthesizeHubPlot(String itemId, String plotId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.resynthesizeHubPlot(profile, itemId, plotId);
  }

  Future<void> deleteHubPlot(String itemId, String plotId) async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.deleteHubPlot(profile, itemId, plotId);
  }

  Future<HubItemSummary?> importHubBook({
    List<int>? bytes,
    String? filename,
    String? localFilePath,
    String? itemId,
    String? title,
    String? creator,
    String? status,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.importHubBook(
      profile,
      bytes: bytes,
      filename: filename,
      localFilePath: localFilePath,
      itemId: itemId,
      title: title,
      creator: creator,
      status: status,
    );
    hubRevisionNotifier.value += 1;
    return res;
  }

  Future<HubItemRecord?> uploadHubItemCover(
    String itemId, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.uploadHubItemCover(
      profile,
      itemId,
      bytes: bytes,
      filename: filename,
      mimeType: mimeType,
    );
    hubRevisionNotifier.value += 1;
    return res;
  }

  Future<HubBookTocView?> getHubBookToc(String itemId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final toc = await _api.getHubBookToc(profile, itemId);
    unawaited(refreshSpaceUnseen());
    return toc;
  }

  Future<HubBookChapterDetail?> getHubBookChapter(
    String itemId,
    int chapterIndex,
  ) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    return _api.getHubBookChapter(profile, itemId, chapterIndex);
  }

  Future<HubBookSearchResult?> searchHubBook(
    String itemId,
    String query, {
    int limit = 50,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final trimmed = query.trim();
    if (trimmed.isEmpty) {
      return HubBookSearchResult(itemId: itemId, query: '');
    }
    return _api.searchHubBook(profile, itemId, trimmed, limit: limit);
  }

  Future<HubBookTocView?> reindexHubBook(String itemId) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final res = await _api.reindexHubBook(profile, itemId);
    hubRevisionNotifier.value += 1;
    return res;
  }

  Future<ActivitySessionView?> startReadingActivity({
    required String itemId,
    int? chapterIndex,
    int? paraIndex,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final session = await _api.startReadingActivity(
      profile,
      itemId: itemId,
      chapterIndex: chapterIndex,
      paraIndex: paraIndex,
    );
    activeActivityNotifier.value = session;
    return session;
  }

  Future<ActivitySessionView?> updateReadingViewport({
    required String itemId,
    required int chapterIndex,
    required int paraIndex,
    bool syncProgress = true,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null) return null;
    final session = await _api.updateReadingViewport(
      profile,
      itemId: itemId,
      chapterIndex: chapterIndex,
      paraIndex: paraIndex,
      syncProgress: syncProgress,
    );
    activeActivityNotifier.value = session;
    return session;
  }

  Future<void> endReadingActivity() async {
    final profile = profileNotifier.value;
    if (profile == null) return;
    await _api.endReadingActivity(profile);
    if (activeActivityNotifier.value?.slug == 'reading') {
      activeActivityNotifier.value = null;
    }
  }

  /// 一键从伴看采集服务最近 60 秒内存缓存捞回刚刚剧声并挂到待发区（供伴看条与全屏悬浮窗共用）。
  Future<PendingCinemaAudioDraft?> captureCinemaAudioToDraft({
    int durationSec = 15,
    double secondsAgo = 0,
  }) async {
    final profile = profileNotifier.value;
    if (profile == null || capturingCinemaAudioNotifier.value) return null;
    capturingCinemaAudioNotifier.value = true;
    turnErrorNotifier.value = null;
    try {
      final clip = await _api.captureCinemaAudioClip(
        profile,
        durationSec: durationSec,
        secondsAgo: secondsAgo,
      );
      if (!_disposed) {
        pendingCinemaAudioNotifier.value = clip;
      }
      return clip;
    } on ApiException catch (e) {
      diagnosticsBuffer.record(
        level: 'warn',
        category: 'cowatch',
        event: 'cinema_audio.capture_failed',
        msg: '回溯伴看剧声失败（${e.code}）',
        statusCode: e.statusCode,
      );
      if (!_disposed) {
        turnErrorNotifier.value = e.message;
      }
      return null;
    } catch (e) {
      diagnosticsBuffer.record(
        level: 'warn',
        category: 'cowatch',
        event: 'cinema_audio.capture_failed',
        msg: '回溯伴看剧声失败（${e.runtimeType}）',
      );
      if (!_disposed) {
        turnErrorNotifier.value = '回溯伴看剧声失败，请确认视频正在播放且伴看音频回溯已开启';
      }
      return null;
    } finally {
      if (!_disposed) {
        capturingCinemaAudioNotifier.value = false;
      }
    }
  }

  void clearPendingCinemaAudio() {
    if (!_disposed) {
      pendingCinemaAudioNotifier.value = null;
    }
  }
}
