import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import '../../features/hub/hub_models.dart';
import '../../features/space/space_models.dart';
import '../diagnostics/client_diagnostics_buffer.dart';
import '../models/models.dart';

part 'api_client_settings.dart';
part 'api_client_diagnostics.dart';
part 'api_client_chat.dart';
part 'api_client_cinema.dart';
part 'api_client_music.dart';
part 'api_client_hub.dart';
part 'api_client_space.dart';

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

  /// Ring 1.5：探测进程内伴看采集引擎状态。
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

  /// Ring 1.5 / Spec 15：读取设置页双口径消耗统计（scope: 'chat' 仅对话 | 'all' 含后台全部）。
  Future<UsageStatsSnapshot> getUsageStats(
    ConnectionProfile profile, {
    int? days,
    String scope = 'chat',
  });

  /// Spec 15：拉取运行诊断健康总览与聚合指标。
  Future<DiagnosticsSummary> fetchDiagnosticsSummary(
    ConnectionProfile profile, {
    int days = 7,
  });

  /// Spec 15：倒序分页查询服务端脱敏系统日志。
  Future<DiagnosticsLogsPage> fetchDiagnosticsLogs(
    ConnectionProfile profile, {
    String level = 'warn_error',
    String? module,
    String? turnId,
    String? q,
    int? beforeTs,
    String? beforeCursor,
    int limit = 80,
  });

  /// Spec 15：生成并下载经服务端终态脱敏自检的诊断包 JSON。
  Future<DiagnosticsExportResult> exportDiagnosticsBundle(
    ConnectionProfile profile, {
    List<Map<String, dynamic>>? clientLogs,
  });

  /// Spec 15：清空服务端派生统计与/或系统日志（仅走 ?scope= 查询参数）。
  Future<DiagnosticsClearResult> clearDiagnosticsStats(
    ConnectionProfile profile,
    String scope,
  );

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

abstract class _HttpPsyberApiBase implements PsyberApiClient {
  _HttpPsyberApiBase({
    HttpClient Function()? clientFactory,
    ClientDiagnosticsBuffer? diagnosticsBuffer,
  })  : _clientFactory = clientFactory ?? _defaultPsyberHttpClientFactory,
        _diagnosticsBuffer = diagnosticsBuffer;

  final HttpClient Function() _clientFactory;
  ClientDiagnosticsBuffer? _diagnosticsBuffer;

  void attachDiagnosticsBuffer(ClientDiagnosticsBuffer? buffer) {
    _diagnosticsBuffer = buffer;
  }

  void _recordHttpEvent({
    required String method,
    required Uri uri,
    required int durationMs,
    required String event,
    int? statusCode,
    String? code,
  }) {
    final buf = _diagnosticsBuffer;
    if (buf == null) return;
    final pathTemplate = sanitizeClientUrlPath(uri.toString());
    final level = (statusCode != null && statusCode >= 500) ? 'error' : 'warn';
    final suffix = statusCode != null ? 'HTTP $statusCode' : (code ?? event);
    buf.record(
      level: level,
      category: 'network',
      event: event,
      msg: '$method $pathTemplate 失败（$suffix）',
      statusCode: statusCode,
      durationMs: durationMs,
      meta: <String, dynamic>{
        'method': method,
        'path': pathTemplate,
        if (code != null && code.isNotEmpty) 'code': code,
      },
    );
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
    final sw = Stopwatch()..start();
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
        final code = errMap['code'] as String? ?? 'HTTP_${res.statusCode}';
        _recordHttpEvent(
          method: method,
          uri: uri,
          statusCode: res.statusCode,
          durationMs: sw.elapsedMilliseconds,
          event: 'http.error',
          code: code,
        );
        throw ApiException(
          statusCode: res.statusCode,
          code: code,
          message: errMap['message'] as String? ?? '请求失败（HTTP ${res.statusCode}）',
        );
      }
      return map;
    } on TimeoutException {
      _recordHttpEvent(
        method: method,
        uri: uri,
        durationMs: sw.elapsedMilliseconds,
        event: 'http.timeout',
        code: 'TIMEOUT',
      );
      rethrow;
    } on ApiException {
      rethrow;
    } catch (err) {
      _recordHttpEvent(
        method: method,
        uri: uri,
        durationMs: sw.elapsedMilliseconds,
        event: 'http.network_error',
        code: err.runtimeType.toString(),
      );
      rethrow;
    } finally {
      client.close(force: true);
    }
  }
}

class HttpPsyberApiClient extends _HttpPsyberApiBase
    with
        _HttpSettingsApiMixin,
        _HttpDiagnosticsApiMixin,
        _HttpChatApiMixin,
        _HttpCinemaApiMixin,
        _HttpMusicApiMixin,
        _HttpHubApiMixin,
        _HttpSpaceApiMixin {
  HttpPsyberApiClient({super.clientFactory, super.diagnosticsBuffer});

  static String normalizeBaseUrl(String raw) {
    final trimmed = raw.trim();
    if (trimmed.endsWith('/')) {
      return trimmed.substring(0, trimmed.length - 1);
    }
    return trimmed;
  }
}
