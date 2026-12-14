import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import '../../../core/models/models.dart';
import '../../../shared/theme.dart';
import 'cinema_snapshot_card.dart';

const List<String> _replySilencePhrases = [
  '这次只是安静看了看，没有开口',
  '听着，暂时没有说话',
  '把话留在心里了，没有打扰',
];

const List<String> _ownTimeSilencePhrases = [
  '在自己的时间里安静待了一会儿',
  '醒来看了看，决定先不打扰',
  '翻了翻门缝，安静留在这里',
];

const Map<String, String> _wakeCategoryLabels = {
  'memory': '翻看或整理了记忆',
  'drawer': '翻了翻抽屉',
  'search': '查了些外面的资料',
  'workspace': '折腾了桌面文件',
  'screen': '看了看屏幕',
  'music': '在唱片角挑了挑歌',
  'hub': '翻了翻双人架子',
  'image': '画了张图',
  'schedule': '看了看作息安排',
  'history': '翻了翻旧聊天',
  'other': '忙了点自己的事',
};

String pickSilencePhrase(String seed, {required bool ownTime}) {
  final pool = ownTime ? _ownTimeSilencePhrases : _replySilencePhrases;
  var hash = 0;
  for (final code in seed.codeUnits) {
    hash = (hash * 31 + code) & 0x7fffffff;
  }
  return pool[hash % pool.length];
}

String formatWakeActivitySummary(List<String> categories) {
  final labels = <String>[];
  for (final cat in categories) {
    final label = _wakeCategoryLabels[cat] ?? '忙了点自己的事';
    if (!labels.contains(label)) {
      labels.add(label);
    }
  }
  if (labels.isEmpty) {
    return '在自己的时间里忙了一会儿';
  }
  return labels.join('、');
}

/// 独处唤醒触发的粗粒度存在感标识（参考 Roxy：只报粗粒度原因，不露底层 prompt 细节）。
class WakeTriggerRow extends StatelessWidget {
  const WakeTriggerRow({
    super.key,
    required this.item,
  });

  final TimelineItem item;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final phrase = (item.wakePhrase != null && item.wakePhrase!.isNotEmpty)
        ? item.wakePhrase!
        : '自己醒来了一会儿';
    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: PsyberTheme.readingMaxWidth),
        child: Padding(
          key: Key('wake_trigger_row_${item.id}'),
          padding: const EdgeInsets.only(top: 10, bottom: 2, left: 4, right: 4),
          child: Row(
            children: [
              Text(
                '·',
                style: TextStyle(
                  fontSize: 12,
                  color: colors.inkFaint.withValues(alpha: 0.75),
                ),
              ),
              const SizedBox(width: 6),
              Flexible(
                child: Text(
                  phrase,
                  style: PsyberTheme.editorialSerif.copyWith(
                    fontSize: 11.5,
                    color: colors.inkFaint,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 伴看唤醒轮的观影快照卡：直接展示当轮送给 AI 的伴看卡，不再显示文字唤醒提示。
class WakeCinemaSnapshotRow extends StatelessWidget {
  const WakeCinemaSnapshotRow({
    super.key,
    required this.item,
    this.profile,
    this.timelineListenable,
  });

  final TimelineItem item;
  final ConnectionProfile? profile;
  final ValueListenable<List<TimelineItem>>? timelineListenable;

  @override
  Widget build(BuildContext context) {
    final snapshot = item.cinemaSnapshot;
    if (snapshot == null) return const SizedBox.shrink();
    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: PsyberTheme.readingMaxWidth),
        child: Padding(
          key: Key('wake_trigger_row_${item.id}'),
          padding: const EdgeInsets.only(top: 10, bottom: 4, left: 4, right: 4),
          child: CinemaSnapshotCard(
            messageId: item.id,
            snapshot: snapshot,
            profile: profile,
            timelineListenable: timelineListenable,
            alignment: Alignment.centerLeft,
          ),
        ),
      ),
    );
  }
}

/// 独处忙完工具后保持沉默的粗粒度活动痕（参考 Roxy：只给类别，不露工具名与参数，不额外叠沉默行）。
class WakeActivityLine extends StatelessWidget {
  const WakeActivityLine({
    super.key,
    required this.item,
  });

  final TimelineItem item;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final summary = formatWakeActivitySummary(item.wakeCategories);
    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: PsyberTheme.readingMaxWidth),
        child: Padding(
          key: Key('wake_activity_line_${item.id}'),
          padding: const EdgeInsets.symmetric(vertical: 6, horizontal: 4),
          child: Row(
            children: [
              Text(
                '—',
                style: TextStyle(
                  fontSize: 11.5,
                  color: colors.inkFaint.withValues(alpha: 0.7),
                ),
              ),
              const SizedBox(width: 8),
              Flexible(
                child: Text(
                  summary,
                  style: PsyberTheme.editorialSerif.copyWith(
                    fontSize: 12.5,
                    fontStyle: FontStyle.italic,
                    color: colors.inkQuiet,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Psyber 主动选择沉默（Spec 04 §5.4）：
/// 视觉语域与系统故障中断严格隔离——仅一条极轻的横线与斜体短语，无边框、无警示色。
class SilenceLine extends StatelessWidget {
  const SilenceLine({
    super.key,
    required this.seed,
    this.ownTime = false,
  });

  final String seed;
  final bool ownTime;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: PsyberTheme.readingMaxWidth),
        child: Padding(
          key: const Key('silence_line'),
          padding: const EdgeInsets.symmetric(vertical: 6, horizontal: 4),
          child: Row(
            children: [
              Text(
                '—',
                style: TextStyle(
                  fontSize: 11.5,
                  color: colors.inkFaint.withValues(alpha: 0.7),
                ),
              ),
              const SizedBox(width: 8),
              Flexible(
                child: Text(
                  pickSilencePhrase(seed, ownTime: ownTime),
                  style: PsyberTheme.editorialSerif.copyWith(
                    fontSize: 12.5,
                    fontStyle: FontStyle.italic,
                    color: colors.inkQuiet,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
