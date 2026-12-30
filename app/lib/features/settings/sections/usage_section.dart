part of '../settings_panel.dart';

/// 独立用量页：时间范围分段切换 + 概览指标 + 按模型与每日明细。
class _UsageSection extends StatefulWidget {
  const _UsageSection({required this.controller});
  final AppController controller;

  @override
  State<_UsageSection> createState() => _UsageSectionState();
}

class _UsageSectionState extends State<_UsageSection> {
  int? _selectedDays = 7;
  bool _loading = false;
  UsageStatsSnapshot? _stats;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_load(7));
  }

  Future<void> _load(int? days) async {
    setState(() {
      _selectedDays = days;
      _loading = true;
      _error = null;
    });
    try {
      final res = await widget.controller.loadUsageStats(days: days);
      if (!mounted) return;
      setState(() {
        _stats = res;
        _loading = false;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = '暂时无法拉取用量统计';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final stats = _stats;
    final bucket = stats?.activeBucket;
    String fmtUsd(double v) => '\$${v.toStringAsFixed(4)}';
    String fmtPct(double r) => '${(r * 100).toStringAsFixed(1)}%';

    return ListView(
      key: const Key('usage_stats_section'),
      padding: const EdgeInsets.all(20),
      children: [
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
            child: Row(
              children: [
                Text('时间范围', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: colors.inkDeep)),
                const Spacer(),
                Wrap(
                  spacing: 4,
                  children: [
                    for (final entry in const <(int?, String)>[
                      (1, '今天'),
                      (7, '7 天'),
                      (30, '30 天'),
                      (90, '90 天'),
                      (null, '全部'),
                    ])
                      InkWell(
                        key: Key('usage_range_${entry.$1 ?? 'all'}'),
                        borderRadius: BorderRadius.circular(7),
                        onTap: _loading ? null : () => unawaited(_load(entry.$1)),
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
                          decoration: BoxDecoration(
                            color: _selectedDays == entry.$1 ? colors.accentSoft : colors.mineralCanvas,
                            borderRadius: BorderRadius.circular(7),
                            border: Border.all(
                              color: _selectedDays == entry.$1 ? colors.accentBorder : colors.hairline,
                            ),
                          ),
                          child: Text(
                            entry.$2,
                            style: TextStyle(
                              fontSize: 11.5,
                              fontWeight: _selectedDays == entry.$1 ? FontWeight.w600 : FontWeight.w400,
                              color: colors.inkDeep,
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 14),
        if (_loading && stats == null)
          const Padding(
            padding: EdgeInsets.all(28),
            child: Center(child: SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2))),
          )
        else if (_error != null)
          _SurfaceBox(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Text(_error!, style: TextStyle(fontSize: 12.5, color: colors.dangerInk)),
            ),
          )
        else if (bucket == null || bucket.turnCount == 0)
          _SurfaceBox(
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 38, horizontal: 20),
              child: Column(
                children: [
                  Icon(PhosphorIconsLight.chartBar, size: 28, color: colors.inkFaint),
                  const SizedBox(height: 8),
                  Text('暂无用量数据', style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: colors.inkDeep)),
                  const SizedBox(height: 4),
                  Text('这段时间还没有用量，换个时间范围看看。', style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
                ],
              ),
            ),
          )
        else ...[
          Row(
            children: [
              Expanded(
                child: _UsageMetricTile(
                  label: '估算费用',
                  value: fmtUsd(bucket.estimatedCostUsd),
                  sub: '${bucket.turnCount} 轮对话',
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: _UsageMetricTile(
                  label: 'Prompt Cache 命中率',
                  value: fmtPct(bucket.cacheHitRate),
                  sub: '读 ${_formatTokenCount(bucket.cacheReadTokens)} · 写 ${_formatTokenCount(bucket.cacheWriteTokens)}',
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              Expanded(
                child: _UsageMetricTile(
                  label: '输入 Token',
                  value: _formatTokenCount(bucket.inputTokens),
                  sub: '今日 ${fmtUsd(stats!.today.estimatedCostUsd)}',
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: _UsageMetricTile(
                  label: '输出 Token',
                  value: _formatTokenCount(bucket.outputTokens),
                  sub: '累计 ${fmtUsd(stats.total.estimatedCostUsd)}',
                ),
              ),
            ],
          ),
          if (stats.byModel.isNotEmpty) ...[
            const SizedBox(height: 16),
            const _SectionLabel('按模型分布'),
            _SurfaceBox(
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  children: [
                    for (var i = 0; i < stats.byModel.length; i++) ...[
                      if (i > 0) Divider(height: 12, color: colors.hairline),
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              stats.byModel[i].model,
                              style: PsyberTheme.monoStyle.copyWith(fontSize: 12, color: colors.inkDeep),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          Text(
                            '${stats.byModel[i].bucket.turnCount} 轮 · ${fmtUsd(stats.byModel[i].bucket.estimatedCostUsd)}',
                            style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                          ),
                        ],
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ],
          if (stats.daily.isNotEmpty) ...[
            const SizedBox(height: 16),
            const _SectionLabel('每日明细'),
            _SurfaceBox(
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  children: [
                    for (var i = 0; i < stats.daily.length && i < 14; i++) ...[
                      if (i > 0) Divider(height: 10, color: colors.hairline),
                      Row(
                        children: [
                          Text(stats.daily[i].date, style: PsyberTheme.monoStyle.copyWith(fontSize: 12, color: colors.inkDeep)),
                          const Spacer(),
                          Text(
                            '${stats.daily[i].bucket.turnCount} 轮 · 命中 ${fmtPct(stats.daily[i].bucket.cacheHitRate)} · ${fmtUsd(stats.daily[i].bucket.estimatedCostUsd)}',
                            style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                          ),
                        ],
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ],
        ],
      ],
    );
  }
}
