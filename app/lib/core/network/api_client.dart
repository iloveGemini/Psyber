import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import '../../features/hub/hub_models.dart';
import '../../features/space/space_models.dart';
import '../models/models.dart';

class ApiException implements Exception {
  const ApiException({
    required this.statusCode,
    required this.code,
    required this.message,
  });

  final int statusCode;
  final String code;
  final String message;

  bool get isEndpointUnavailable => statusCode == 404 || statusCode == 501;

  @override
  String toString() => 'ApiException($statusCode, $code): $message';
}

/// 预期内的连接取消（例如 App 切后台主动中断 SSE），绝不弹红色错误条。
class CanceledException implements Exception {
  const CanceledException();
}

/// 纯函数 SSE 行流解析器：支持 id / event / data / 空行落帧，忽略注释行。
Stream<SseEventFrame> parseSseLines(Stream<String> lines) async* {
  String currentEvent = 'message';
  String? currentId;
  final dataLines = <String>[];

  await for (final line in lines) {
    if (line.isEmpty) {
      if (dataLines.isNotEmpty) {
        final raw = dataLines.join('\n');
        dataLines.clear();
        try {
          final decoded = jsonDecode(raw);
          if (decoded is Map<String, dynamic>) {
            yield SseEventFrame(event: currentEvent, data: decoded, id: currentId);
          }
        } catch (_) {
          // 忽略无法解析的损坏帧
        }
      }
      currentEvent = 'message';
      currentId = null;
      continue;
    }
    if (line.startsWith(':')) continue;
    if (line.startsWith('id:')) {
      currentId = line.substring(3).trim();
    } else if (line.startsWith('event:')) {
      currentEvent = line.substring(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.add(line.substring(5).trimLeft());
    }
  }
}

/// Psyber 客户端网络接口（支持 Ring 1 核心端点与 Ring 1.5 扩展槽位；测试环境可注入内存 Fake）。
abstract class PsyberApiClient {
  Future<HealthInfo> checkHealth(String baseUrl);

  Future<ConnectionProfile> pair({
    required String baseUrl,
    required String code,
    required String deviceName,
    required String platform,
    String? clientId,
  });

  /// 仅限本机桌面端免码配对（读取 0600 local_pair.json 密钥）。
  Future<ConnectionProfile> localPair({
    required String baseUrl,
    required String secret,
    required String deviceName,
    required String platform,
    String? clientId,
  });

  /// 已配对设备为新设备签发 5 分钟一次性配对码与扫码二维码载荷。
  Future<IssuedPairCodeView> issuePairCode(ConnectionProfile profile);

  Future<GenesisStatus> getGenesis(ConnectionProfile profile);

  Future<void> submitGenesis(
    ConnectionProfile profile, {
    String? residentName,
    String? userName,
    String? userPronoun,
    required String timezone,
    String? sleepStart,
    String? sleepEnd,
    String? providerKind,
    String? baseUrl,
    String? modelName,
    String? apiKey,
  });

  Future<SettingsSnapshot> getSettings(ConnectionProfile profile);

  Future<SettingsSnapshot> updateSettings(
    ConnectionProfile profile,
    Map<String, dynamic> patch,
  );

  Future<void> updateLlmSettings(
    ConnectionProfile profile, {
    required String providerKind,
    required String modelName,
    String? baseUrl,
    String? apiKey,
  });

  Future<void> revokeDevice(ConnectionProfile profile, String deviceId);

  Future<DoorStatus> getDoor(ConnectionProfile profile);

  Future<HistoryPage> getHistory(
    ConnectionProfile profile, {
    String? beforeId,
    int limit = 50,
  });

  Future<UploadedMedia> uploadMedia(
    ConnectionProfile profile, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
  });

  Future<List<StickerView>> listStickers(ConnectionProfile profile);

  Future<StickerView> uploadSticker(
    ConnectionProfile profile, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
    required String id,
    required String label,
    String pack = 'default',
  });

  Future<SendMessageResult> sendMessage(
    ConnectionProfile profile, {
    required String clientMessageId,
    required String content,
    List<String>? attachments,
    String? stickerId,
    VideoClipInfo? videoClip,
    VoiceClipInfo? voiceClip,
    bool urgent = false,
    bool doorNote = false,
  });

  Future<void> deleteMessage(ConnectionProfile profile, String messageId);

  /// Ring 1.5：双向社交撤回（用户撤回自己的消息，Psyber 仅见占位不知原文）。
  Future<TimelineItem> retractMessage(ConnectionProfile profile, String messageId);

  /// Ring 1.5：重新触发图片/短视频附件摘要或伴看剧情摘要生成（kind 可选 'attachment' | 'cinema'）。
  Future<void> retryAttachmentDigest(
    ConnectionProfile profile,
    String messageId, {
    String? kind,
  });

  /// Ring 1.5：首次点开 Psyber 分享卡上报拆阅回执。
  Future<int?> openShare(ConnectionProfile profile, String shareId);

  /// 首次点开 Psyber 留下的门缝纸条上报拆封。
  Future<int?> openDoorNote(ConnectionProfile profile, String messageId);

  /// Ring 1.5：读取用户双人状态签（心绪短句 + 勿扰开关）。
  Future<UserStatus> getUserStatus(ConnectionProfile profile);

  /// Ring 1.5：更新用户双人状态签。
  Future<UserStatus> updateUserStatus(
    ConnectionProfile profile, {
    String? moodText,
    bool clearMood = false,
    bool? undisturbed,
  });

  /// Ring 1.5：失败轮次原地无痕重试（不重复插入用户消息）。
  Future<String?> retryTurn(ConnectionProfile profile, String turnId);

  /// Ring 1.5：用户手动触发「存记忆换段」。
  Future<WrapUpResult> wrapUpSession(ConnectionProfile profile);

  /// Ring 1.5：编辑末条用户消息（Ring 1 服务端返回 404 时由上层温和提示）。
  Future<TimelineItem> editMessage(
    ConnectionProfile profile,
    String messageId,
    String content,
  );

  /// Ring 1.5：重摇助手回复。
  Future<void> rerollMessage(ConnectionProfile profile, String messageId);

  /// Ring 1.5：切换历史版本组。
  Future<TimelineItem> switchMessageVersion(
    ConnectionProfile profile,
    String messageId,
    int version,
  );

  Future<void> abortTurn(ConnectionProfile profile, String turnId);

  Future<List<RecallTraceItem>> getTurnRecall(
    ConnectionProfile profile,
    String turnId,
  );

  Future<TurnRecallSnapshot> getTurnRecallDetail(
    ConnectionProfile profile,
    String turnId,
  ) async {
    final items = await getTurnRecall(profile, turnId);
    return TurnRecallSnapshot(items: items);
  }

  Future<void> submitRecallFeedback(
    ConnectionProfile profile, {
    required String turnId,
    required String verdict,
    String? cardPath,
    String? note,
  });

  /// Ring 1.5：拉取活跃活动会话（Ring 1 服务端未挂载时返回 null）。
  Future<ActivitySessionView?> getActiveActivity(ConnectionProfile profile);

  /// Ring 1.5：探测本地伴看采集服务状态（如 cowatch serve）。
  Future<CinemaBridgeInfo?> getCinemaBridgeStatus(ConnectionProfile profile);

  /// Ring 1.5 / Spec 12：开启观影会话（mode: 'together' 一起看 | 'solo' 独看记录）。
  Future<CinemaStartResult> startCinemaActivity(
    ConnectionProfile profile, {
    String? title,
    String mode = 'together',
  });

  /// Spec 12 §4.1：运行中热切换观影模式（'solo' ↔ 'together'）。
  Future<ActivitySessionView> setCinemaWatchMode(
    ConnectionProfile profile,
    String mode, {
    String? sessionId,
  });

  /// Ring 1.5：列出本地可伴看视频窗口及当前激活窗口状态。
  Future<CinemaWindowList> listCinemaWindows(ConnectionProfile profile);

  /// Ring 1.5：切换伴看锁定窗口（windowId=0 恢复自动识别）。
  Future<void> selectCinemaWindow(ConnectionProfile profile, int windowId);

  /// Ring 1.5：切换伴看内容识别模式（auto / drama / variety）。
  Future<void> setCinemaMode(ConnectionProfile profile, String mode);

  /// Ring 1.5：同步全屏影院悬浮伴看态（overlayMode）。
  Future<void> setCinemaOverlayMode(
    ConnectionProfile profile, {
    required bool enabled,
    String? sessionId,
  });

  /// Ring 1.5：结束观影伴看活动。
  Future<void> endCinemaActivity(
    ConnectionProfile profile, {
    String? sessionId,
  });

  /// Ring 1.5：拉取当前剧集已确认角色表与待确认角色提案。
  Future<CinemaCharactersSnapshot> listCinemaCharacters(
    ConnectionProfile profile, {
    String? drama,
  });

  /// Ring 1.5：手动删除当前剧集指定角色。
  Future<void> deleteCinemaCharacter(
    ConnectionProfile profile,
    String name, {
    String? drama,
  });

  /// Ring 1.5：审批伴看角色变更提案（approve / edit_and_approve / reject）。
  Future<List<CinemaCharacterProposal>> decideCinemaProposal(
    ConnectionProfile profile,
    String proposalId, {
    required String action,
    String? name,
    String? aliases,
    String? visualTraits,
    String? currentOutfit,
    String? speechRelations,
  });

  /// Ring 1.5：拉取当前剧集 TMDB 主演候选列表。
  Future<CinemaCastCandidatesResponse> fetchCinemaCastCandidates(
    ConnectionProfile profile, {
    String? drama,
    String? query,
    int? tmdbId,
    String? mediaType,
    int limit = 20,
  });

  /// Ring 1.5：将当前伴看原始剧名/本地文件名永久绑定到指定 TMDB 条目。
  Future<CinemaBindResult> bindCinemaTmdb(
    ConnectionProfile profile, {
    required int tmdbId,
    required String mediaType,
    String? sourceAlias,
    String? titleHint,
  });

  /// Ring 1.5：批量导入伴看主演到当前剧集角色表（可选顺带绑定 TMDB 原名别名）。
  Future<CinemaCastImportResult> importCinemaCast(
    ConnectionProfile profile, {
    String? drama,
    bool overwriteAvatar = false,
    int? bindTmdbId,
    String? bindMediaType,
    String? bindSourceAlias,
    String? bindTitleHint,
    required List<CinemaCastImportItem> items,
  });

  /// Ring 1.5：读取设置页消耗统计（支持按 days 范围筛选）。
  Future<UsageStatsSnapshot> getUsageStats(ConnectionProfile profile, {int? days});

  /// 拉取服务商下可发现模型清单（含 models.dev 元数据与手工覆写）。
  Future<List<DiscoveredModelView>> listLlmModels(
    ConnectionProfile profile, {
    String? provider,
  });

  /// 手动触发 models.dev 模型元数据目录同步。
  Future<ModelCatalogSyncResult> syncModelCatalog(ConnectionProfile profile);

  /// Ring 1.5 / Spec 11：一键模型连通测试与按需多模态能力探测。
  Future<LlmTestResult> testLlmModel(
    ConnectionProfile profile, {
    required String provider,
    required String model,
    List<String>? probe,
    bool force = false,
  });

  /// 官方白名单 OAuth 登录（仅 openai / openrouter）：发起授权会话。
  Future<OAuthSessionView> startLlmOAuth(
    ConnectionProfile profile, {
    required String kind,
    String? providerId,
  });

  /// 轮询官方 OAuth 授权会话状态。
  Future<OAuthSessionView> getLlmOAuthSession(
    ConnectionProfile profile,
    String sessionId,
  );

  /// 远程服务端场景下手动提交浏览器回调 URL 或授权码。
  Future<void> submitLlmOAuthInput(
    ConnectionProfile profile, {
    required String sessionId,
    required String input,
  });

  /// 取消进行中的 OAuth 授权会话并释放本地回调端口。
  Future<void> cancelLlmOAuthSession(
    ConnectionProfile profile,
    String sessionId,
  );

  /// 断开指定服务商的 OAuth 授权并清除本地凭证。
  Future<SettingsSnapshot> disconnectLlmOAuth(
    ConnectionProfile profile,
    String providerId,
  );

  /// 发送一条测试离线通知。
  Future<NotificationTestResult> testNotifications(ConnectionProfile profile);

  /// Ring 1.5：上传双人头像（who 为 user 或 resident）。
  Future<String> uploadAvatar(
    ConnectionProfile profile, {
    required String who,
    required List<int> bytes,
    required String filename,
    required String mimeType,
  });

  /// Ring 1.5：读取内置外部 MCP 生态预设清单。
  Future<List<McpPresetView>> getMcpPresets(ConnectionProfile profile);

  /// Ring 1.5：手动重连单个外部 MCP 服务器。
  Future<McpServerView?> reconnectMcpServer(ConnectionProfile profile, String serverId);

  /// Ring 2：读取透明感知账本（当前余光快照、各域计数与近期状态变化）。
  Future<PerceptionLedgerView> getPerceptionLedger(
    ConnectionProfile profile, {
    int limit = 50,
  });

  /// Ring 2：按域一键彻底擦除感知账本（desk / place / phone / weather / music / routine / ambient / presence / calendar_busy / habit / mobile / all）。
  Future<int> clearPerceptionLedger(
    ConnectionProfile profile,
    String scope,
  );

  /// Ring 2：清除 habit 清除水位并按当前算法从历史纯时间戳重新计算作息与互动节律基线（保留当日触发冷却）。
  Future<HabitProfileSummaryView?> recomputeHabitProfile(ConnectionProfile profile);

  /// Ring 2：客户端主动上报已就地脱敏的伴生余光感知（POST /api/v1/perception/report）。
  Future<void> reportPerception(
    ConnectionProfile profile,
    Map<String, dynamic> payload,
  );

  /// Ring 1.5/2：响应同步高风险工具审批卡。
  Future<void> resolveToolApproval(
    ConnectionProfile profile, {
    required String turnId,
    required String approvalId,
    required String decision,
    String scope = 'once',
  });

  /// 原生 ask_user 交互卡（含安全盲填直通浏览器）响应接口。
  Future<void> resolveAskUser(
    ConnectionProfile profile, {
    required String turnId,
    required String askId,
    required String action,
    List<String>? selectedOptions,
    String? text,
    String? reason,
  });

  /// Slice 5：读取内置唱片与音源总览状态（GET /api/v1/music/state）。
  Future<MusicOverviewView> getMusicState(ConnectionProfile profile);

  /// Slice 5：上报客户端播放态 / 切歌 / 白噪音切换（POST /api/v1/music/state）。
  Future<MusicPlaybackStateView> updateMusicState(
    ConnectionProfile profile,
    Map<String, dynamic> patch,
  );

  /// Spec 13 Phase 4：共享接力队列插播下一首（POST /api/v1/music/relay/next）。
  Future<MusicPlaybackStateView> enqueueMusicRelayNext(
    ConnectionProfile profile, {
    required MusicTrackView track,
    String? note,
  });

  /// Slice 5：按关键词搜索曲库（本地 + 已登录网易云）。
  Future<List<MusicTrackView>> searchMusic(
    ConnectionProfile profile, {
    required String query,
    String source = 'all',
    int limit = 15,
  });

  /// Slice 5：解析单曲播放链接与歌词。
  Future<MusicTrackView> parseMusicTrack(
    ConnectionProfile profile,
    String trackId,
  );

  /// Spec 13：拉取网易云歌单列表（默认仅网易云，不混入本地目录）。
  Future<List<MusicPlaylistSummaryView>> getMusicPlaylists(
    ConnectionProfile profile, {
    String source = 'netease',
  });

  /// Slice 5 / Spec 13：拉取歌单内曲目列表（兼容接口）。
  Future<List<MusicTrackView>> getMusicPlaylistTracks(
    ConnectionProfile profile,
    String playlistId, {
    int limit = 50,
    int offset = 0,
  });

  /// Spec 13：拉取歌单内曲目分页（含 hasMore）。
  Future<MusicPlaylistTracksPageView> getMusicPlaylistTracksPage(
    ConnectionProfile profile,
    String playlistId, {
    int limit = 50,
    int offset = 0,
  });

  /// Spec 13：网易云多类型搜索（歌单 / 专辑）。
  Future<List<MusicSearchPlaylistView>> searchMusicPlaylists(
    ConnectionProfile profile, {
    required String query,
    int limit = 15,
  });

  Future<List<MusicSearchAlbumView>> searchMusicAlbums(
    ConnectionProfile profile, {
    required String query,
    int limit = 15,
  });

  /// Spec 13：拉取网易云专辑详情与曲目。
  Future<MusicAlbumDetailView> getMusicAlbumDetail(
    ConnectionProfile profile,
    String albumId,
  );

  /// Spec 13：拉取网易云最近播放歌曲。
  Future<List<MusicRecentSongItemView>> getMusicRecentSongs(
    ConnectionProfile profile, {
    int limit = 50,
  });

  /// Spec 13：拉取歌曲或播客分页评论（支持最热 / 推荐 / 最新）。
  Future<MusicCommentsPageView> getMusicComments(
    ConnectionProfile profile, {
    required String id,
    String resourceType = 'song',
    String sort = 'hot',
    int pageNo = 1,
    int pageSize = 20,
    String? cursor,
  });

  /// Spec 13：展开单条评论的楼层回复。
  Future<MusicCommentFloorPageView> getMusicCommentFloor(
    ConnectionProfile profile, {
    required String parentCommentId,
    required String id,
    String resourceType = 'song',
    int limit = 20,
    int time = -1,
  });

  /// Spec 13：给歌曲或播客评论点赞/取消点赞。
  Future<bool> toggleMusicCommentLike(
    ConnectionProfile profile, {
    required String id,
    String resourceType = 'song',
    required String commentId,
    required bool like,
  });

  /// Slice 5：每日推荐。
  Future<List<MusicTrackView>> getMusicRecommend(ConnectionProfile profile);

  /// Slice 5：私人 FM。
  Future<List<MusicTrackView>> getMusicFm(
    ConnectionProfile profile, {
    List<String> excludeIds = const <String>[],
  });

  /// Slice 5：FM 垃圾桶标记跳过。
  Future<bool> trashMusicFmTrack(ConnectionProfile profile, String trackId);

  /// Slice 5：心动模式。
  Future<List<MusicTrackView>> getMusicIntelligence(
    ConnectionProfile profile, {
    required String trackId,
    required String playlistId,
  });

  /// Slice 5：红心喜欢 ID 列表。
  Future<List<String>> getMusicLikes(ConnectionProfile profile);

  /// Slice 5：红心喜欢 / 取消喜欢。
  Future<bool> toggleMusicLike(
    ConnectionProfile profile, {
    required String trackId,
    required bool like,
  });

  /// Slice 5：发起网易云二维码登录。
  Future<MusicQrView> createMusicQrLogin(ConnectionProfile profile);

  /// Slice 5：轮询网易云二维码扫码状态。
  Future<MusicQrCheckView> checkMusicQrLogin(
    ConnectionProfile profile,
    String unikey,
  );

  /// Slice 5：退出网易云音乐登录。
  Future<NeteaseAuthStatusView> logoutMusicNetease(ConnectionProfile profile);

  /// Spec 13 Phase 2：拉取持久化递歌队列（GET /api/v1/music/handovers）。
  Future<MusicHandoversPageView> getMusicHandovers(
    ConnectionProfile profile, {
    String status = 'pending',
    int limit = 20,
  });

  /// Spec 13 Phase 2：接收或忽略递歌卡片（POST /api/v1/music/handovers/:id/action）。
  Future<MusicHandoverView?> actOnMusicHandover(
    ConnectionProfile profile,
    String handoverId, {
    required String action,
  });

  /// Spec 13 Phase 2：读取 Psyber 此刻在听与本地库统计（GET /api/v1/music/resident/state）。
  Future<ResidentMusicOverviewView> getResidentMusicState(ConnectionProfile profile);

  /// Spec 13 Phase 2：读取 Psyber 红心列表（GET /api/v1/music/resident/likes）。
  Future<List<ResidentMusicLikeView>> getResidentMusicLikes(
    ConnectionProfile profile, {
    int limit = 100,
  });

  /// Spec 13 Phase 2：读取 Psyber 自建歌单（GET /api/v1/music/resident/playlists）。
  Future<List<ResidentMusicPlaylistView>> getResidentMusicPlaylists(
    ConnectionProfile profile,
  );

  /// Spec 13 Phase 2：读取 Psyber 歌单曲目分页（GET /api/v1/music/resident/playlists/:id/tracks）。
  Future<ResidentMusicPlaylistTracksPageView> getResidentMusicPlaylistTracks(
    ConnectionProfile profile,
    String playlistId, {
    int limit = 50,
    int offset = 0,
  });

  /// Spec 13 Phase 2：读取 Psyber 订阅的播客频道（GET /api/v1/music/resident/podcasts）。
  Future<List<ResidentPodcastSubView>> getResidentPodcastSubs(
    ConnectionProfile profile,
  );

  /// Spec 13 Phase 2：读取 Psyber 收听历史（GET /api/v1/music/resident/history）。
  Future<List<ResidentMusicHistoryItemView>> getResidentMusicHistory(
    ConnectionProfile profile, {
    int limit = 50,
  });

  /// Spec 13 Phase 3：已订阅的网易云播客列表（GET /api/v1/music/podcasts/subscribed）。
  Future<List<PodcastRadioView>> getSubscribedPodcasts(
    ConnectionProfile profile,
  );

  /// Spec 13 Phase 3：订阅/取消订阅播客（POST /api/v1/music/podcasts/:rid/subscribe）。
  Future<bool> subscribePodcast(
    ConnectionProfile profile, {
    required String rid,
    required bool subscribe,
  });

  /// Spec 13 Phase 3：推荐播客列表（GET /api/v1/music/podcasts/recommend）。
  Future<List<PodcastRadioView>> getRecommendPodcasts(
    ConnectionProfile profile, {
    int limit = 20,
  });

  /// Spec 13 Phase 3：最近播放的播客声音（GET /api/v1/music/podcasts/recent）。
  Future<List<PodcastRecentItemView>> getRecentPodcasts(
    ConnectionProfile profile, {
    int limit = 20,
  });

  /// Spec 13 Phase 3：搜索播客节目单（GET /api/v1/music/search?type=podcast）。
  Future<List<PodcastRadioView>> searchPodcasts(
    ConnectionProfile profile,
    String query, {
    int limit = 20,
  });

  /// Spec 13 Phase 3：搜索播客声音单期（GET /api/v1/music/search?type=voice）。
  Future<List<PodcastProgramView>> searchVoices(
    ConnectionProfile profile,
    String query, {
    int limit = 20,
  });

  /// Spec 13 Phase 3：获取播客详情（GET /api/v1/music/podcasts/:rid）。
  Future<PodcastRadioView?> getPodcastDetail(
    ConnectionProfile profile,
    String rid,
  );

  /// Spec 13 Phase 3：分页获取播客单期列表（GET /api/v1/music/podcasts/:rid/programs）。
  Future<PodcastProgramsPageView> getPodcastPrograms(
    ConnectionProfile profile,
    String rid, {
    int limit = 30,
    int offset = 0,
    bool asc = false,
  });

  /// Spec 13 Phase 3：读取单期断点进度（GET /api/v1/music/podcasts/progress?actor=user&programId=...）。
  Future<PodcastProgressView?> getPodcastProgress(
    ConnectionProfile profile,
    String programId,
  );

  /// Spec 13 Phase 3：保存单期断点进度（POST /api/v1/music/podcasts/progress）。
  Future<PodcastProgressView?> savePodcastProgress(
    ConnectionProfile profile, {
    required String programId,
    String? radioId,
    required double positionSec,
    double? durationSec,
    bool completed = false,
  });

  /// Spec 13 Phase 3：查询离线转写状态与文稿（GET /api/v1/music/podcasts/:programId/transcript）。
  Future<PodcastTranscriptStatusView> getPodcastTranscript(
    ConnectionProfile profile,
    String programId,
  );

  /// Spec 13 Phase 3：触发离线转写（POST /api/v1/music/podcasts/:programId/transcript）。
  Future<PodcastTranscriptStatusView> triggerPodcastTranscription(
    ConnectionProfile profile,
    String programId, {
    String? locale,
    bool force = false,
  });

  /// 架子 Phase 1a/1b（Spec 07 §7.1–7.2）：列出指定品类作品（screen / music / all）。
  Future<List<HubItemSummary>> listHubItems(
    ConnectionProfile profile, {
    String kind = 'screen',
    String? status,
    String? actor,
    String? query,
    int? limit,
  });

  /// 架子：手动新建影视、网易云音乐、双人主题歌单或书籍。
  Future<HubItemSummary> createHubItem(
    ConnectionProfile profile, {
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
  });

  /// 架子：获取作品详情（按 User 视角防剧透）。
  Future<HubItemDetail> getHubItemDetail(ConnectionProfile profile, String itemId);

  /// 架子：手改客观资料（自动锁定改动字段）。
  Future<HubItemRecord> patchHubItem(
    ConnectionProfile profile,
    String itemId,
    Map<String, Object?> patch,
  );

  /// 架子：删除作品。
  Future<void> deleteHubItem(ConnectionProfile profile, String itemId);

  /// 架子：将重复条目（sourceItemId）合并进主条目（targetItemId）。
  Future<HubMergeResult> mergeHubItems(
    ConnectionProfile profile,
    String targetItemId, {
    required String sourceItemId,
    bool? preferSourceWatchSource,
  });

  /// 架子：重新触发 TMDB 补全（可指定候选）。
  Future<HubItemRecord?> enrichHubItem(
    ConnectionProfile profile,
    String itemId, {
    int? tmdbId,
    String? mediaType,
  });

  /// 架子：TMDB 候选搜索。
  Future<List<TmdbSearchCandidate>> searchHubTmdb(
    ConnectionProfile profile,
    String query,
  );

  /// 架子音乐：网易云搜索单曲/专辑/歌单候选。
  Future<List<HubMusicSearchCandidate>> searchHubMusic(
    ConnectionProfile profile,
    String query, {
    String type = 'track',
    int limit = 15,
  });

  /// 架子音乐：拉取当前网易云账号歌单（供一键导入）。
  Future<List<MusicPlaylistSummaryView>> listHubNeteasePlaylists(
    ConnectionProfile profile,
  );

  /// 架子音乐：一键送进迷你唱片胶囊播放。
  Future<MusicPlaybackStateView> playHubMusicItem(
    ConnectionProfile profile,
    String itemId, {
    String? trackId,
  });

  /// 架子音乐：读取单曲网易云同步歌词。
  Future<HubMusicLyricsView> getHubMusicLyrics(
    ConnectionProfile profile,
    String itemId,
  );

  /// 架子音乐：向双人主题歌单添加一首网易云单曲。
  Future<HubItemRecord> addHubPlaylistTrack(
    ConnectionProfile profile,
    String itemId, {
    required String neteaseId,
    String? title,
    String? artist,
    String? album,
    int? durationSec,
    String? coverUrl,
  });

  /// 架子音乐：从双人主题歌单移除一首曲目。
  Future<HubItemRecord> removeHubPlaylistTrack(
    ConnectionProfile profile,
    String itemId,
    String trackId,
  );

  /// 架子：查询 TMDB Key 是否已配置。
  Future<bool> getHubTmdbKeyConfigured(ConnectionProfile profile);

  /// 架子：写入或清除 TMDB Key（null 表示清除）。
  Future<bool> setHubTmdbKey(ConnectionProfile profile, String? key);

  /// 影院 OpenList 片库：读取脱敏配置。
  Future<HubOpenListConfig> getHubOpenListConfig(ConnectionProfile profile);

  /// 影院 OpenList 片库：更新配置与可选凭证。
  Future<HubOpenListConfig> updateHubOpenListConfig(
    ConnectionProfile profile,
    Map<String, Object?> patch,
  );

  /// 影院 OpenList 片库：测试连接与鉴权。
  Future<HubOpenListTestResult> testHubOpenListConnection(
    ConnectionProfile profile, {
    Map<String, Object?>? draft,
  });

  /// 影院 OpenList 片库：浏览指定目录下的文件夹与视频文件。
  Future<HubOpenListBrowseResult> browseHubOpenList(
    ConnectionProfile profile, {
    String? path,
    bool refresh = false,
  });

  /// 影院 OpenList 片库：单片入架或单目录温和批量导入并触发 TMDB 刮削。
  Future<HubOpenListImportResult> importFromHubOpenList(
    ConnectionProfile profile,
    Map<String, Object?> payload,
  );

  /// 影院 OpenList 片库：实时签发播放链接、字幕链接与 `iina://weblink` 唤起地址。
  Future<HubOpenListPlayback> resolveHubOpenListPlayback(
    ConnectionProfile profile, {
    String? itemId,
    String? path,
    bool? isDir,
    String? episodePath,
    int? season,
    int? episode,
    bool? recordLastFile,
  });

  /// 架子：更新 User 自己的状态、进度、态度与一句话。
  Future<HubParticipantRecord> updateHubUserParticipant(
    ConnectionProfile profile,
    String itemId,
    Map<String, Object?> patch,
  );

  /// 架子：User 新增批注/摘录。
  Future<HubNoteView> addHubNote(
    ConnectionProfile profile,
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
  });

  /// 架子：User 修改自己的批注。
  Future<HubNoteView> updateHubNote(
    ConnectionProfile profile,
    String itemId,
    String noteId,
    Map<String, Object?> patch,
  );

  /// 架子：User 删除自己的批注。
  Future<void> deleteHubNote(
    ConnectionProfile profile,
    String itemId,
    String noteId,
  );

  /// 架子：显式拆阅对方一条防剧透折叠批注（留拆阅回执）。
  Future<HubNoteView> openHubNote(
    ConnectionProfile profile,
    String itemId,
    String noteId,
  );

  /// 架子：单次提前展开一条防剧透分集剧情。
  Future<HubPlotEntryView> revealHubPlot(
    ConnectionProfile profile,
    String itemId,
    String plotId,
  );

  /// 架子：从原场伴看记录重新总结单条分集剧情（仅成功才覆盖）。
  Future<HubPlotEntryView> resynthesizeHubPlot(
    ConnectionProfile profile,
    String itemId,
    String plotId,
  );

  /// 架子：删除单条分集剧情（不动原始伴看聊天记录）。
  Future<void> deleteHubPlot(
    ConnectionProfile profile,
    String itemId,
    String plotId,
  );

  /// 架子·书房：上传电子书（.epub/.txt/.md）或从白名单本地路径导入。
  Future<HubItemSummary> importHubBook(
    ConnectionProfile profile, {
    List<int>? bytes,
    String? filename,
    String? localFilePath,
    String? itemId,
    String? title,
    String? creator,
    String? status,
  });

  /// 架子：上传或更换任意作品封面图。
  Future<HubItemRecord> uploadHubItemCover(
    ConnectionProfile profile,
    String itemId, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
  });

  /// 架子·书房：读取电子书目录与双方进度坐标。
  Future<HubBookTocView> getHubBookToc(ConnectionProfile profile, String itemId);

  /// 架子·书房：读取单章完整段落数组与本章防剧透批注。
  Future<HubBookChapterDetail> getHubBookChapter(
    ConnectionProfile profile,
    String itemId,
    int chapterIndex,
  );

  /// 架子·书房：按关键词搜索本书各章段落。
  Future<HubBookSearchResult> searchHubBook(
    ConnectionProfile profile,
    String itemId,
    String query, {
    int limit = 50,
  });

  /// 架子·书房：从磁盘原文件重新解析章节索引。
  Future<HubBookTocView> reindexHubBook(ConnectionProfile profile, String itemId);

  /// 书房伴读：开启「一起读」会话。
  Future<ActivitySessionView> startReadingActivity(
    ConnectionProfile profile, {
    required String itemId,
    int? chapterIndex,
    int? paraIndex,
  });

  /// 书房伴读：节流上报阅读视口位置。
  Future<ActivitySessionView> updateReadingViewport(
    ConnectionProfile profile, {
    required String itemId,
    required int chapterIndex,
    required int paraIndex,
    bool syncProgress = true,
  });

  /// 书房伴读：结束「一起读」会话。
  Future<void> endReadingActivity(ConnectionProfile profile);

  // ==================== Spec 09：共享书桌与双向对称抽屉 ====================

  Future<SpaceUnseenSummary> getSpaceUnseen(ConnectionProfile profile);

  Future<DeskOverview> getDeskOverview(ConnectionProfile profile, {int doorLimit = 30});

  Future<DeskNoteDetail> getDeskFile(
    ConnectionProfile profile,
    String path, {
    bool markSeen = true,
  });

  Future<List<int>> getDeskRawBytes(
    ConnectionProfile profile,
    String path,
  );

  Future<DeskNoteDetail> createDeskNote(
    ConnectionProfile profile, {
    String? title,
    String kind = 'note',
    required String content,
    bool pinned = false,
    List<String> images = const <String>[],
    String? unlockAt,
    String? folder,
  });

  Future<DeskNoteDetail> updateDeskFile(
    ConnectionProfile profile, {
    required String path,
    String? title,
    String? content,
    String? kind,
    bool? pinned,
    List<String>? images,
    String? unlockAt,
    bool clearUnlockAt = false,
  });

  Future<DeskNoteDetail> unsealDeskNote(ConnectionProfile profile, String path);

  Future<void> deleteDeskFile(ConnectionProfile profile, String path);

  Future<UserDrawerNoteDetail> moveDeskToUserDrawer(ConnectionProfile profile, String path);

  Future<List<UserDrawerNoteSummary>> listMyDrawerNotes(
    ConnectionProfile profile, {
    String? kind,
    String? query,
  });

  Future<UserDrawerNoteDetail> getMyDrawerNote(ConnectionProfile profile, String id);

  Future<UserDrawerNoteDetail> createMyDrawerNote(
    ConnectionProfile profile, {
    String? title,
    String kind = 'note',
    required String content,
    bool visibleTitle = false,
    List<String> images = const <String>[],
    String? unlockAt,
  });

  Future<UserDrawerNoteDetail> updateMyDrawerNote(
    ConnectionProfile profile,
    String id, {
    String? title,
    String? content,
    String? kind,
    bool? visibleTitle,
    List<String>? images,
    String? unlockAt,
    bool clearUnlockAt = false,
  });

  Future<UserDrawerNoteDetail> unsealMyDrawerNote(ConnectionProfile profile, String id);

  Future<void> deleteMyDrawerNote(ConnectionProfile profile, String id);

  Future<DeskNoteDetail> moveMyDrawerNoteToDesk(ConnectionProfile profile, String id);

  Future<void> shareMyDrawerNoteOnce(
    ConnectionProfile profile,
    String id, {
    String? message,
  });

  Future<List<UserCollectionItem>> listMyCollections(
    ConnectionProfile profile, {
    String? kind,
    String? query,
    int limit = 50,
  });

  Future<UserCollectionItem> createMyCollection(
    ConnectionProfile profile, {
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
  });

  Future<UserCollectionItem> updateMyCollection(
    ConnectionProfile profile,
    String id, {
    String? title,
    String? note,
    List<String>? tags,
  });

  Future<void> deleteMyCollection(ConnectionProfile profile, String id);

  Future<List<ResidentDrawerEntrySummary>> listResidentDrawer(ConnectionProfile profile);

  Future<DrawerRequestsBundle> listDrawerRequests(ConnectionProfile profile);

  Future<DrawerAccessRequestItem> requestResidentDrawerEntry(
    ConnectionProfile profile, {
    required String targetPath,
    String reason = '',
  });

  Future<DrawerAccessRequestItem> decideIncomingDrawerRequest(
    ConnectionProfile profile,
    String requestId, {
    required String decision,
    String replyNote = '',
  });

  Future<DrawerAccessRequestItem> cancelOutgoingDrawerRequest(
    ConnectionProfile profile,
    String requestId,
  );

  /// 从伴看采集服务最近 60 秒内存环形缓存中截取一段伴看剧声并落盘 `media/`，供伴看条/全屏浮窗挂到待发区。
  Future<PendingCinemaAudioDraft> captureCinemaAudioClip(
    ConnectionProfile profile, {
    int durationSec = 15,
    double secondsAgo = 0,
  });

  /// 读取云端加密备份状态、目录健康与已有快照列表。
  Future<CloudBackupStatusView> getBackupStatus(ConnectionProfile profile);

  /// 立即执行一次云端加密备份（可选覆盖口令或 dryRun 预览）。
  Future<CloudBackupRunResult> runCloudBackup(
    ConnectionProfile profile, {
    String? passphrase,
    bool dryRun = false,
  });

  /// 导出当前数据的单个加密快照包（返回原始加密字节流及建议文件名）。
  Future<BackupExportResult> exportBackup(
    ConnectionProfile profile, {
    String? passphrase,
  });

  /// 上传加密快照包并恢复（multipart/form-data）。
  Future<BackupImportResult> importBackupBytes(
    ConnectionProfile profile, {
    required List<int> bytes,
    required String filename,
    String? passphrase,
  });

  /// 从本机/云盘中已有的加密快照路径直接恢复。
  Future<BackupImportResult> importBackupPath(
    ConnectionProfile profile, {
    required String snapshotPath,
    String? passphrase,
    bool restoreAssets = true,
  });

  /// 读取当前共享「双人窗台」状态与收藏列表。
  Future<WebcamWindowState> getWebcamWindow(ConnectionProfile profile);

  /// 打开一扇新的世界窗（随机、按国家/分类/坐标，或重访指定 webcamId）。
  Future<WebcamWindowState> openWebcamWindow(
    ConnectionProfile profile, {
    String? webcamId,
    String? country,
    String? category,
    double? lat,
    double? lng,
    int? radiusKm,
  });

  /// 将指定窗台画面保存为聊天媒体附件（返回 mediaHash 供发送给居民一起看）。
  Future<WebcamSnapshotResult> snapshotWebcamToMedia(
    ConnectionProfile profile,
    String webcamId,
  );

  /// 收藏当前或指定的世界窗。
  Future<List<WebcamFavoriteItem>> addWebcamFavorite(
    ConnectionProfile profile, {
    required String webcamId,
    String? title,
    String? location,
    String? detailUrl,
  });

  /// 取消收藏指定世界窗。
  Future<List<WebcamFavoriteItem>> removeWebcamFavorite(
    ConnectionProfile profile,
    String webcamId,
  );

  /// 打开 SSE 实时事件流；调用方取消订阅时自动断开底层连接。
  Stream<SseEventFrame> openEventStream(
    ConnectionProfile profile, {
    required bool foreground,
    String? lastEventId,
  });
}

/// 判断目标主机是否属于本机回环、局域网私网或 Tailscale 内网：
/// 这些地址强制直连（DIRECT），绝不经由系统代理转发，避免换 Wi-Fi 或代理规则误拦导致 HTTP 502。
bool isDirectLocalOrLanHost(String rawHost) {
  final host = rawHost.trim().toLowerCase().replaceAll('[', '').replaceAll(']', '');
  if (host.isEmpty) return false;
  if (host == 'localhost' || host == '::1' || host.endsWith('.local')) {
    return true;
  }
  final ipv4 = RegExp(r'^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$').firstMatch(host);
  if (ipv4 != null) {
    final a = int.tryParse(ipv4.group(1)!) ?? -1;
    final b = int.tryParse(ipv4.group(2)!) ?? -1;
    final c = int.tryParse(ipv4.group(3)!) ?? -1;
    final d = int.tryParse(ipv4.group(4)!) ?? -1;
    if (a < 0 || a > 255 || b < 0 || b > 255 || c < 0 || c > 255 || d < 0 || d > 255) {
      return false;
    }
    if (a == 127) return true; // 127.0.0.0/8 loopback
    if (a == 10) return true; // 10.0.0.0/8 RFC1918
    if (a == 192 && b == 168) return true; // 192.168.0.0/16 RFC1918
    if (a == 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
    if (a == 169 && b == 254) return true; // 169.254.0.0/16 link-local
    if (a == 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 Tailscale / CGNAT
  }
  if (RegExp(r'^(fe80:|f[cd][0-9a-f]{2}:)').hasMatch(host)) {
    return true;
  }
  return false;
}

HttpClient _defaultPsyberHttpClientFactory() {
  final client = HttpClient();
  client.findProxy = (Uri uri) {
    if (isDirectLocalOrLanHost(uri.host)) {
      return 'DIRECT';
    }
    return HttpClient.findProxyFromEnvironment(uri);
  };
  return client;
}

class HttpPsyberApiClient implements PsyberApiClient {
  HttpPsyberApiClient({HttpClient Function()? clientFactory})
      : _clientFactory = clientFactory ?? _defaultPsyberHttpClientFactory;

  final HttpClient Function() _clientFactory;

  static String normalizeBaseUrl(String raw) {
    final trimmed = raw.trim();
    if (trimmed.endsWith('/')) {
      return trimmed.substring(0, trimmed.length - 1);
    }
    return trimmed;
  }

  Map<String, dynamic> _safeDecodeMap(String rawText) {
    if (rawText.trim().isEmpty) return const <String, dynamic>{};
    try {
      final decoded = jsonDecode(rawText);
      return decoded is Map<String, dynamic> ? decoded : const <String, dynamic>{};
    } catch (_) {
      return const <String, dynamic>{};
    }
  }

  Future<Map<String, dynamic>> _requestJson({
    required String method,
    required Uri uri,
    String? bearerToken,
    Map<String, dynamic>? body,
    Duration timeout = const Duration(seconds: 10),
  }) async {
    final client = _clientFactory();
    client.connectionTimeout = timeout;
    try {
      final req = await client.openUrl(method, uri).timeout(timeout);
      req.headers.set(HttpHeaders.acceptHeader, 'application/json');
      if (bearerToken != null && bearerToken.isNotEmpty) {
        req.headers.set(HttpHeaders.authorizationHeader, 'Bearer $bearerToken');
      }
      if (body != null) {
        req.headers.contentType = ContentType.json;
        req.write(jsonEncode(body));
      }
      final res = await req.close().timeout(timeout);
      final rawText = await utf8.decodeStream(res).timeout(timeout);
      final map = _safeDecodeMap(rawText);

      if (res.statusCode < 200 || res.statusCode >= 300) {
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '请求失败（HTTP ${res.statusCode}）',
        );
      }
      return map;
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<HealthInfo> checkHealth(String baseUrl) async {
    final uri = Uri.parse('${normalizeBaseUrl(baseUrl)}/api/v1/health');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      timeout: const Duration(milliseconds: 2500),
    );
    return HealthInfo.fromJson(json);
  }

  @override
  Future<ConnectionProfile> pair({
    required String baseUrl,
    required String code,
    required String deviceName,
    required String platform,
    String? clientId,
  }) async {
    final cleanBase = normalizeBaseUrl(baseUrl);
    final uri = Uri.parse('$cleanBase/api/v1/auth/pair');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      body: {
        'code': code.trim(),
        'deviceName': deviceName.trim(),
        'platform': platform,
        if (clientId != null && clientId.trim().isNotEmpty) 'clientId': clientId.trim(),
      },
    );
    return ConnectionProfile(
      baseUrl: cleanBase,
      token: json['token'] as String? ?? '',
      deviceId: json['deviceId'] as String? ?? '',
      instanceId: json['instanceId'] as String? ?? '',
      deviceName: deviceName.trim(),
    );
  }

  @override
  Future<ConnectionProfile> localPair({
    required String baseUrl,
    required String secret,
    required String deviceName,
    required String platform,
    String? clientId,
  }) async {
    final cleanBase = normalizeBaseUrl(baseUrl);
    final uri = Uri.parse('$cleanBase/api/v1/auth/local-pair');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      body: {
        'secret': secret.trim(),
        'deviceName': deviceName.trim(),
        'platform': platform,
        if (clientId != null && clientId.trim().isNotEmpty) 'clientId': clientId.trim(),
      },
    );
    return ConnectionProfile(
      baseUrl: cleanBase,
      token: json['token'] as String? ?? '',
      deviceId: json['deviceId'] as String? ?? '',
      instanceId: json['instanceId'] as String? ?? '',
      deviceName: deviceName.trim(),
    );
  }

  @override
  Future<IssuedPairCodeView> issuePairCode(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/auth/pair-code');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
    );
    return IssuedPairCodeView.fromJson(json);
  }

  @override
  Future<GenesisStatus> getGenesis(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/genesis');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return GenesisStatus.fromJson(json);
  }

  @override
  Future<void> submitGenesis(
    ConnectionProfile profile, {
    String? residentName,
    String? userName,
    String? userPronoun,
    required String timezone,
    String? sleepStart,
    String? sleepEnd,
    String? providerKind,
    String? baseUrl,
    String? modelName,
    String? apiKey,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/genesis');
    final payload = <String, dynamic>{'timezone': timezone};
    if (residentName != null && residentName.trim().isNotEmpty) {
      payload['residentName'] = residentName.trim();
    }
    if (userName != null && userName.trim().isNotEmpty) {
      payload['userName'] = userName.trim();
    }
    if (userPronoun != null && userPronoun.trim().isNotEmpty) {
      payload['userPronoun'] = userPronoun.trim();
    }
    if (sleepStart != null && sleepEnd != null) {
      payload['sleepWindow'] = {'start': sleepStart, 'end': sleepEnd};
    }
    if (providerKind != null &&
        providerKind.isNotEmpty &&
        modelName != null &&
        modelName.isNotEmpty) {
      final providerEntry = <String, dynamic>{
        'kind': providerKind,
        'authMode': 'api_key',
      };
      if (baseUrl != null && baseUrl.trim().isNotEmpty) {
        providerEntry['baseUrl'] = baseUrl.trim();
      }
      payload['llm'] = {
        'providers': {providerKind: providerEntry},
        'slots': {
          'chat': {'provider': providerKind, 'model': modelName},
        },
      };
      if (apiKey != null && apiKey.trim().isNotEmpty) {
        payload['credentials'] = {
          providerKind: {'apiKey': apiKey.trim()},
        };
      }
    }
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: payload,
    );
  }

  @override
  Future<SettingsSnapshot> getSettings(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/settings');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return SettingsSnapshot.fromJson(json);
  }

  @override
  Future<SettingsSnapshot> updateSettings(
    ConnectionProfile profile,
    Map<String, dynamic> patch,
  ) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/settings');
    final json = await _requestJson(
      method: 'PATCH',
      uri: uri,
      bearerToken: profile.token,
      body: patch,
    );
    final rawSettings = json['settings'];
    if (rawSettings is Map<String, dynamic>) {
      return SettingsSnapshot.fromJson(rawSettings);
    }
    return getSettings(profile);
  }

  @override
  Future<void> updateLlmSettings(
    ConnectionProfile profile, {
    required String providerKind,
    required String modelName,
    String? baseUrl,
    String? apiKey,
  }) async {
    final providerEntry = <String, dynamic>{
      'kind': providerKind,
      'authMode': 'api_key',
    };
    if (baseUrl != null && baseUrl.trim().isNotEmpty) {
      providerEntry['baseUrl'] = baseUrl.trim();
    }
    final payload = <String, dynamic>{
      'llm': {
        'providers': {providerKind: providerEntry},
        'slots': {
          'chat': {'provider': providerKind, 'model': modelName.trim()},
        },
      },
    };
    if (apiKey != null && apiKey.trim().isNotEmpty) {
      payload['credentials'] = {
        providerKind: {'apiKey': apiKey.trim()},
      };
    }
    await updateSettings(profile, payload);
  }

  @override
  Future<void> revokeDevice(ConnectionProfile profile, String deviceId) async {
    await updateSettings(profile, {
      'revokeDeviceIds': [deviceId],
    });
  }

  @override
  Future<DoorStatus> getDoor(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/door');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return DoorStatus.fromJson(json);
  }

  @override
  Future<HistoryPage> getHistory(
    ConnectionProfile profile, {
    String? beforeId,
    int limit = 50,
  }) async {
    final query = <String, String>{'limit': '$limit'};
    if (beforeId != null && beforeId.isNotEmpty) {
      query['before'] = beforeId;
    }
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/history')
        .replace(queryParameters: query);
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return HistoryPage.fromJson(json);
  }

  @override
  Future<UploadedMedia> uploadMedia(
    ConnectionProfile profile, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    final boundary = '----psyber${DateTime.now().microsecondsSinceEpoch}';
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/media');
    final timeout = bytes.length > 2 * 1024 * 1024
        ? const Duration(seconds: 60)
        : const Duration(seconds: 20);
    final client = _clientFactory();
    client.connectionTimeout = timeout;
    try {
      final req = await client.postUrl(uri).timeout(timeout);
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.set(
        HttpHeaders.contentTypeHeader,
        'multipart/form-data; boundary=$boundary',
      );
      final header = '--$boundary\r\n'
          'Content-Disposition: form-data; name="file"; filename="$filename"\r\n'
          'Content-Type: $mimeType\r\n\r\n';
      final footer = '\r\n--$boundary--\r\n';
      req.add(utf8.encode(header));
      req.add(bytes);
      req.add(utf8.encode(footer));
      final res = await req.close().timeout(timeout);
      final rawText = await utf8.decodeStream(res).timeout(timeout);
      final map = _safeDecodeMap(rawText);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '上传失败（HTTP ${res.statusCode}）',
        );
      }
      return UploadedMedia.fromJson(map);
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<List<StickerView>> listStickers(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/stickers');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    if (raw is! List<dynamic>) return const <StickerView>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(StickerView.fromJson)
        .toList(growable: false);
  }

  @override
  Future<StickerView> uploadSticker(
    ConnectionProfile profile, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
    required String id,
    required String label,
    String pack = 'default',
  }) async {
    final boundary = '----psyberstk${DateTime.now().microsecondsSinceEpoch}';
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/stickers');
    final client = _clientFactory();
    client.connectionTimeout = const Duration(seconds: 20);
    try {
      final req = await client.postUrl(uri).timeout(const Duration(seconds: 20));
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.set(
        HttpHeaders.contentTypeHeader,
        'multipart/form-data; boundary=$boundary',
      );
      void writeField(String name, String value) {
        req.add(
          utf8.encode(
            '--$boundary\r\nContent-Disposition: form-data; name="$name"\r\n\r\n$value\r\n',
          ),
        );
      }

      writeField('id', id);
      writeField('label', label);
      writeField('pack', pack);
      final fileHeader = '--$boundary\r\n'
          'Content-Disposition: form-data; name="file"; filename="$filename"\r\n'
          'Content-Type: $mimeType\r\n\r\n';
      req.add(utf8.encode(fileHeader));
      req.add(bytes);
      req.add(utf8.encode('\r\n--$boundary--\r\n'));

      final res = await req.close().timeout(const Duration(seconds: 20));
      final rawText = await utf8.decodeStream(res).timeout(const Duration(seconds: 20));
      final map = _safeDecodeMap(rawText);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '贴纸上传失败（HTTP ${res.statusCode}）',
        );
      }
      return StickerView.fromJson(map);
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<SendMessageResult> sendMessage(
    ConnectionProfile profile, {
    required String clientMessageId,
    required String content,
    List<String>? attachments,
    String? stickerId,
    VideoClipInfo? videoClip,
    VoiceClipInfo? voiceClip,
    bool urgent = false,
    bool doorNote = false,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/messages');
    final payload = <String, dynamic>{
      'clientMessageId': clientMessageId,
      'content': content,
    };
    if (attachments != null && attachments.isNotEmpty) {
      payload['attachments'] = attachments;
    }
    if (stickerId != null && stickerId.isNotEmpty) {
      payload['stickerId'] = stickerId;
    }
    if (videoClip != null) {
      payload['videoClip'] = videoClip.toJson();
    }
    if (voiceClip != null) {
      payload['voiceClip'] = voiceClip.toJson();
    }
    if (urgent) {
      payload['urgent'] = true;
    }
    if (doorNote) {
      payload['doorNote'] = true;
    }
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: payload,
    );
    return SendMessageResult.fromJson(json);
  }

  @override
  Future<void> deleteMessage(ConnectionProfile profile, String messageId) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/messages/$messageId',
    );
    await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  @override
  Future<TimelineItem> retractMessage(
    ConnectionProfile profile,
    String messageId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/messages/$messageId/retract',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
    );
    return TimelineItem.fromJson(
      (json['message'] as Map<String, dynamic>?) ?? const <String, dynamic>{},
    );
  }

  @override
  Future<void> retryAttachmentDigest(
    ConnectionProfile profile,
    String messageId, {
    String? kind,
  }) async {
    final query = (kind != null && kind.trim().isNotEmpty)
        ? '?kind=${Uri.encodeQueryComponent(kind.trim())}'
        : '';
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/messages/$messageId/digest$query',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: (kind != null && kind.trim().isNotEmpty)
          ? <String, dynamic>{'kind': kind.trim()}
          : const <String, dynamic>{},
    );
  }

  @override
  Future<int?> openShare(ConnectionProfile profile, String shareId) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/shares/$shareId/open',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
    );
    return (json['openedAt'] as num?)?.toInt();
  }

  @override
  Future<int?> openDoorNote(ConnectionProfile profile, String messageId) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/door-notes/$messageId/open',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
    );
    return (json['openedAt'] as num?)?.toInt();
  }

  @override
  Future<UserStatus> getUserStatus(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/user-status');
    try {
      final json = await _requestJson(
        method: 'GET',
        uri: uri,
        bearerToken: profile.token,
      );
      return UserStatus.fromJson(json);
    } on ApiException catch (e) {
      if (e.isEndpointUnavailable) return UserStatus.initial;
      rethrow;
    }
  }

  @override
  Future<UserStatus> updateUserStatus(
    ConnectionProfile profile, {
    String? moodText,
    bool clearMood = false,
    bool? undisturbed,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/user-status');
    final payload = <String, dynamic>{};
    if (clearMood) {
      payload['moodText'] = null;
    } else if (moodText != null) {
      payload['moodText'] = moodText;
    }
    if (undisturbed != null) {
      payload['undisturbed'] = undisturbed;
    }
    final json = await _requestJson(
      method: 'PATCH',
      uri: uri,
      bearerToken: profile.token,
      body: payload,
    );
    return UserStatus.fromJson(json);
  }

  @override
  Future<String?> retryTurn(ConnectionProfile profile, String turnId) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/turns/$turnId/retry',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
    );
    return json['turnId'] as String?;
  }

  @override
  Future<WrapUpResult> wrapUpSession(ConnectionProfile profile) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/wrap-up',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
      // 同步存记忆换段会等待旧段整理落盘，放宽超时避免长段落中途误报超时
      timeout: const Duration(seconds: 180),
    );
    return WrapUpResult.fromJson(json);
  }

  @override
  Future<TimelineItem> editMessage(
    ConnectionProfile profile,
    String messageId,
    String content,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/messages/$messageId/edit',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'content': content},
    );
    return TimelineItem.fromJson(
      (json['message'] as Map<String, dynamic>?) ?? const <String, dynamic>{},
    );
  }

  @override
  Future<void> rerollMessage(ConnectionProfile profile, String messageId) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/messages/$messageId/reroll',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
    );
  }

  @override
  Future<TimelineItem> switchMessageVersion(
    ConnectionProfile profile,
    String messageId,
    int version,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/chat/messages/$messageId/version',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'version': version},
    );
    return TimelineItem.fromJson(
      (json['activated'] as Map<String, dynamic>?) ?? const <String, dynamic>{},
    );
  }

  @override
  Future<void> abortTurn(ConnectionProfile profile, String turnId) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/turns/$turnId/abort',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  @override
  Future<List<RecallTraceItem>> getTurnRecall(
    ConnectionProfile profile,
    String turnId,
  ) async {
    final detail = await getTurnRecallDetail(profile, turnId);
    return detail.items;
  }

  @override
  Future<TurnRecallSnapshot> getTurnRecallDetail(
    ConnectionProfile profile,
    String turnId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/turns/$turnId/recall',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    final items = raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(RecallTraceItem.fromJson)
            .toList(growable: false)
        : const <RecallTraceItem>[];
    final rawLog = json['log'];
    final log = rawLog is Map<String, dynamic>
        ? TurnRecallLogView.fromJson(rawLog)
        : null;
    return TurnRecallSnapshot(items: items, log: log);
  }

  @override
  Future<void> submitRecallFeedback(
    ConnectionProfile profile, {
    required String turnId,
    required String verdict,
    String? cardPath,
    String? note,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/recall/feedback');
    final payload = <String, dynamic>{
      'turnId': turnId,
      'verdict': verdict,
    };
    if (cardPath != null && cardPath.isNotEmpty) {
      payload['cardPath'] = cardPath;
    }
    if (note != null && note.trim().isNotEmpty) {
      payload['note'] = note.trim();
    }
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: payload,
    );
  }

  @override
  Future<ActivitySessionView?> getActiveActivity(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities?probe=0');
    try {
      final json = await _requestJson(
        method: 'GET',
        uri: uri,
        bearerToken: profile.token,
      );
      final raw = json['activeSession'];
      if (raw is Map<String, dynamic>) {
        return ActivitySessionView.fromJson(raw);
      }
      return null;
    } on ApiException catch (e) {
      if (e.isEndpointUnavailable) return null;
      rethrow;
    }
  }

  @override
  Future<CinemaBridgeInfo?> getCinemaBridgeStatus(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities');
    try {
      final json = await _requestJson(
        method: 'GET',
        uri: uri,
        bearerToken: profile.token,
      );
      final rawCinema = json['cinema'];
      if (rawCinema is Map<String, dynamic>) {
        return CinemaBridgeInfo.fromJson(rawCinema);
      }
      return null;
    } on ApiException catch (e) {
      if (e.isEndpointUnavailable) return null;
      rethrow;
    }
  }

  @override
  Future<CinemaStartResult> startCinemaActivity(
    ConnectionProfile profile, {
    String? title,
    String mode = 'together',
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/start',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
        if (mode == 'solo' || mode == 'together') 'mode': mode,
      },
      // 自动拉起本地采集服务并等待就绪可能需要数秒，放宽超时避免提前报错
      timeout: const Duration(seconds: 35),
    );
    final raw = json['session'];
    if (raw is Map<String, dynamic>) {
      final rawBridge = json['bridge'];
      return CinemaStartResult(
        session: ActivitySessionView.fromJson(raw),
        bridge: rawBridge is Map<String, dynamic>
            ? CinemaBridgeInfo.fromJson(rawBridge)
            : null,
      );
    }
    throw const ApiException(
      statusCode: 500,
      code: 'INVALID_RESPONSE',
      message: '启动伴看返回格式异常',
    );
  }

  @override
  Future<ActivitySessionView> setCinemaWatchMode(
    ConnectionProfile profile,
    String mode, {
    String? sessionId,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/watch-mode',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'mode': mode,
        if (sessionId != null && sessionId.isNotEmpty) 'sessionId': sessionId,
      },
    );
    final raw = json['session'];
    if (raw is Map<String, dynamic>) {
      return ActivitySessionView.fromJson(raw);
    }
    throw const ApiException(
      statusCode: 500,
      code: 'INVALID_RESPONSE',
      message: '切换观影模式返回格式异常',
    );
  }

  @override
  Future<CinemaWindowList> listCinemaWindows(ConnectionProfile profile) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/windows',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return CinemaWindowList.fromJson(json);
  }

  @override
  Future<void> selectCinemaWindow(ConnectionProfile profile, int windowId) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/window',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'windowId': windowId},
    );
  }

  @override
  Future<void> setCinemaMode(ConnectionProfile profile, String mode) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/mode',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'mode': mode},
    );
  }

  @override
  Future<void> setCinemaOverlayMode(
    ConnectionProfile profile, {
    required bool enabled,
    String? sessionId,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/overlay',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'enabled': enabled,
        if (sessionId != null && sessionId.isNotEmpty) 'sessionId': sessionId,
      },
    );
  }

  @override
  Future<void> endCinemaActivity(
    ConnectionProfile profile, {
    String? sessionId,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/end',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        if (sessionId != null && sessionId.isNotEmpty) 'sessionId': sessionId,
        'reason': 'user_ended',
      },
    );
  }

  @override
  Future<CinemaCharactersSnapshot> listCinemaCharacters(
    ConnectionProfile profile, {
    String? drama,
  }) async {
    final query = (drama != null && drama.trim().isNotEmpty)
        ? '?drama=${Uri.encodeQueryComponent(drama.trim())}'
        : '';
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/characters$query',
    );
    try {
      final json = await _requestJson(
        method: 'GET',
        uri: uri,
        bearerToken: profile.token,
      );
      return CinemaCharactersSnapshot.fromJson(json);
    } on ApiException catch (e) {
      if (e.isEndpointUnavailable) {
        return const CinemaCharactersSnapshot(
          drama: '',
          characters: <CinemaCharacterItem>[],
          proposals: <CinemaCharacterProposal>[],
        );
      }
      rethrow;
    }
  }

  @override
  Future<void> deleteCinemaCharacter(
    ConnectionProfile profile,
    String name, {
    String? drama,
  }) async {
    final query = (drama != null && drama.trim().isNotEmpty)
        ? '?drama=${Uri.encodeQueryComponent(drama.trim())}'
        : '';
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/characters/${Uri.encodeComponent(name)}$query',
    );
    await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  @override
  Future<List<CinemaCharacterProposal>> decideCinemaProposal(
    ConnectionProfile profile,
    String proposalId, {
    required String action,
    String? name,
    String? aliases,
    String? visualTraits,
    String? currentOutfit,
    String? speechRelations,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/proposals/${Uri.encodeComponent(proposalId)}/decide',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'action': action,
        if (name != null) 'name': name,
        if (aliases != null) 'aliases': aliases,
        if (visualTraits != null) 'visual_traits': visualTraits,
        if (currentOutfit != null) 'current_outfit': currentOutfit,
        if (speechRelations != null) 'speech_relations': speechRelations,
      },
    );
    final raw = json['proposals'];
    if (raw is! List<dynamic>) return const <CinemaCharacterProposal>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(CinemaCharacterProposal.fromJson)
        .where((p) => p.id.isNotEmpty)
        .toList(growable: false);
  }

  @override
  Future<CinemaCastCandidatesResponse> fetchCinemaCastCandidates(
    ConnectionProfile profile, {
    String? drama,
    String? query,
    int? tmdbId,
    String? mediaType,
    int limit = 20,
  }) async {
    final qp = <String, String>{
      if (drama != null && drama.trim().isNotEmpty) 'drama': drama.trim(),
      if (query != null && query.trim().isNotEmpty) 'q': query.trim(),
      if (tmdbId != null && tmdbId > 0) 'tmdbId': '$tmdbId',
      if (mediaType != null && mediaType.trim().isNotEmpty) 'mediaType': mediaType.trim(),
      'limit': '$limit',
    };
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/cast/candidates',
    ).replace(queryParameters: qp);
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
      timeout: const Duration(seconds: 20),
    );
    return CinemaCastCandidatesResponse.fromJson(json);
  }

  @override
  Future<CinemaBindResult> bindCinemaTmdb(
    ConnectionProfile profile, {
    required int tmdbId,
    required String mediaType,
    String? sourceAlias,
    String? titleHint,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/bind',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, dynamic>{
        'tmdbId': tmdbId,
        'mediaType': mediaType,
        if (sourceAlias != null && sourceAlias.trim().isNotEmpty)
          'sourceAlias': sourceAlias.trim(),
        if (titleHint != null && titleHint.trim().isNotEmpty)
          'titleHint': titleHint.trim(),
      },
      timeout: const Duration(seconds: 25),
    );
    return CinemaBindResult.fromJson(json);
  }

  @override
  Future<CinemaCastImportResult> importCinemaCast(
    ConnectionProfile profile, {
    String? drama,
    bool overwriteAvatar = false,
    int? bindTmdbId,
    String? bindMediaType,
    String? bindSourceAlias,
    String? bindTitleHint,
    required List<CinemaCastImportItem> items,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/cast/import',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, dynamic>{
        if (drama != null && drama.trim().isNotEmpty) 'drama': drama.trim(),
        'overwriteAvatar': overwriteAvatar,
        if (bindTmdbId != null && bindTmdbId > 0 && bindMediaType != null && bindMediaType.isNotEmpty)
          'bindTmdb': <String, dynamic>{
            'tmdbId': bindTmdbId,
            'mediaType': bindMediaType,
            if (bindSourceAlias != null && bindSourceAlias.trim().isNotEmpty)
              'sourceAlias': bindSourceAlias.trim(),
            if (bindTitleHint != null && bindTitleHint.trim().isNotEmpty)
              'titleHint': bindTitleHint.trim(),
          },
        'items': items.map((e) => e.toJson()).toList(growable: false),
      },
      timeout: const Duration(seconds: 40),
    );
    return CinemaCastImportResult.fromJson(json);
  }

  @override
  Future<UsageStatsSnapshot> getUsageStats(ConnectionProfile profile, {int? days}) async {
    final baseUri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/usage/stats');
    final uri = days != null
        ? baseUri.replace(queryParameters: {'days': '$days'})
        : baseUri;
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return UsageStatsSnapshot.fromJson(json);
  }

  @override
  Future<List<DiscoveredModelView>> listLlmModels(
    ConnectionProfile profile, {
    String? provider,
  }) async {
    final baseUri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/models');
    final uri = (provider != null && provider.trim().isNotEmpty)
        ? baseUri.replace(queryParameters: {'provider': provider.trim()})
        : baseUri;
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['models'];
    if (raw is! List<dynamic>) return const <DiscoveredModelView>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(DiscoveredModelView.fromJson)
        .toList(growable: false);
  }

  @override
  Future<ModelCatalogSyncResult> syncModelCatalog(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/catalog/sync');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
      timeout: const Duration(seconds: 15),
    );
    return ModelCatalogSyncResult.fromJson(json);
  }

  @override
  Future<LlmTestResult> testLlmModel(
    ConnectionProfile profile, {
    required String provider,
    required String model,
    List<String>? probe,
    bool force = false,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/test');
    final hasProbe = probe != null && probe.isNotEmpty;
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'provider': provider,
        'model': model,
        if (hasProbe) 'probe': probe,
        if (hasProbe && force) 'force': true,
      },
      timeout: hasProbe ? const Duration(seconds: 60) : const Duration(seconds: 20),
    );
    return LlmTestResult.fromJson(json);
  }

  @override
  Future<OAuthSessionView> startLlmOAuth(
    ConnectionProfile profile, {
    required String kind,
    String? providerId,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/oauth/start');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'kind': kind,
        if (providerId != null && providerId.trim().isNotEmpty) 'providerId': providerId.trim(),
      },
      timeout: const Duration(seconds: 15),
    );
    return OAuthSessionView.fromJson(json);
  }

  @override
  Future<OAuthSessionView> getLlmOAuthSession(
    ConnectionProfile profile,
    String sessionId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/oauth/sessions/$sessionId',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return OAuthSessionView.fromJson(json);
  }

  @override
  Future<void> submitLlmOAuthInput(
    ConnectionProfile profile, {
    required String sessionId,
    required String input,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/oauth/sessions/$sessionId/submit',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'input': input},
    );
  }

  @override
  Future<void> cancelLlmOAuthSession(
    ConnectionProfile profile,
    String sessionId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/oauth/sessions/$sessionId',
    );
    await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  @override
  Future<SettingsSnapshot> disconnectLlmOAuth(
    ConnectionProfile profile,
    String providerId,
  ) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/llm/oauth/disconnect');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'providerId': providerId},
    );
    final rawSettings = json['settings'];
    if (rawSettings is Map<String, dynamic>) {
      return SettingsSnapshot.fromJson(rawSettings);
    }
    return getSettings(profile);
  }

  @override
  Future<NotificationTestResult> testNotifications(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/notifications/test');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
      timeout: const Duration(seconds: 10),
    );
    return NotificationTestResult.fromJson(json);
  }

  @override
  Future<String> uploadAvatar(
    ConnectionProfile profile, {
    required String who,
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    final boundary = '----psyberavt${DateTime.now().microsecondsSinceEpoch}';
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/avatars/$who');
    final client = _clientFactory();
    client.connectionTimeout = const Duration(seconds: 20);
    try {
      final req = await client.postUrl(uri).timeout(const Duration(seconds: 20));
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.set(
        HttpHeaders.contentTypeHeader,
        'multipart/form-data; boundary=$boundary',
      );
      final header = '--$boundary\r\n'
          'Content-Disposition: form-data; name="file"; filename="$filename"\r\n'
          'Content-Type: $mimeType\r\n\r\n';
      req.add(utf8.encode(header));
      req.add(bytes);
      req.add(utf8.encode('\r\n--$boundary--\r\n'));
      final res = await req.close().timeout(const Duration(seconds: 20));
      final rawText = await utf8.decodeStream(res).timeout(const Duration(seconds: 20));
      final map = _safeDecodeMap(rawText);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '头像上传失败（HTTP ${res.statusCode}）',
        );
      }
      return map['url'] as String? ?? '';
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<List<McpPresetView>> getMcpPresets(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/mcp/presets');
    try {
      final json = await _requestJson(
        method: 'GET',
        uri: uri,
        bearerToken: profile.token,
      );
      final raw = json['presets'];
      if (raw is! List<dynamic>) return const <McpPresetView>[];
      return raw
          .whereType<Map<String, dynamic>>()
          .map(McpPresetView.fromJson)
          .toList(growable: false);
    } on ApiException catch (e) {
      if (e.isEndpointUnavailable) return const <McpPresetView>[];
      rethrow;
    }
  }

  @override
  Future<McpServerView?> reconnectMcpServer(
    ConnectionProfile profile,
    String serverId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/mcp/$serverId/reconnect',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: const <String, dynamic>{},
      timeout: const Duration(seconds: 15),
    );
    final raw = json['server'];
    return raw is Map<String, dynamic> ? McpServerView.fromJson(raw) : null;
  }

  @override
  Future<PerceptionLedgerView> getPerceptionLedger(
    ConnectionProfile profile, {
    int limit = 50,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/perception/ledger',
    ).replace(queryParameters: {'limit': '$limit'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return PerceptionLedgerView.fromJson(json);
  }

  @override
  Future<int> clearPerceptionLedger(
    ConnectionProfile profile,
    String scope,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/perception/ledger/$scope',
    );
    final json = await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
    return (json['deletedCount'] as num?)?.toInt() ?? 0;
  }

  @override
  Future<HabitProfileSummaryView?> recomputeHabitProfile(ConnectionProfile profile) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/perception/ledger/habit/recompute',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
    );
    return HabitProfileSummaryView.tryFromJson(json['habitProfile']);
  }

  @override
  Future<void> reportPerception(
    ConnectionProfile profile,
    Map<String, dynamic> payload,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/perception/report',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: payload,
      timeout: const Duration(seconds: 8),
    );
  }

  @override
  Future<void> resolveToolApproval(
    ConnectionProfile profile, {
    required String turnId,
    required String approvalId,
    required String decision,
    String scope = 'once',
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/turns/$turnId/approval',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'approvalId': approvalId,
        'decision': decision,
        'scope': scope,
      },
    );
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
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/turns/$turnId/ask-user',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'askId': askId,
        'action': action,
        if (selectedOptions != null) 'selectedOptions': selectedOptions,
        if (text != null) 'text': text,
        if (reason != null) 'reason': reason,
      },
    );
  }

  @override
  Future<MusicOverviewView> getMusicState(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/state');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return MusicOverviewView.fromJson(json);
  }

  @override
  Future<MusicPlaybackStateView> updateMusicState(
    ConnectionProfile profile,
    Map<String, dynamic> patch,
  ) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/state');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: patch,
    );
    final raw = json['state'];
    return raw is Map<String, dynamic>
        ? MusicPlaybackStateView.fromJson(raw)
        : const MusicPlaybackStateView();
  }

  @override
  Future<MusicPlaybackStateView> enqueueMusicRelayNext(
    ConnectionProfile profile, {
    required MusicTrackView track,
    String? note,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/relay/next');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'track': track.toJson(),
        if (note != null && note.trim().isNotEmpty) 'note': note.trim(),
      },
    );
    final raw = json['state'];
    return raw is Map<String, dynamic>
        ? MusicPlaybackStateView.fromJson(raw)
        : const MusicPlaybackStateView();
  }

  @override
  Future<List<MusicTrackView>> searchMusic(
    ConnectionProfile profile, {
    required String query,
    String source = 'all',
    int limit = 15,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/search')
        .replace(queryParameters: {
      'q': query,
      'source': source,
      'limit': '$limit',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['tracks'];
    return raw is List<dynamic>
        ? raw.whereType<Map<String, dynamic>>().map(MusicTrackView.fromJson).toList(growable: false)
        : const <MusicTrackView>[];
  }

  @override
  Future<MusicTrackView> parseMusicTrack(
    ConnectionProfile profile,
    String trackId,
  ) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/parse')
        .replace(queryParameters: {'id': trackId});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['track'];
    if (raw is Map<String, dynamic>) {
      return MusicTrackView.fromJson(raw);
    }
    throw const ApiException(
        statusCode: 404, code: 'NOT_FOUND', message: '未找到曲目流地址');
  }

  @override
  Future<List<MusicPlaylistSummaryView>> getMusicPlaylists(
    ConnectionProfile profile, {
    String source = 'netease',
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/playlists')
        .replace(queryParameters: {'source': source});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['playlists'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(MusicPlaylistSummaryView.fromJson)
            .toList(growable: false)
        : const <MusicPlaylistSummaryView>[];
  }

  @override
  Future<List<MusicTrackView>> getMusicPlaylistTracks(
    ConnectionProfile profile,
    String playlistId, {
    int limit = 50,
    int offset = 0,
  }) async {
    final page = await getMusicPlaylistTracksPage(
      profile,
      playlistId,
      limit: limit,
      offset: offset,
    );
    return page.tracks;
  }

  @override
  Future<MusicPlaylistTracksPageView> getMusicPlaylistTracksPage(
    ConnectionProfile profile,
    String playlistId, {
    int limit = 50,
    int offset = 0,
  }) async {
    final encodedId = Uri.encodeComponent(playlistId);
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/playlists/$encodedId/tracks',
    ).replace(queryParameters: {'limit': '$limit', 'offset': '$offset'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['tracks'];
    final tracks = raw is List<dynamic>
        ? raw.whereType<Map<String, dynamic>>().map(MusicTrackView.fromJson).toList(growable: false)
        : const <MusicTrackView>[];
    final total = (json['total'] as num?)?.toInt();
    final hasMore = json['hasMore'] == true;
    return MusicPlaylistTracksPageView(
      tracks: tracks,
      total: total,
      limit: (json['limit'] as num?)?.toInt() ?? limit,
      offset: (json['offset'] as num?)?.toInt() ?? offset,
      hasMore: hasMore,
    );
  }

  @override
  Future<List<MusicSearchPlaylistView>> searchMusicPlaylists(
    ConnectionProfile profile, {
    required String query,
    int limit = 15,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/search')
        .replace(queryParameters: {
      'q': query,
      'type': 'playlist',
      'limit': '$limit',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['playlists'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(MusicSearchPlaylistView.fromJson)
            .toList(growable: false)
        : const <MusicSearchPlaylistView>[];
  }

  @override
  Future<List<MusicSearchAlbumView>> searchMusicAlbums(
    ConnectionProfile profile, {
    required String query,
    int limit = 15,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/search')
        .replace(queryParameters: {
      'q': query,
      'type': 'album',
      'limit': '$limit',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['albums'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(MusicSearchAlbumView.fromJson)
            .toList(growable: false)
        : const <MusicSearchAlbumView>[];
  }

  @override
  Future<MusicAlbumDetailView> getMusicAlbumDetail(
    ConnectionProfile profile,
    String albumId,
  ) async {
    final encodedId = Uri.encodeComponent(albumId);
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/albums/$encodedId',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['album'];
    if (raw is Map<String, dynamic>) {
      return MusicAlbumDetailView.fromJson(raw);
    }
    throw const ApiException(
      statusCode: 404,
      code: 'NOT_FOUND',
      message: '未找到该专辑',
    );
  }

  @override
  Future<List<MusicRecentSongItemView>> getMusicRecentSongs(
    ConnectionProfile profile, {
    int limit = 50,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/recent')
        .replace(queryParameters: {'limit': '$limit'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(MusicRecentSongItemView.fromJson)
            .toList(growable: false)
        : const <MusicRecentSongItemView>[];
  }

  @override
  Future<MusicCommentsPageView> getMusicComments(
    ConnectionProfile profile, {
    required String id,
    String resourceType = 'song',
    String sort = 'hot',
    int pageNo = 1,
    int pageSize = 20,
    String? cursor,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/comments')
        .replace(queryParameters: {
      'id': id,
      'resourceType': resourceType,
      'sort': sort,
      'pageNo': '$pageNo',
      'pageSize': '$pageSize',
      if (cursor != null && cursor.isNotEmpty) 'cursor': cursor,
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return MusicCommentsPageView.fromJson(json);
  }

  @override
  Future<MusicCommentFloorPageView> getMusicCommentFloor(
    ConnectionProfile profile, {
    required String parentCommentId,
    required String id,
    String resourceType = 'song',
    int limit = 20,
    int time = -1,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/comments/floor')
        .replace(queryParameters: {
      'parentCommentId': parentCommentId,
      'id': id,
      'resourceType': resourceType,
      'limit': '$limit',
      'time': '$time',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return MusicCommentFloorPageView.fromJson(json);
  }

  @override
  Future<bool> toggleMusicCommentLike(
    ConnectionProfile profile, {
    required String id,
    String resourceType = 'song',
    required String commentId,
    required bool like,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/comments/like');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'id': id,
        'resourceType': resourceType,
        'commentId': commentId,
        'like': like,
      },
    );
    return json['ok'] == true;
  }

  @override
  Future<List<MusicTrackView>> getMusicRecommend(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/recommend');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['tracks'];
    return raw is List<dynamic>
        ? raw.whereType<Map<String, dynamic>>().map(MusicTrackView.fromJson).toList(growable: false)
        : const <MusicTrackView>[];
  }

  @override
  Future<List<MusicTrackView>> getMusicFm(
    ConnectionProfile profile, {
    List<String> excludeIds = const <String>[],
  }) async {
    final base = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/fm');
    final cleaned = excludeIds
        .map((id) => id.trim())
        .where((id) => id.isNotEmpty)
        .take(50)
        .toList(growable: false);
    final uri = cleaned.isEmpty
        ? base
        : base.replace(queryParameters: {'exclude': cleaned.join(',')});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['tracks'];
    return raw is List<dynamic>
        ? raw.whereType<Map<String, dynamic>>().map(MusicTrackView.fromJson).toList(growable: false)
        : const <MusicTrackView>[];
  }

  @override
  Future<bool> trashMusicFmTrack(ConnectionProfile profile, String trackId) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/fm/trash');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'id': trackId},
    );
    return json['ok'] == true;
  }

  @override
  Future<List<MusicTrackView>> getMusicIntelligence(
    ConnectionProfile profile, {
    required String trackId,
    required String playlistId,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/intelligence')
        .replace(queryParameters: {'id': trackId, 'pid': playlistId});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['tracks'];
    return raw is List<dynamic>
        ? raw.whereType<Map<String, dynamic>>().map(MusicTrackView.fromJson).toList(growable: false)
        : const <MusicTrackView>[];
  }

  @override
  Future<List<String>> getMusicLikes(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/like');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['ids'];
    return raw is List<dynamic>
        ? raw.whereType<String>().toList(growable: false)
        : const <String>[];
  }

  @override
  Future<bool> toggleMusicLike(
    ConnectionProfile profile, {
    required String trackId,
    required bool like,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/like');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'id': trackId, 'like': like},
    );
    return json['ok'] == true;
  }

  @override
  Future<MusicQrView> createMusicQrLogin(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/auth/qr');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
    );
    return MusicQrView.fromJson(json);
  }

  @override
  Future<MusicQrCheckView> checkMusicQrLogin(
    ConnectionProfile profile,
    String unikey,
  ) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/auth/qr/check')
        .replace(queryParameters: {'key': unikey});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return MusicQrCheckView.fromJson(json);
  }

  @override
  Future<NeteaseAuthStatusView> logoutMusicNetease(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/auth/logout');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['auth'];
    return raw is Map<String, dynamic>
        ? NeteaseAuthStatusView.fromJson(raw)
        : const NeteaseAuthStatusView();
  }

  @override
  Future<MusicHandoversPageView> getMusicHandovers(
    ConnectionProfile profile, {
    String status = 'pending',
    int limit = 20,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/handovers')
        .replace(queryParameters: {'status': status, 'limit': '$limit'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return MusicHandoversPageView.fromJson(json);
  }

  @override
  Future<MusicHandoverView?> actOnMusicHandover(
    ConnectionProfile profile,
    String handoverId, {
    required String action,
  }) async {
    final encodedId = Uri.encodeComponent(handoverId);
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/handovers/$encodedId/action',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'action': action},
    );
    final raw = json['handover'];
    return raw is Map<String, dynamic> ? MusicHandoverView.fromJson(raw) : null;
  }

  @override
  Future<ResidentMusicOverviewView> getResidentMusicState(
    ConnectionProfile profile,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/resident/state',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return ResidentMusicOverviewView.fromJson(json);
  }

  @override
  Future<List<ResidentMusicLikeView>> getResidentMusicLikes(
    ConnectionProfile profile, {
    int limit = 100,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/resident/likes',
    ).replace(queryParameters: {'limit': '$limit'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(ResidentMusicLikeView.fromJson)
            .where((e) => e.trackId.isNotEmpty)
            .toList(growable: false)
        : const <ResidentMusicLikeView>[];
  }

  @override
  Future<List<ResidentMusicPlaylistView>> getResidentMusicPlaylists(
    ConnectionProfile profile,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/resident/playlists',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['playlists'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(ResidentMusicPlaylistView.fromJson)
            .where((e) => e.id.isNotEmpty)
            .toList(growable: false)
        : const <ResidentMusicPlaylistView>[];
  }

  @override
  Future<ResidentMusicPlaylistTracksPageView> getResidentMusicPlaylistTracks(
    ConnectionProfile profile,
    String playlistId, {
    int limit = 50,
    int offset = 0,
  }) async {
    final encodedId = Uri.encodeComponent(playlistId);
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/resident/playlists/$encodedId/tracks',
    ).replace(queryParameters: {'limit': '$limit', 'offset': '$offset'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return ResidentMusicPlaylistTracksPageView.fromJson(json);
  }

  @override
  Future<List<ResidentPodcastSubView>> getResidentPodcastSubs(
    ConnectionProfile profile,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/resident/podcasts',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(ResidentPodcastSubView.fromJson)
            .where((e) => e.radioId.isNotEmpty)
            .toList(growable: false)
        : const <ResidentPodcastSubView>[];
  }

  @override
  Future<List<ResidentMusicHistoryItemView>> getResidentMusicHistory(
    ConnectionProfile profile, {
    int limit = 50,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/resident/history',
    ).replace(queryParameters: {'limit': '$limit'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(ResidentMusicHistoryItemView.fromJson)
            .where((e) => e.trackId.isNotEmpty)
            .toList(growable: false)
        : const <ResidentMusicHistoryItemView>[];
  }

  @override
  Future<List<PodcastRadioView>> getSubscribedPodcasts(
    ConnectionProfile profile,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/subscribed',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['podcasts'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(PodcastRadioView.fromJson)
            .where((r) => r.id.isNotEmpty)
            .toList(growable: false)
        : const <PodcastRadioView>[];
  }

  @override
  Future<bool> subscribePodcast(
    ConnectionProfile profile, {
    required String rid,
    required bool subscribe,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/${Uri.encodeComponent(rid)}/subscribe',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {'subscribe': subscribe},
    );
    return json['ok'] == true;
  }

  @override
  Future<List<PodcastRadioView>> getRecommendPodcasts(
    ConnectionProfile profile, {
    int limit = 20,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/recommend',
    ).replace(queryParameters: {'limit': '$limit'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['podcasts'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(PodcastRadioView.fromJson)
            .where((r) => r.id.isNotEmpty)
            .toList(growable: false)
        : const <PodcastRadioView>[];
  }

  @override
  Future<List<PodcastRecentItemView>> getRecentPodcasts(
    ConnectionProfile profile, {
    int limit = 20,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/recent',
    ).replace(queryParameters: {'limit': '$limit'});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(PodcastRecentItemView.fromJson)
            .where((item) => item.program.id.isNotEmpty)
            .toList(growable: false)
        : const <PodcastRecentItemView>[];
  }

  @override
  Future<List<PodcastRadioView>> searchPodcasts(
    ConnectionProfile profile,
    String query, {
    int limit = 20,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/search',
    ).replace(queryParameters: {
      'q': query,
      'type': 'podcast',
      'limit': '$limit',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['podcasts'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(PodcastRadioView.fromJson)
            .where((r) => r.id.isNotEmpty)
            .toList(growable: false)
        : const <PodcastRadioView>[];
  }

  @override
  Future<List<PodcastProgramView>> searchVoices(
    ConnectionProfile profile,
    String query, {
    int limit = 20,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/search',
    ).replace(queryParameters: {
      'q': query,
      'type': 'voice',
      'limit': '$limit',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['voices'];
    return raw is List<dynamic>
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(PodcastProgramView.fromJson)
            .where((p) => p.id.isNotEmpty)
            .toList(growable: false)
        : const <PodcastProgramView>[];
  }

  @override
  Future<PodcastRadioView?> getPodcastDetail(
    ConnectionProfile profile,
    String rid,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/${Uri.encodeComponent(rid)}',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['podcast'];
    return raw is Map<String, dynamic> ? PodcastRadioView.fromJson(raw) : null;
  }

  @override
  Future<PodcastProgramsPageView> getPodcastPrograms(
    ConnectionProfile profile,
    String rid, {
    int limit = 30,
    int offset = 0,
    bool asc = false,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/${Uri.encodeComponent(rid)}/programs',
    ).replace(queryParameters: {
      'limit': '$limit',
      'offset': '$offset',
      'asc': asc ? 'true' : 'false',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return PodcastProgramsPageView.fromJson(json);
  }

  @override
  Future<PodcastProgressView?> getPodcastProgress(
    ConnectionProfile profile,
    String programId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/progress',
    ).replace(queryParameters: {'actor': 'user', 'programId': programId});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['progress'];
    return raw is Map<String, dynamic>
        ? PodcastProgressView.fromJson(raw)
        : null;
  }

  @override
  Future<PodcastProgressView?> savePodcastProgress(
    ConnectionProfile profile, {
    required String programId,
    String? radioId,
    required double positionSec,
    double? durationSec,
    bool completed = false,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/progress',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: {
        'programId': programId,
        if (radioId != null && radioId.isNotEmpty) 'radioId': radioId,
        'positionSec': positionSec,
        if (durationSec != null && durationSec > 0) 'durationSec': durationSec,
        'completed': completed,
      },
    );
    final raw = json['progress'];
    return raw is Map<String, dynamic>
        ? PodcastProgressView.fromJson(raw)
        : null;
  }

  @override
  Future<PodcastTranscriptStatusView> getPodcastTranscript(
    ConnectionProfile profile,
    String programId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/${Uri.encodeComponent(programId)}/transcript',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    if (json.isEmpty) {
      return PodcastTranscriptStatusView(programId: programId);
    }
    return PodcastTranscriptStatusView.fromJson(json);
  }

  @override
  Future<PodcastTranscriptStatusView> triggerPodcastTranscription(
    ConnectionProfile profile,
    String programId, {
    String? locale,
    bool force = false,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/music/podcasts/${Uri.encodeComponent(programId)}/transcript',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      timeout: const Duration(seconds: 30),
      body: {
        if (locale != null && locale.isNotEmpty) 'language': locale,
        if (force) 'force': true,
      },
    );
    if (json.isEmpty) {
      return PodcastTranscriptStatusView(programId: programId);
    }
    return PodcastTranscriptStatusView.fromJson(json);
  }

  @override
  Future<List<HubItemSummary>> listHubItems(
    ConnectionProfile profile, {
    String kind = 'screen',
    String? status,
    String? actor,
    String? query,
    int? limit,
  }) async {
    final qp = <String, String>{
      'kind': kind,
      if (status != null && status.isNotEmpty) 'status': status,
      if (actor != null && actor.isNotEmpty) 'actor': actor,
      if (query != null && query.trim().isNotEmpty) 'q': query.trim(),
      if (limit != null && limit > 0) 'limit': '$limit',
    };
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items')
        .replace(queryParameters: qp);
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['items'];
    if (raw is! List<dynamic>) return const <HubItemSummary>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(HubItemSummary.fromJson)
        .toList(growable: false);
  }

  @override
  Future<HubItemSummary> createHubItem(
    ConnectionProfile profile, {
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
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'kind': kind,
        'title': title.trim(),
        if (status != null && status.isNotEmpty) 'status': status,
        if (tmdbId != null) 'tmdbId': tmdbId,
        if (mediaType != null && mediaType.isNotEmpty) 'mediaType': mediaType,
        if (musicType != null && musicType.isNotEmpty) 'musicType': musicType,
        if (neteaseId != null && neteaseId.isNotEmpty) 'neteaseId': neteaseId,
        if (isCustomPlaylist) 'isCustomPlaylist': true,
        if (creator != null && creator.trim().isNotEmpty) 'creator': creator.trim(),
        if (year != null) 'year': year,
        if (overview != null && overview.trim().isNotEmpty) 'overview': overview.trim(),
        if (tags != null && tags.isNotEmpty) 'tags': tags,
        if (isbn != null && isbn.trim().isNotEmpty) 'isbn': isbn.trim(),
        if (publisher != null && publisher.trim().isNotEmpty) 'publisher': publisher.trim(),
        if (albumName != null && albumName.trim().isNotEmpty) 'albumName': albumName.trim(),
        if (durationSec != null && durationSec > 0) 'durationSec': durationSec,
        if (coverUrl != null && coverUrl.trim().isNotEmpty) 'coverUrl': coverUrl.trim(),
        if (tracks != null) 'tracks': tracks.map((t) => t.toJson()).toList(growable: false),
        'autoEnrich': autoEnrich,
      },
    );
    return HubItemSummary.fromJson(json);
  }

  @override
  Future<HubItemDetail> getHubItemDetail(
    ConnectionProfile profile,
    String itemId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return HubItemDetail.fromJson(json);
  }

  @override
  Future<HubItemRecord> patchHubItem(
    ConnectionProfile profile,
    String itemId,
    Map<String, Object?> patch,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}',
    );
    final json = await _requestJson(
      method: 'PATCH',
      uri: uri,
      bearerToken: profile.token,
      body: patch,
    );
    final raw = json['item'];
    return HubItemRecord.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> deleteHubItem(ConnectionProfile profile, String itemId) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}',
    );
    await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  @override
  Future<HubMergeResult> mergeHubItems(
    ConnectionProfile profile,
    String targetItemId, {
    required String sourceItemId,
    bool? preferSourceWatchSource,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(targetItemId)}/merge',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'sourceItemId': sourceItemId,
        if (preferSourceWatchSource != null)
          'preferSourceWatchSource': preferSourceWatchSource,
      },
    );
    return HubMergeResult.fromJson(json);
  }

  @override
  Future<HubItemRecord?> enrichHubItem(
    ConnectionProfile profile,
    String itemId, {
    int? tmdbId,
    String? mediaType,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/enrich',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (tmdbId != null) 'tmdbId': tmdbId,
        if (mediaType != null && mediaType.isNotEmpty) 'mediaType': mediaType,
      },
    );
    final raw = json['item'];
    return raw is Map<String, dynamic> ? HubItemRecord.fromJson(raw) : null;
  }

  @override
  Future<List<TmdbSearchCandidate>> searchHubTmdb(
    ConnectionProfile profile,
    String query,
  ) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/tmdb/search')
        .replace(queryParameters: <String, String>{'q': query.trim()});
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['candidates'];
    if (raw is! List<dynamic>) return const <TmdbSearchCandidate>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(TmdbSearchCandidate.fromJson)
        .toList(growable: false);
  }

  @override
  Future<List<HubMusicSearchCandidate>> searchHubMusic(
    ConnectionProfile profile,
    String query, {
    String type = 'track',
    int limit = 15,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/music/search')
        .replace(queryParameters: <String, String>{
      'q': query.trim(),
      'type': type,
      'limit': '$limit',
    });
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['candidates'];
    if (raw is! List<dynamic>) return const <HubMusicSearchCandidate>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(HubMusicSearchCandidate.fromJson)
        .toList(growable: false);
  }

  @override
  Future<List<MusicPlaylistSummaryView>> listHubNeteasePlaylists(
    ConnectionProfile profile,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/music/netease-playlists',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['playlists'];
    if (raw is! List<dynamic>) return const <MusicPlaylistSummaryView>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(MusicPlaylistSummaryView.fromJson)
        .toList(growable: false);
  }

  @override
  Future<MusicPlaybackStateView> playHubMusicItem(
    ConnectionProfile profile,
    String itemId, {
    String? trackId,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/play',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (trackId != null && trackId.isNotEmpty) 'trackId': trackId,
      },
    );
    final rawState = json['state'];
    return MusicPlaybackStateView.fromJson(
      rawState is Map<String, dynamic> ? rawState : const <String, dynamic>{},
    );
  }

  @override
  Future<HubMusicLyricsView> getHubMusicLyrics(
    ConnectionProfile profile,
    String itemId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/lyrics',
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return HubMusicLyricsView.fromJson(json);
  }

  @override
  Future<HubItemRecord> addHubPlaylistTrack(
    ConnectionProfile profile,
    String itemId, {
    required String neteaseId,
    String? title,
    String? artist,
    String? album,
    int? durationSec,
    String? coverUrl,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/tracks',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'neteaseId': neteaseId.trim(),
        if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
        if (artist != null && artist.trim().isNotEmpty) 'artist': artist.trim(),
        if (album != null && album.trim().isNotEmpty) 'album': album.trim(),
        if (durationSec != null && durationSec > 0) 'durationSec': durationSec,
        if (coverUrl != null && coverUrl.trim().isNotEmpty) 'coverUrl': coverUrl.trim(),
      },
    );
    final raw = json['item'];
    return HubItemRecord.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<HubItemRecord> removeHubPlaylistTrack(
    ConnectionProfile profile,
    String itemId,
    String trackId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/tracks/${Uri.encodeComponent(trackId)}',
    );
    final json = await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['item'];
    return HubItemRecord.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<bool> getHubTmdbKeyConfigured(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/tmdb-key');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return json['configured'] == true;
  }

  @override
  Future<bool> setHubTmdbKey(ConnectionProfile profile, String? key) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/tmdb-key');
    final json = await _requestJson(
      method: 'PUT',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{'key': key},
    );
    return json['configured'] == true;
  }

  @override
  Future<HubOpenListConfig> getHubOpenListConfig(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/openlist/config');
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return HubOpenListConfig.fromJson(json);
  }

  @override
  Future<HubOpenListConfig> updateHubOpenListConfig(
    ConnectionProfile profile,
    Map<String, Object?> patch,
  ) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/openlist/config');
    final json = await _requestJson(
      method: 'PUT',
      uri: uri,
      bearerToken: profile.token,
      body: patch,
    );
    return HubOpenListConfig.fromJson(json);
  }

  @override
  Future<HubOpenListTestResult> testHubOpenListConnection(
    ConnectionProfile profile, {
    Map<String, Object?>? draft,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/openlist/test');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: draft ?? const <String, Object?>{},
    );
    return HubOpenListTestResult.fromJson(json);
  }

  @override
  Future<HubOpenListBrowseResult> browseHubOpenList(
    ConnectionProfile profile, {
    String? path,
    bool refresh = false,
  }) async {
    final base = '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/openlist/list';
    final uri = Uri.parse(base).replace(
      queryParameters: <String, String>{
        if (path != null && path.trim().isNotEmpty) 'path': path.trim(),
        if (refresh) 'refresh': '1',
      },
    );
    final json = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return HubOpenListBrowseResult.fromJson(json);
  }

  @override
  Future<HubOpenListImportResult> importFromHubOpenList(
    ConnectionProfile profile,
    Map<String, Object?> payload,
  ) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/openlist/import');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: payload,
      // 30 部影片含 TMDB 详情、主演中文名补查与海报下载时易超 90s，放宽到 180s
      timeout: const Duration(seconds: 180),
    );
    return HubOpenListImportResult.fromJson(json);
  }

  @override
  Future<HubOpenListPlayback> resolveHubOpenListPlayback(
    ConnectionProfile profile, {
    String? itemId,
    String? path,
    bool? isDir,
    String? episodePath,
    int? season,
    int? episode,
    bool? recordLastFile,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/openlist/resolve');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (itemId != null && itemId.trim().isNotEmpty) 'itemId': itemId.trim(),
        if (path != null && path.trim().isNotEmpty) 'path': path.trim(),
        if (isDir != null) 'isDir': isDir,
        if (episodePath != null && episodePath.trim().isNotEmpty) 'episodePath': episodePath.trim(),
        if (season != null) 'season': season,
        if (episode != null) 'episode': episode,
        if (recordLastFile != null) 'recordLastFile': recordLastFile,
      },
    );
    return HubOpenListPlayback.fromJson(json);
  }

  @override
  Future<HubParticipantRecord> updateHubUserParticipant(
    ConnectionProfile profile,
    String itemId,
    Map<String, Object?> patch,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/participants/user',
    );
    final json = await _requestJson(
      method: 'PUT',
      uri: uri,
      bearerToken: profile.token,
      body: patch,
    );
    final raw = json['participant'];
    return HubParticipantRecord.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<HubNoteView> addHubNote(
    ConnectionProfile profile,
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
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/notes',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'body': body,
        'noteType': noteType,
        if (quoteText != null && quoteText.trim().isNotEmpty) 'quoteText': quoteText.trim(),
        if (season != null) 'season': season,
        if (episode != null) 'episode': episode,
        if (chapter != null) 'chapter': chapter,
        if (para != null) 'para': para,
        if (anchorLabel != null && anchorLabel.trim().isNotEmpty) 'anchorLabel': anchorLabel.trim(),
        if (spoilerGuard != null) 'spoilerGuard': spoilerGuard,
        if (replyToNoteId != null && replyToNoteId.trim().isNotEmpty)
          'replyToNoteId': replyToNoteId.trim(),
      },
    );
    final raw = json['note'];
    return HubNoteView.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<HubNoteView> updateHubNote(
    ConnectionProfile profile,
    String itemId,
    String noteId,
    Map<String, Object?> patch,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/notes/${Uri.encodeComponent(noteId)}',
    );
    final json = await _requestJson(
      method: 'PATCH',
      uri: uri,
      bearerToken: profile.token,
      body: patch,
    );
    final raw = json['note'];
    return HubNoteView.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> deleteHubNote(
    ConnectionProfile profile,
    String itemId,
    String noteId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/notes/${Uri.encodeComponent(noteId)}',
    );
    await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  @override
  Future<HubNoteView> openHubNote(
    ConnectionProfile profile,
    String itemId,
    String noteId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/notes/${Uri.encodeComponent(noteId)}/open',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['note'];
    return HubNoteView.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<HubPlotEntryView> revealHubPlot(
    ConnectionProfile profile,
    String itemId,
    String plotId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/plots/${Uri.encodeComponent(plotId)}/reveal',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
    );
    final raw = json['plot'];
    return HubPlotEntryView.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<HubPlotEntryView> resynthesizeHubPlot(
    ConnectionProfile profile,
    String itemId,
    String plotId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/plots/${Uri.encodeComponent(plotId)}/resynthesize',
    );
    // 摘要模型含 1 次短退避重试，给足 120s 防止客户端提前超时中断
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      timeout: const Duration(seconds: 120),
    );
    final raw = json['plot'];
    return HubPlotEntryView.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> deleteHubPlot(
    ConnectionProfile profile,
    String itemId,
    String plotId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/plots/${Uri.encodeComponent(plotId)}',
    );
    await _requestJson(
      method: 'DELETE',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  @override
  Future<HubItemSummary> importHubBook(
    ConnectionProfile profile, {
    List<int>? bytes,
    String? filename,
    String? localFilePath,
    String? itemId,
    String? title,
    String? creator,
    String? status,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/book/import');
    if (bytes == null) {
      final json = await _requestJson(
        method: 'POST',
        uri: uri,
        bearerToken: profile.token,
        timeout: const Duration(seconds: 60),
        body: <String, Object?>{
          if (localFilePath != null && localFilePath.trim().isNotEmpty)
            'localFilePath': localFilePath.trim(),
          if (itemId != null && itemId.trim().isNotEmpty) 'itemId': itemId.trim(),
          if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
          if (creator != null && creator.trim().isNotEmpty) 'creator': creator.trim(),
          if (status != null && status.trim().isNotEmpty) 'status': status.trim(),
        },
      );
      return HubItemSummary.fromJson(json);
    }

    final boundary = '----psyberbook${DateTime.now().microsecondsSinceEpoch}';
    final client = _clientFactory();
    client.connectionTimeout = const Duration(seconds: 20);
    try {
      final req = await client.postUrl(uri).timeout(const Duration(seconds: 20));
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.set(
        HttpHeaders.contentTypeHeader,
        'multipart/form-data; boundary=$boundary',
      );
      void addField(String name, String? val) {
        if (val == null || val.trim().isEmpty) return;
        req.add(utf8.encode(
          '--$boundary\r\n'
          'Content-Disposition: form-data; name="$name"\r\n\r\n'
          '${val.trim()}\r\n',
        ));
      }

      addField('itemId', itemId);
      addField('title', title);
      addField('creator', creator);
      addField('status', status);

      final safeName = (filename ?? 'book.epub').replaceAll('"', '_');
      req.add(utf8.encode(
        '--$boundary\r\n'
        'Content-Disposition: form-data; name="file"; filename="$safeName"\r\n'
        'Content-Type: application/octet-stream\r\n\r\n',
      ));
      req.add(bytes);
      req.add(utf8.encode('\r\n--$boundary--\r\n'));

      final res = await req.close().timeout(const Duration(seconds: 60));
      final rawText = await utf8.decodeStream(res).timeout(const Duration(seconds: 60));
      final map = _safeDecodeMap(rawText);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '导入电子书失败（HTTP ${res.statusCode}）',
        );
      }
      return HubItemSummary.fromJson(map);
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<HubItemRecord> uploadHubItemCover(
    ConnectionProfile profile,
    String itemId, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    final boundary = '----psybercover${DateTime.now().microsecondsSinceEpoch}';
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/cover',
    );
    final client = _clientFactory();
    client.connectionTimeout = const Duration(seconds: 20);
    try {
      final req = await client.postUrl(uri).timeout(const Duration(seconds: 20));
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.set(
        HttpHeaders.contentTypeHeader,
        'multipart/form-data; boundary=$boundary',
      );
      final safeName = filename.replaceAll('"', '_');
      req.add(utf8.encode(
        '--$boundary\r\n'
        'Content-Disposition: form-data; name="file"; filename="$safeName"\r\n'
        'Content-Type: $mimeType\r\n\r\n',
      ));
      req.add(bytes);
      req.add(utf8.encode('\r\n--$boundary--\r\n'));
      final res = await req.close().timeout(const Duration(seconds: 30));
      final rawText = await utf8.decodeStream(res).timeout(const Duration(seconds: 30));
      final map = _safeDecodeMap(rawText);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '上传封面失败（HTTP ${res.statusCode}）',
        );
      }
      final raw = map['item'];
      return HubItemRecord.fromJson(
        raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
      );
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<HubBookTocView> getHubBookToc(ConnectionProfile profile, String itemId) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/book/toc',
    );
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    return HubBookTocView.fromJson(json);
  }

  @override
  Future<HubBookChapterDetail> getHubBookChapter(
    ConnectionProfile profile,
    String itemId,
    int chapterIndex,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/book/chapters/$chapterIndex',
    );
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    return HubBookChapterDetail.fromJson(json);
  }

  @override
  Future<HubBookSearchResult> searchHubBook(
    ConnectionProfile profile,
    String itemId,
    String query, {
    int limit = 50,
  }) async {
    final base = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/book/search',
    );
    final uri = base.replace(
      queryParameters: <String, String>{
        'q': query.trim(),
        'limit': '$limit',
      },
    );
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    return HubBookSearchResult.fromJson(json);
  }

  @override
  Future<HubBookTocView> reindexHubBook(ConnectionProfile profile, String itemId) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/hub/items/${Uri.encodeComponent(itemId)}/book/reindex',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      timeout: const Duration(seconds: 60),
    );
    return HubBookTocView.fromJson(json);
  }

  @override
  Future<ActivitySessionView> startReadingActivity(
    ConnectionProfile profile, {
    required String itemId,
    int? chapterIndex,
    int? paraIndex,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/reading/start');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'itemId': itemId,
        if (chapterIndex != null) 'chapterIndex': chapterIndex,
        if (paraIndex != null) 'paraIndex': paraIndex,
      },
    );
    final raw = json['session'];
    return ActivitySessionView.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<ActivitySessionView> updateReadingViewport(
    ConnectionProfile profile, {
    required String itemId,
    required int chapterIndex,
    required int paraIndex,
    bool syncProgress = true,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/reading/viewport');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'itemId': itemId,
        'chapterIndex': chapterIndex,
        'paraIndex': paraIndex,
        'syncProgress': syncProgress,
      },
    );
    final raw = json['session'];
    return ActivitySessionView.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> endReadingActivity(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/reading/end');
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
    );
  }

  // ==================== Spec 09：共享书桌与双向对称抽屉 ====================

  @override
  Future<SpaceUnseenSummary> getSpaceUnseen(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/space/unseen');
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    return SpaceUnseenSummary.fromJson(json);
  }

  @override
  Future<DeskOverview> getDeskOverview(
    ConnectionProfile profile, {
    int doorLimit = 30,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/desk')
        .replace(queryParameters: <String, String>{'doorLimit': '$doorLimit'});
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    return DeskOverview.fromJson(json);
  }

  @override
  Future<DeskNoteDetail> getDeskFile(
    ConnectionProfile profile,
    String path, {
    bool markSeen = true,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/desk/file')
        .replace(
          queryParameters: <String, String>{
            'path': path,
            if (!markSeen) 'peek': '1',
          },
        );
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    final raw = json['item'];
    return DeskNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<List<int>> getDeskRawBytes(
    ConnectionProfile profile,
    String path,
  ) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/desk/raw')
        .replace(queryParameters: <String, String>{'path': path});
    final client = _clientFactory();
    const timeout = Duration(seconds: 25);
    client.connectionTimeout = timeout;
    try {
      final req = await client.openUrl('GET', uri).timeout(timeout);
      if (profile.token.isNotEmpty) {
        req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      }
      const maxRawBytes = 25 * 1024 * 1024;
      final res = await req.close().timeout(timeout);
      final builder = BytesBuilder(copy: false);
      await for (final part in res.timeout(timeout)) {
        builder.add(part);
        if (res.statusCode < 200 || res.statusCode >= 300) {
          if (builder.length > 64 * 1024) break;
        } else if (builder.length > maxRawBytes) {
          throw const ApiException(
            statusCode: 413,
            code: 'FILE_TOO_LARGE',
            message: '文件过大（超过 25 MB 限制）',
          );
        }
      }
      final bytes = builder.takeBytes();
      if (res.statusCode < 200 || res.statusCode >= 300) {
        var code = 'HTTP_${res.statusCode}';
        var message = '下载书桌文件失败（HTTP ${res.statusCode}）';
        try {
          final decoded = jsonDecode(utf8.decode(bytes));
          if (decoded is Map<String, dynamic>) {
            final err = decoded['error'];
            if (err is Map<String, dynamic>) {
              final errCode = err['code'] as String?;
              final errMsg = err['message'] as String?;
              if (errCode != null && errCode.trim().isNotEmpty) code = errCode.trim();
              if (errMsg != null && errMsg.trim().isNotEmpty) message = errMsg.trim();
            }
          }
        } catch (_) {
          // 保留默认错误文案
        }
        throw ApiException(
          statusCode: res.statusCode,
          code: code,
          message: message,
        );
      }
      return bytes;
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<DeskNoteDetail> createDeskNote(
    ConnectionProfile profile, {
    String? title,
    String kind = 'note',
    required String content,
    bool pinned = false,
    List<String> images = const <String>[],
    String? unlockAt,
    String? folder,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/desk/notes');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
        'kind': kind,
        'content': content,
        'pinned': pinned,
        if (images.isNotEmpty) 'images': images,
        if (unlockAt != null && unlockAt.trim().isNotEmpty) 'unlockAt': unlockAt.trim(),
        if (folder != null && folder.trim().isNotEmpty) 'folder': folder.trim(),
      },
    );
    final raw = json['item'];
    return DeskNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<DeskNoteDetail> updateDeskFile(
    ConnectionProfile profile, {
    required String path,
    String? title,
    String? content,
    String? kind,
    bool? pinned,
    List<String>? images,
    String? unlockAt,
    bool clearUnlockAt = false,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/desk/file');
    final json = await _requestJson(
      method: 'PATCH',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'path': path,
        if (title != null) 'title': title,
        if (content != null) 'content': content,
        if (kind != null) 'kind': kind,
        if (pinned != null) 'pinned': pinned,
        if (images != null) 'images': images,
        if (clearUnlockAt)
          'unlockAt': null
        else if (unlockAt != null)
          'unlockAt': unlockAt,
      },
    );
    final raw = json['item'];
    return DeskNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<DeskNoteDetail> unsealDeskNote(ConnectionProfile profile, String path) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/desk/unseal');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{'path': path},
    );
    final raw = json['item'];
    return DeskNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> deleteDeskFile(ConnectionProfile profile, String path) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/desk/file')
        .replace(queryParameters: <String, String>{'path': path});
    await _requestJson(method: 'DELETE', uri: uri, bearerToken: profile.token);
  }

  @override
  Future<UserDrawerNoteDetail> moveDeskToUserDrawer(
    ConnectionProfile profile,
    String path,
  ) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/desk/move-to-drawer');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{'path': path},
    );
    final raw = json['note'];
    return UserDrawerNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<List<UserDrawerNoteSummary>> listMyDrawerNotes(
    ConnectionProfile profile, {
    String? kind,
    String? query,
  }) async {
    final params = <String, String>{
      if (kind != null && kind.isNotEmpty) 'kind': kind,
      if (query != null && query.trim().isNotEmpty) 'q': query.trim(),
    };
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes')
        .replace(queryParameters: params.isEmpty ? null : params);
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    final raw = json['items'];
    if (raw is! List) return const <UserDrawerNoteSummary>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(UserDrawerNoteSummary.fromJson)
        .toList(growable: false);
  }

  @override
  Future<UserDrawerNoteDetail> getMyDrawerNote(ConnectionProfile profile, String id) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes/${Uri.encodeComponent(id)}',
    );
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    final raw = json['item'];
    return UserDrawerNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<UserDrawerNoteDetail> createMyDrawerNote(
    ConnectionProfile profile, {
    String? title,
    String kind = 'note',
    required String content,
    bool visibleTitle = false,
    List<String> images = const <String>[],
    String? unlockAt,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
        'kind': kind,
        'content': content,
        'visibleTitle': visibleTitle,
        if (images.isNotEmpty) 'images': images,
        if (unlockAt != null && unlockAt.trim().isNotEmpty) 'unlockAt': unlockAt.trim(),
      },
    );
    final raw = json['item'];
    return UserDrawerNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<UserDrawerNoteDetail> updateMyDrawerNote(
    ConnectionProfile profile,
    String id, {
    String? title,
    String? content,
    String? kind,
    bool? visibleTitle,
    List<String>? images,
    String? unlockAt,
    bool clearUnlockAt = false,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes/${Uri.encodeComponent(id)}',
    );
    final json = await _requestJson(
      method: 'PATCH',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (title != null) 'title': title,
        if (content != null) 'content': content,
        if (kind != null) 'kind': kind,
        if (visibleTitle != null) 'visibleTitle': visibleTitle,
        if (images != null) 'images': images,
        if (clearUnlockAt)
          'unlockAt': null
        else if (unlockAt != null)
          'unlockAt': unlockAt,
      },
    );
    final raw = json['item'];
    return UserDrawerNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<UserDrawerNoteDetail> unsealMyDrawerNote(ConnectionProfile profile, String id) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes/${Uri.encodeComponent(id)}/unseal',
    );
    final json = await _requestJson(method: 'POST', uri: uri, bearerToken: profile.token);
    final raw = json['item'];
    return UserDrawerNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> deleteMyDrawerNote(ConnectionProfile profile, String id) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes/${Uri.encodeComponent(id)}',
    );
    await _requestJson(method: 'DELETE', uri: uri, bearerToken: profile.token);
  }

  @override
  Future<DeskNoteDetail> moveMyDrawerNoteToDesk(
    ConnectionProfile profile,
    String id,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes/${Uri.encodeComponent(id)}/move-to-desk',
    );
    final json = await _requestJson(method: 'POST', uri: uri, bearerToken: profile.token);
    final raw = json['item'];
    return DeskNoteDetail.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> shareMyDrawerNoteOnce(
    ConnectionProfile profile,
    String id, {
    String? message,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/notes/${Uri.encodeComponent(id)}/share-once',
    );
    await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (message != null && message.trim().isNotEmpty) 'message': message.trim(),
      },
    );
  }

  @override
  Future<List<UserCollectionItem>> listMyCollections(
    ConnectionProfile profile, {
    String? kind,
    String? query,
    int limit = 50,
  }) async {
    final params = <String, String>{
      'limit': '$limit',
      if (kind != null && kind.isNotEmpty) 'kind': kind,
      if (query != null && query.trim().isNotEmpty) 'q': query.trim(),
    };
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/collections')
        .replace(queryParameters: params);
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    final raw = json['items'];
    if (raw is! List) return const <UserCollectionItem>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(UserCollectionItem.fromJson)
        .toList(growable: false);
  }

  @override
  Future<UserCollectionItem> createMyCollection(
    ConnectionProfile profile, {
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
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/collections');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'kind': kind,
        if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
        'excerpt': excerpt,
        'note': note,
        if (mediaHash != null && mediaHash.isNotEmpty) 'mediaHash': mediaHash,
        if (sourceEventId != null && sourceEventId.isNotEmpty) 'sourceEventId': sourceEventId,
        if (sourceSessionId != null && sourceSessionId.isNotEmpty) 'sourceSessionId': sourceSessionId,
        if (sourceHubItemId != null && sourceHubItemId.isNotEmpty) 'sourceHubItemId': sourceHubItemId,
        if (sourceAuthor != null && sourceAuthor.isNotEmpty) 'sourceAuthor': sourceAuthor,
        if (sourceCreatedAt != null) 'sourceCreatedAt': sourceCreatedAt,
        if (tags.isNotEmpty) 'tags': tags,
      },
    );
    final raw = json['item'];
    return UserCollectionItem.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<UserCollectionItem> updateMyCollection(
    ConnectionProfile profile,
    String id, {
    String? title,
    String? note,
    List<String>? tags,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/collections/${Uri.encodeComponent(id)}',
    );
    final json = await _requestJson(
      method: 'PATCH',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        if (title != null) 'title': title,
        if (note != null) 'note': note,
        if (tags != null) 'tags': tags,
      },
    );
    final raw = json['item'];
    return UserCollectionItem.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<void> deleteMyCollection(ConnectionProfile profile, String id) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/mine/collections/${Uri.encodeComponent(id)}',
    );
    await _requestJson(method: 'DELETE', uri: uri, bearerToken: profile.token);
  }

  @override
  Future<List<ResidentDrawerEntrySummary>> listResidentDrawer(
    ConnectionProfile profile,
  ) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/resident');
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    final raw = json['items'];
    if (raw is! List) return const <ResidentDrawerEntrySummary>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(ResidentDrawerEntrySummary.fromJson)
        .toList(growable: false);
  }

  @override
  Future<DrawerRequestsBundle> listDrawerRequests(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/requests');
    final json = await _requestJson(method: 'GET', uri: uri, bearerToken: profile.token);
    return DrawerRequestsBundle.fromJson(json);
  }

  @override
  Future<DrawerAccessRequestItem> requestResidentDrawerEntry(
    ConnectionProfile profile, {
    required String targetPath,
    String reason = '',
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/requests');
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'targetPath': targetPath,
        if (reason.trim().isNotEmpty) 'reason': reason.trim(),
      },
    );
    final raw = json['request'];
    return DrawerAccessRequestItem.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<DrawerAccessRequestItem> decideIncomingDrawerRequest(
    ConnectionProfile profile,
    String requestId, {
    required String decision,
    String replyNote = '',
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/requests/${Uri.encodeComponent(requestId)}/decide',
    );
    final json = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, Object?>{
        'decision': decision,
        if (replyNote.trim().isNotEmpty) 'replyNote': replyNote.trim(),
      },
    );
    final raw = json['request'];
    return DrawerAccessRequestItem.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<DrawerAccessRequestItem> cancelOutgoingDrawerRequest(
    ConnectionProfile profile,
    String requestId,
  ) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/drawer/requests/${Uri.encodeComponent(requestId)}/cancel',
    );
    final json = await _requestJson(method: 'POST', uri: uri, bearerToken: profile.token);
    final raw = json['request'];
    return DrawerAccessRequestItem.fromJson(
      raw is Map<String, dynamic> ? raw : const <String, dynamic>{},
    );
  }

  @override
  Future<PendingCinemaAudioDraft> captureCinemaAudioClip(
    ConnectionProfile profile, {
    int durationSec = 15,
    double secondsAgo = 0,
  }) async {
    final uri = Uri.parse(
      '${normalizeBaseUrl(profile.baseUrl)}/api/v1/activities/cinema/audio-clip',
    );
    final res = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: <String, dynamic>{
        'durationSec': durationSec,
        if (secondsAgo > 0) 'secondsAgo': secondsAgo,
      },
    );
    final hash = (res['hash'] as String? ?? '').trim();
    final url = (res['url'] as String? ?? '').trim();
    final dur = (res['durationSec'] as num?)?.toDouble() ?? durationSec.toDouble();
    final mime = (res['mimeType'] as String? ?? 'audio/mp4').trim();
    final src = (res['source'] as String? ?? 'system_audio').trim();
    if (hash.isEmpty) {
      throw const ApiException(
        statusCode: 500,
        code: 'EMPTY_AUDIO_CLIP',
        message: '未能获取到有效的伴看音频片段',
      );
    }
    return PendingCinemaAudioDraft(
      mediaHash: hash,
      url: url,
      durationSec: dur > 0 ? dur : durationSec.toDouble(),
      mimeType: mime.isNotEmpty ? mime : 'audio/mp4',
      source: src.isNotEmpty ? src : 'system_audio',
      label: '伴看剧声',
    );
  }

  @override
  Future<CloudBackupStatusView> getBackupStatus(ConnectionProfile profile) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/backup/status');
    final map = await _requestJson(
      method: 'GET',
      uri: uri,
      bearerToken: profile.token,
    );
    return CloudBackupStatusView.fromJson(map);
  }

  @override
  Future<CloudBackupRunResult> runCloudBackup(
    ConnectionProfile profile, {
    String? passphrase,
    bool dryRun = false,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/backup/run');
    final body = <String, dynamic>{'dryRun': dryRun};
    if (passphrase != null && passphrase.isNotEmpty) {
      body['passphrase'] = passphrase;
    }
    final map = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: body,
      timeout: const Duration(seconds: 90),
    );
    return CloudBackupRunResult.fromJson(map);
  }

  @override
  Future<BackupExportResult> exportBackup(
    ConnectionProfile profile, {
    String? passphrase,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/backup/export');
    const timeout = Duration(seconds: 60);
    final client = _clientFactory();
    client.connectionTimeout = timeout;
    try {
      final req = await client.postUrl(uri).timeout(timeout);
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.contentType = ContentType.json;
      final payload = <String, dynamic>{};
      if (passphrase != null && passphrase.isNotEmpty) {
        payload['passphrase'] = passphrase;
      }
      req.add(utf8.encode(jsonEncode(payload)));
      final res = await req.close().timeout(timeout);
      final builder = BytesBuilder(copy: false);
      await for (final chunk in res.timeout(timeout)) {
        builder.add(chunk);
      }
      final bytes = builder.takeBytes();
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final map = _safeDecodeMap(utf8.decode(bytes, allowMalformed: true));
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '导出失败（HTTP ${res.statusCode}）',
        );
      }
      final headerName = (res.headers.value('x-psyber-backup-filename') ?? '').trim();
      final filename = headerName.isNotEmpty ? headerName : 'psyber-core-export.tar.gz.enc';
      return BackupExportResult(filename: filename, bytes: bytes);
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<BackupImportResult> importBackupBytes(
    ConnectionProfile profile, {
    required List<int> bytes,
    required String filename,
    String? passphrase,
  }) async {
    final rand = Random.secure();
    final nonce = List<int>.generate(12, (_) => rand.nextInt(256))
        .map((b) => b.toRadixString(16).padLeft(2, '0'))
        .join();
    final boundary = '----psyberBackup$nonce';
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/backup/import');
    const timeout = Duration(seconds: 90);
    final client = _clientFactory();
    client.connectionTimeout = timeout;
    try {
      final req = await client.postUrl(uri).timeout(timeout);
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
      req.headers.set(
        HttpHeaders.contentTypeHeader,
        'multipart/form-data; boundary=$boundary',
      );
      final safeName = filename.replaceAll(RegExp(r'[\r\n"\\]'), '_');
      final sb = StringBuffer();
      if (passphrase != null && passphrase.isNotEmpty) {
        sb.write('--$boundary\r\n');
        sb.write('Content-Disposition: form-data; name="passphrase"\r\n\r\n');
        sb.write(passphrase);
        sb.write('\r\n');
      }
      sb.write('--$boundary\r\n');
      sb.write('Content-Disposition: form-data; name="file"; filename="$safeName"\r\n');
      sb.write('Content-Type: application/octet-stream\r\n\r\n');
      req.add(utf8.encode(sb.toString()));
      req.add(bytes);
      req.add(utf8.encode('\r\n--$boundary--\r\n'));
      final res = await req.close().timeout(timeout);
      final rawText = await utf8.decodeStream(res).timeout(timeout);
      final map = _safeDecodeMap(rawText);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final err = map['error'];
        final errMap = err is Map<String, dynamic> ? err : const <String, dynamic>{};
        throw ApiException(
          statusCode: res.statusCode,
          code: errMap['code'] as String? ?? 'HTTP_${res.statusCode}',
          message: errMap['message'] as String? ?? '导入恢复失败（HTTP ${res.statusCode}）',
        );
      }
      return BackupImportResult.fromJson(map);
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<BackupImportResult> importBackupPath(
    ConnectionProfile profile, {
    required String snapshotPath,
    String? passphrase,
    bool restoreAssets = true,
  }) async {
    final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/backup/import');
    final body = <String, dynamic>{
      'snapshotPath': snapshotPath,
      'restoreAssets': restoreAssets,
    };
    if (passphrase != null && passphrase.isNotEmpty) {
      body['passphrase'] = passphrase;
    }
    final map = await _requestJson(
      method: 'POST',
      uri: uri,
      bearerToken: profile.token,
      body: body,
      timeout: const Duration(seconds: 90),
    );
    return BackupImportResult.fromJson(map);
  }

  @override
  Future<WebcamWindowState> getWebcamWindow(ConnectionProfile profile) async {
    final base = normalizeBaseUrl(profile.baseUrl);
    final map = await _requestJson(
      method: 'GET',
      uri: Uri.parse('$base/api/v1/webcams/window'),
      bearerToken: profile.token,
    );
    return WebcamWindowState.fromJson(map);
  }

  @override
  Future<WebcamWindowState> openWebcamWindow(
    ConnectionProfile profile, {
    String? webcamId,
    String? country,
    String? category,
    double? lat,
    double? lng,
    int? radiusKm,
  }) async {
    final base = normalizeBaseUrl(profile.baseUrl);
    final body = <String, dynamic>{
      if (webcamId != null && webcamId.trim().isNotEmpty)
        'webcamId': webcamId.trim(),
      if (country != null && country.trim().isNotEmpty)
        'country': country.trim(),
      if (category != null && category.trim().isNotEmpty)
        'category': category.trim(),
      if (lat != null && lng != null)
        'near': <String, dynamic>{
          'lat': lat,
          'lng': lng,
          if (radiusKm != null) 'radiusKm': radiusKm,
        },
    };
    final map = await _requestJson(
      method: 'POST',
      uri: Uri.parse('$base/api/v1/webcams/window/open'),
      bearerToken: profile.token,
      body: body,
      timeout: const Duration(seconds: 30),
    );
    return WebcamWindowState.fromJson(map);
  }

  @override
  Future<WebcamSnapshotResult> snapshotWebcamToMedia(
    ConnectionProfile profile,
    String webcamId,
  ) async {
    final base = normalizeBaseUrl(profile.baseUrl);
    final encodedId = Uri.encodeComponent(webcamId.trim());
    final map = await _requestJson(
      method: 'POST',
      uri: Uri.parse('$base/api/v1/webcams/$encodedId/snapshot'),
      bearerToken: profile.token,
      timeout: const Duration(seconds: 30),
    );
    return WebcamSnapshotResult.fromJson(map);
  }

  @override
  Future<List<WebcamFavoriteItem>> addWebcamFavorite(
    ConnectionProfile profile, {
    required String webcamId,
    String? title,
    String? location,
    String? detailUrl,
  }) async {
    final base = normalizeBaseUrl(profile.baseUrl);
    final map = await _requestJson(
      method: 'POST',
      uri: Uri.parse('$base/api/v1/webcams/favorites'),
      bearerToken: profile.token,
      body: <String, dynamic>{
        'webcamId': webcamId.trim(),
        if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
        if (location != null && location.trim().isNotEmpty)
          'location': location.trim(),
        if (detailUrl != null && detailUrl.trim().isNotEmpty)
          'detailUrl': detailUrl.trim(),
      },
    );
    final raw = map['favorites'];
    return raw is List
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(WebcamFavoriteItem.fromJson)
            .toList()
        : const <WebcamFavoriteItem>[];
  }

  @override
  Future<List<WebcamFavoriteItem>> removeWebcamFavorite(
    ConnectionProfile profile,
    String webcamId,
  ) async {
    final base = normalizeBaseUrl(profile.baseUrl);
    final encodedId = Uri.encodeComponent(webcamId.trim());
    final map = await _requestJson(
      method: 'DELETE',
      uri: Uri.parse('$base/api/v1/webcams/favorites/$encodedId'),
      bearerToken: profile.token,
    );
    final raw = map['favorites'];
    return raw is List
        ? raw
            .whereType<Map<String, dynamic>>()
            .map(WebcamFavoriteItem.fromJson)
            .toList()
        : const <WebcamFavoriteItem>[];
  }

  @override
  Stream<SseEventFrame> openEventStream(
    ConnectionProfile profile, {
    required bool foreground,
    String? lastEventId,
  }) {
    late final StreamController<SseEventFrame> controller;
    HttpClient? client;
    StreamSubscription<SseEventFrame>? innerSub;
    var canceled = false;

    controller = StreamController<SseEventFrame>(
      onListen: () async {
        client = _clientFactory();
        try {
          final query = <String, String>{
            'foreground': foreground ? 'true' : 'false',
            if (lastEventId != null && lastEventId.isNotEmpty) 'lastEventId': lastEventId,
          };
          final uri = Uri.parse('${normalizeBaseUrl(profile.baseUrl)}/api/v1/stream')
              .replace(queryParameters: query);
          final req = await client!.getUrl(uri);
          req.headers.set(HttpHeaders.acceptHeader, 'text/event-stream');
          req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${profile.token}');
          if (lastEventId != null && lastEventId.isNotEmpty) {
            req.headers.set('Last-Event-ID', lastEventId);
          }
          final res = await req.close();
          if (canceled) return;
          if (res.statusCode != 200) {
            controller.addError(
              ApiException(
                statusCode: res.statusCode,
                code: 'SSE_HTTP_${res.statusCode}',
                message: '实时通道连接失败（HTTP ${res.statusCode}）',
              ),
            );
            await controller.close();
            return;
          }
          final lines = res.transform(utf8.decoder).transform(const LineSplitter());
          innerSub = parseSseLines(lines).listen(
            controller.add,
            onError: (Object err, StackTrace st) {
              if (!canceled) controller.addError(err, st);
            },
            onDone: () {
              if (!controller.isClosed) {
                unawaited(controller.close());
              }
            },
          );
        } catch (err, st) {
          if (!canceled && !controller.isClosed) {
            controller.addError(err, st);
            await controller.close();
          }
        }
      },
      onCancel: () async {
        canceled = true;
        await innerSub?.cancel();
        client?.close(force: true);
      },
    );

    return controller.stream;
  }
}
