import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/models/models.dart';
import '../../../core/state/app_controller.dart';
import '../../../shared/theme.dart';
import '../../activities/cinema_character_proposals.dart';
import '../../space/space_models.dart';

/// 聊天时间线内嵌的抽屉查阅请求通知卡：
/// - Psyber 发起的查阅请求（targetOwner == 'user'）：待回应时直接在聊天流中提供「给看这一次 / 搬上书桌 / 先不给看」三态操作；
/// - Psyber 婉拒用户的查阅请求（targetOwner == 'resident'）：展示婉拒状态与附言。
class ChatDrawerRequestCard extends StatefulWidget {
  const ChatDrawerRequestCard({
    super.key,
    required this.request,
    required this.controller,
  });

  final DrawerAccessRequestItem request;
  final AppController controller;

  @override
  State<ChatDrawerRequestCard> createState() => _ChatDrawerRequestCardState();
}

class _ChatDrawerRequestCardState extends State<ChatDrawerRequestCard> {
  bool _busy = false;
  String? _localStatus;
  String? _error;

  String get _effectiveStatus => _localStatus ?? widget.request.status;

  @override
  void didUpdateWidget(covariant ChatDrawerRequestCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.request.id != widget.request.id ||
        oldWidget.request.status != widget.request.status ||
        oldWidget.request.replyNote != widget.request.replyNote) {
      _localStatus = null;
      _error = null;
    }
  }

  bool get _isIncomingFromResident =>
      widget.request.requester == 'resident' &&
      widget.request.targetOwner == 'user';

  String _statusLabel(String status) {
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
      case 'expired':
        return '已过期';
      default:
        return status;
    }
  }

  Future<void> _decide(String decision) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final updated = await widget.controller.decideIncomingDrawerRequest(
        widget.request.id,
        decision: decision,
      );
      if (!mounted) return;
      final fallbackStatus = decision == 'approve_once'
          ? 'approved_once'
          : (decision == 'move_to_desk' ? 'moved_to_desk' : 'declined');
      setState(() {
        _localStatus = updated?.status ?? fallbackStatus;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = '处理失败：$e';
      });
    } finally {
      if (mounted) {
        setState(() => _busy = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<IdentityInfo>(
      valueListenable: widget.controller.identityNotifier,
      builder: (context, identity, _) {
        final colors = context.colors;
        final residentName = identity.displayResidentName;
        final status = _effectiveStatus;
        final isPending = status == 'pending';
        final isIncoming = _isIncomingFromResident;

        final headerText = isIncoming
            ? '$residentName 想看你抽屉里的一篇笔记'
            : '$residentName 回应了你的抽屉查阅请求';

        final badgeColor = isPending
            ? colors.thresholdAmber
            : (status == 'approved_once' || status == 'moved_to_desk'
                ? colors.statusSuccess
                : colors.inkQuiet);
        final badgeBg = isPending
            ? colors.thresholdAmberSoft
            : (status == 'approved_once' || status == 'moved_to_desk'
                ? colors.statusSuccessSoft
                : colors.celadonWash);

        return Container(
          key: Key('chat_drawer_request_card_${widget.request.id}'),
          margin: const EdgeInsets.only(top: 8),
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: colors.slipPaper,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: colors.hairlineWarm),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Icon(
                    PhosphorIconsLight.lock,
                    size: 14,
                    color: colors.thresholdAmber,
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      headerText,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: colors.inkQuiet,
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 7,
                      vertical: 2,
                    ),
                    decoration: BoxDecoration(
                      color: badgeBg,
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(
                      _statusLabel(status),
                      style: TextStyle(
                        fontSize: 10.5,
                        fontWeight: FontWeight.w500,
                        color: badgeColor,
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              Text(
                '《${widget.request.targetTitle}》',
                style: PsyberTheme.editorialSerif.copyWith(
                  fontSize: 14,
                  fontWeight: FontWeight.w600,
                  color: colors.inkDeep,
                ),
              ),
              if (isIncoming && widget.request.reason.trim().isNotEmpty) ...[
                const SizedBox(height: 4),
                Text(
                  widget.request.reason.trim(),
                  style: TextStyle(
                    fontSize: 12.5,
                    height: 1.45,
                    color: colors.inkQuiet,
                  ),
                ),
              ],
              if (!isIncoming && widget.request.replyNote.trim().isNotEmpty) ...[
                const SizedBox(height: 4),
                Text(
                  widget.request.replyNote.trim(),
                  style: TextStyle(
                    fontSize: 12.5,
                    height: 1.45,
                    color: colors.inkQuiet,
                  ),
                ),
              ],
              if (_error != null) ...[
                const SizedBox(height: 6),
                Text(
                  _error!,
                  style: TextStyle(fontSize: 11.5, color: colors.dangerInk),
                ),
              ],
              if (isIncoming && isPending) ...[
                const SizedBox(height: 10),
                Wrap(
                  spacing: 8,
                  runSpacing: 6,
                  children: [
                    _CardActionChip(
                      key: Key('drawer_req_approve_${widget.request.id}'),
                      icon: PhosphorIconsLight.eye,
                      label: '给看这一次',
                      primary: true,
                      busy: _busy,
                      onTap: () => unawaited(_decide('approve_once')),
                    ),
                    _CardActionChip(
                      key: Key('drawer_req_move_${widget.request.id}'),
                      icon: PhosphorIconsLight.desk,
                      label: '搬上书桌',
                      busy: _busy,
                      onTap: () => unawaited(_decide('move_to_desk')),
                    ),
                    _CardActionChip(
                      key: Key('drawer_req_decline_${widget.request.id}'),
                      icon: PhosphorIconsLight.x,
                      label: '先不给看',
                      busy: _busy,
                      onTap: () => unawaited(_decide('decline')),
                    ),
                  ],
                ),
              ],
            ],
          ),
        );
      },
    );
  }
}

/// 聊天时间线内嵌的作息 / 临时闹钟通知卡。
class ChatScheduleCard extends StatelessWidget {
  const ChatScheduleCard({
    super.key,
    required this.card,
    required this.controller,
    this.itemIndex,
  });

  final ScheduleCardItem card;
  final AppController controller;
  final int? itemIndex;

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<IdentityInfo>(
      valueListenable: controller.identityNotifier,
      builder: (context, identity, _) {
        final colors = context.colors;
        final residentName = identity.displayResidentName;
        final isAlarm = card.isAddAlarm;

        final headerText = isAlarm
            ? '$residentName 设了一个${card.isSolitude ? '独处自约' : '临时'}闹钟'
            : '$residentName 更新了自主作息';

        final statPills = <String>[
          if ((card.dailyCount ?? 0) > 0) '定点 ${card.dailyCount}',
          if ((card.alarmsCount ?? 0) > 0) '闹钟 ${card.alarmsCount}',
          if ((card.dndCount ?? 0) > 0) '勿扰 ${card.dndCount}',
          if ((card.triggersCount ?? 0) > 0) '触发 ${card.triggersCount}',
        ];

        return Container(
          key: Key(
            'chat_schedule_card_${card.alarmId ?? '${card.kind}_${card.updatedAt}'}${itemIndex != null ? '_$itemIndex' : ''}',
          ),
          margin: const EdgeInsets.only(top: 8),
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: colors.slipPaper,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: colors.hairlineWarm),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Icon(
                    isAlarm
                        ? PhosphorIconsLight.bellRinging
                        : PhosphorIconsLight.clock,
                    size: 14,
                    color: colors.accent,
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      headerText,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: colors.inkQuiet,
                      ),
                    ),
                  ),
                  if (isAlarm && card.isSolitude) ...[
                    const SizedBox(width: 8),
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 7,
                        vertical: 2,
                      ),
                      decoration: BoxDecoration(
                        color: colors.accentSoft,
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text(
                        '独处',
                        style: TextStyle(
                          fontSize: 10.5,
                          fontWeight: FontWeight.w500,
                          color: colors.accent,
                        ),
                      ),
                    ),
                  ],
                ],
              ),
              if (isAlarm) ...[
                if ((card.atText ?? '').isNotEmpty) ...[
                  const SizedBox(height: 8),
                  Text(
                    card.atText!,
                    style: TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                    ),
                  ),
                ],
                if ((card.note ?? '').isNotEmpty) ...[
                  const SizedBox(height: 4),
                  Text(
                    card.note!,
                    style: TextStyle(
                      fontSize: 12.5,
                      height: 1.45,
                      color: colors.inkQuiet,
                    ),
                  ),
                ],
              ] else ...[
                if (statPills.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  Wrap(
                    spacing: 6,
                    runSpacing: 4,
                    children: [
                      for (final label in statPills)
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 7,
                            vertical: 2,
                          ),
                          decoration: BoxDecoration(
                            color: colors.accentSoft,
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: Text(
                            label,
                            style: TextStyle(
                              fontSize: 11,
                              color: colors.accent,
                            ),
                          ),
                        ),
                    ],
                  ),
                ],
                if ((card.why ?? '').isNotEmpty) ...[
                  const SizedBox(height: 6),
                  Text(
                    card.why!,
                    style: TextStyle(
                      fontSize: 12.5,
                      height: 1.45,
                      color: colors.inkDeep,
                    ),
                  ),
                ],
                if (card.summaryLines.isNotEmpty) ...[
                  const SizedBox(height: 6),
                  for (final line in card.summaryLines)
                    Padding(
                      padding: const EdgeInsets.only(top: 2),
                      child: Text(
                        line,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11.5,
                          height: 1.4,
                          color: colors.inkQuiet,
                        ),
                      ),
                    ),
                ],
              ],
            ],
          ),
        );
      },
    );
  }
}

/// 聊天时间线内嵌的伴看角色提案卡：
/// - 提案仍在待确认队列中时，直接复用 `CinemaProposalCard` 提供内联确认/编辑/驳回；
/// - 已处理后自动收敛为轻量只读摘要卡，避免聊天记录残留过期按钮。
class ChatCinemaProposalCard extends StatelessWidget {
  const ChatCinemaProposalCard({
    super.key,
    required this.proposal,
    required this.controller,
  });

  final CinemaCharacterProposal proposal;
  final AppController controller;

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: Listenable.merge([
        controller.activeActivityNotifier,
        controller.cinemaProposalsNotifier,
        controller.cinemaProposalsLoadedNotifier,
      ]),
      builder: (context, _) {
        final activeProposals = controller.cinemaProposalsNotifier.value;
        final isCinemaActive =
            controller.activeActivityNotifier.value?.slug == 'cinema';
        final proposalsLoaded = controller.cinemaProposalsLoadedNotifier.value;
        CinemaCharacterProposal? live;
        for (final item in activeProposals) {
          if (item.id == proposal.id) {
            live = item;
            break;
          }
        }
        if (live != null) {
          return Padding(
            key: Key('chat_cinema_proposal_live_${proposal.id}'),
            padding: const EdgeInsets.only(top: 8),
            child: CinemaProposalCard(
              proposal: live,
              controller: controller,
              compact: true,
            ),
          );
        }

        final isSyncing = isCinemaActive && !proposalsLoaded;
        final colors = context.colors;
        final titleText = proposal.kind == 'rename' &&
                (proposal.oldName ?? '').isNotEmpty
            ? '${proposal.oldName} → ${proposal.name}'
            : proposal.name;

        return Container(
          key: Key(
            isSyncing
                ? 'chat_cinema_proposal_syncing_${proposal.id}'
                : 'chat_cinema_proposal_resolved_${proposal.id}',
          ),
          margin: const EdgeInsets.only(top: 8),
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          decoration: BoxDecoration(
            color: colors.slipPaper,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: colors.hairlineWarm),
          ),
          child: Row(
            children: [
              Icon(
                PhosphorIconsLight.userFocus,
                size: 14,
                color: colors.inkQuiet,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '${proposal.kindLabel} · $titleText',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                    ),
                    if (proposal.drama.isNotEmpty)
                      Text(
                        '《${proposal.drama}》',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11.5,
                          color: colors.inkQuiet,
                        ),
                      ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                decoration: BoxDecoration(
                  color: colors.celadonWash,
                  borderRadius: BorderRadius.circular(999),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(
                      isSyncing
                          ? PhosphorIconsLight.clockCountdown
                          : PhosphorIconsLight.checkCircle,
                      size: 11,
                      color: colors.inkQuiet,
                    ),
                    const SizedBox(width: 3),
                    Text(
                      isSyncing ? '同步中' : '已处理',
                      style: TextStyle(fontSize: 10.5, color: colors.inkQuiet),
                    ),
                  ],
                ),
              ),
            ],
          ),
        );
      },
    );
  }
}

/// 聊天时间线内嵌的「一起看电影/追剧」邀请卡：
/// - 若关联了 OpenList 片源，点「IINA 一起看」会实时换取签名直链唤起 IINA 并顺手开启伴看模式；
/// - 也可点「仅打开播放」只拉起播放器不自动开伴看；
/// - 未绑定片源时，点「一起看」直接开启伴看模式。
class ChatWatchInviteCard extends StatefulWidget {
  const ChatWatchInviteCard({
    super.key,
    required this.invite,
    required this.controller,
  });

  final WatchInviteCardItem invite;
  final AppController controller;

  @override
  State<ChatWatchInviteCard> createState() => _ChatWatchInviteCardState();
}

class _ChatWatchInviteCardState extends State<ChatWatchInviteCard> {
  bool _busy = false;
  int _launchSeq = 0;
  String? _feedback;
  bool _feedbackIsError = false;
  bool _feedbackIsWarning = false;

  @override
  void didUpdateWidget(covariant ChatWatchInviteCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.invite.id != widget.invite.id ||
        oldWidget.invite.itemId != widget.invite.itemId ||
        oldWidget.invite.episodePath != widget.invite.episodePath ||
        oldWidget.invite.watchSource?.openlistPath !=
            widget.invite.watchSource?.openlistPath ||
        oldWidget.invite.watchSource?.url != widget.invite.watchSource?.url) {
      _launchSeq++;
      _busy = false;
      _feedback = null;
      _feedbackIsError = false;
      _feedbackIsWarning = false;
    }
  }

  Future<void> _launch({required String? startCinemaMode}) async {
    if (_busy) return;
    final reqSeq = ++_launchSeq;
    setState(() {
      _busy = true;
      _feedback = null;
      _feedbackIsError = false;
      _feedbackIsWarning = false;
    });
    try {
      final result = await widget.controller.acceptWatchInvite(
        widget.invite,
        startCinemaMode: startCinemaMode,
      );
      if (!mounted || reqSeq != _launchSeq) return;
      final warningMsg = (result.warning ?? '').trim();
      final errMsg = (result.message ?? '').trim();
      final target = (result.launchedTarget ?? '').trim();
      setState(() {
        if (!result.ok) {
          _feedbackIsError = true;
          _feedbackIsWarning = false;
          _feedback = errMsg.isNotEmpty ? errMsg : '拉起播放失败';
        } else if (warningMsg.isNotEmpty) {
          _feedbackIsError = false;
          _feedbackIsWarning = true;
          _feedback = warningMsg;
        } else {
          _feedbackIsError = false;
          _feedbackIsWarning = false;
          if (startCinemaMode == 'together') {
            _feedback = target.startsWith('IINA')
                ? '已在 IINA 打开并开启一起看'
                : (target.isNotEmpty ? '已打开 $target 并开启一起看' : '已开启一起看');
          } else {
            _feedback = target.startsWith('IINA')
                ? '已在 IINA 打开播放'
                : (target.isNotEmpty ? '已打开 $target' : '已打开播放');
          }
        }
      });
    } catch (e) {
      if (!mounted || reqSeq != _launchSeq) return;
      setState(() {
        _feedbackIsError = true;
        _feedbackIsWarning = false;
        _feedback = '操作失败：$e';
      });
    } finally {
      if (mounted && reqSeq == _launchSeq) {
        setState(() => _busy = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: Listenable.merge([
        widget.controller.identityNotifier,
        widget.controller.profileNotifier,
      ]),
      builder: (context, _) {
        final identity = widget.controller.identityNotifier.value;
        final colors = context.colors;
        final residentName = identity.displayResidentName;
        final invite = widget.invite;
        final profile = widget.controller.profileNotifier.value;
        final rawCover = invite.coverUrl?.trim() ?? '';
        final isHttpCover =
            rawCover.startsWith('http://') || rawCover.startsWith('https://');
        final isServerRelativeCover =
            rawCover.startsWith('/') && !rawCover.startsWith('//');
        final resolvedCover = isHttpCover
            ? rawCover
            : (isServerRelativeCover && profile != null
                ? profile.resolveMediaUrl(rawCover)
                : '');
        final authHeaders = (isServerRelativeCover &&
                profile != null &&
                profile.token.isNotEmpty &&
                resolvedCover.isNotEmpty)
            ? <String, String>{'Authorization': 'Bearer ${profile.token}'}
            : null;

        final metaParts = <String>[
          if (invite.year != null) '${invite.year}',
          if (invite.mediaType == 'movie') '电影',
          if (invite.mediaType == 'tv') '剧集',
          if ((invite.episodeLabel ?? '').isNotEmpty) invite.episodeLabel!,
          if ((invite.creator ?? '').isNotEmpty) invite.creator!,
        ];
        final sourceBadge = invite.watchSource?.badgeLabel;

        return Container(
          key: Key('chat_watch_invite_card_${invite.id}'),
          margin: const EdgeInsets.only(top: 8),
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: colors.slipPaper,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: colors.hairlineWarm),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Icon(
                    PhosphorIconsLight.filmSlate,
                    size: 14,
                    color: colors.accent,
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      '$residentName 邀你一起看',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: colors.inkQuiet,
                      ),
                    ),
                  ),
                  if (sourceBadge != null && invite.canLaunchSource) ...[
                    const SizedBox(width: 8),
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 7,
                        vertical: 2,
                      ),
                      decoration: BoxDecoration(
                        color: colors.accentSoft,
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text(
                        sourceBadge,
                        style: TextStyle(
                          fontSize: 10.5,
                          fontWeight: FontWeight.w500,
                          color: colors.accent,
                        ),
                      ),
                    ),
                  ],
                ],
              ),
              const SizedBox(height: 10),
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  if (resolvedCover.isNotEmpty) ...[
                    ClipRRect(
                      borderRadius: BorderRadius.circular(7),
                      child: Container(
                        width: 52,
                        height: 74,
                        color: colors.mineralCanvas,
                        child: Image.network(
                          resolvedCover,
                          headers: authHeaders,
                          fit: BoxFit.cover,
                          errorBuilder: (_, __, ___) => Center(
                            child: Icon(
                              PhosphorIconsLight.filmStrip,
                              size: 20,
                              color: colors.inkFaint,
                            ),
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                  ],
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          '《${invite.title}》',
                          style: PsyberTheme.editorialSerif.copyWith(
                            fontSize: 14.5,
                            fontWeight: FontWeight.w600,
                            color: colors.inkDeep,
                          ),
                        ),
                        if (metaParts.isNotEmpty) ...[
                          const SizedBox(height: 3),
                          Text(
                            metaParts.join(' · '),
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 11.5,
                              color: colors.inkQuiet,
                            ),
                          ),
                        ],
                        if (invite.note.isNotEmpty) ...[
                          const SizedBox(height: 5),
                          Text(
                            invite.note,
                            style: TextStyle(
                              fontSize: 12.5,
                              height: 1.45,
                              color: colors.inkDeep,
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                ],
              ),
              if (_feedback != null) ...[
                const SizedBox(height: 6),
                Text(
                  _feedback!,
                  style: TextStyle(
                    fontSize: 11.5,
                    color: _feedbackIsError
                        ? colors.dangerInk
                        : (_feedbackIsWarning
                            ? colors.thresholdAmber
                            : colors.statusSuccess),
                  ),
                ),
              ],
              const SizedBox(height: 10),
              Wrap(
                spacing: 8,
                runSpacing: 6,
                children: [
                  _CardActionChip(
                    key: Key('watch_invite_together_${invite.id}'),
                    icon: PhosphorIconsLight.play,
                    label: invite.isOpenList ? 'IINA 一起看' : '一起看',
                    primary: true,
                    busy: _busy,
                    onTap: () => unawaited(_launch(startCinemaMode: 'together')),
                  ),
                  if (invite.canLaunchSource)
                    _CardActionChip(
                      key: Key('watch_invite_play_only_${invite.id}'),
                      icon: PhosphorIconsLight.arrowSquareOut,
                      label: '仅打开播放',
                      busy: _busy,
                      onTap: () => unawaited(_launch(startCinemaMode: null)),
                    ),
                ],
              ),
            ],
          ),
        );
      },
    );
  }
}

class _CardActionChip extends StatelessWidget {
  const _CardActionChip({
    super.key,
    required this.icon,
    required this.label,
    required this.onTap,
    this.primary = false,
    this.busy = false,
  });

  final IconData icon;
  final String label;
  final VoidCallback onTap;
  final bool primary;
  final bool busy;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final bg = primary ? colors.accent : colors.letterSurface;
    final fg = primary ? colors.onAccent : colors.inkDeep;
    final border = primary ? colors.accent : colors.hairlineWarm;
    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: busy ? null : onTap,
        borderRadius: BorderRadius.circular(999),
        child: Opacity(
          opacity: busy ? 0.55 : 1,
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
            decoration: BoxDecoration(
              color: bg,
              borderRadius: BorderRadius.circular(999),
              border: Border.all(color: border),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(icon, size: 12.5, color: fg),
                const SizedBox(width: 4),
                Text(
                  label,
                  style: TextStyle(
                    fontSize: 11.5,
                    fontWeight: FontWeight.w500,
                    color: fg,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
