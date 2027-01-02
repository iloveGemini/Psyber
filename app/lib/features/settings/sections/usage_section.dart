part of '../settings_panel.dart';

/// 独立用量页：口径切换（仅对话 / 含后台全部）+ 时间范围分段 + 按模型 / 按用途与每日明细。
class _UsageSection extends StatefulWidget {
  const _UsageSection({required this.controller});
  final AppController controller;

  @override
  State<_UsageSection> createState() => _UsageSectionState();
}

class _UsageSectionState extends State<_UsageSection> {
  String _selectedScope = 'chat';
  int? _selectedDays = 7;
  bool _loading = false;
  int _loadSeq = 0;
  UsageStatsSnapshot? _stats;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_load(days: 7, scope: 'chat'));
  }

  Future<void> _load({int? days, String? scope}) async {
    final seq = ++_loadSeq;
    final targetDays = days;
    final targetScope = scope ?? _selectedScope;
    setState(() {
      _selectedDays = targetDays;
      _selectedScope = targetScope;
      _loading = true;
      _error = null;
    });
    try {
      final res = await widget.controller.loadUsageStats(
        days: targetDays,
        scope: targetScope,
      );
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _stats = res;
        _loading = false;
      });
    } on ApiException catch (e) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loading = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loading = false;
        _error = '暂时无法拉取用量统计';
      });
    }
  }

  bool _shouldShowCoverageNote(UsageStatsSnapshot stats) {
    if (_selectedScope != 'all' || stats.coverageSince == null) return false;
    if (_selectedDays == null) return true;
    final now = DateTime.now();
    // 对齐后端本地自然日零点口径：days=1 从今天 00:00 开始
    final rangeStartMs = DateTime(now.year, now.month, now.day)
        .subtract(Duration(days: _selectedDays! - 1))
        .millisecondsSinceEpoch;
    return rangeStartMs < stats.coverageSince!;
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final stats = _stats;
    final bucket = stats?.activeBucket;
    final isAllScope = _selectedScope == 'all';
    final countUnit = isAllScope ? '次调用' : '轮对话';
    final shortUnit = isAllScope ? '次' : '轮';
    int bucketCount(UsageBucket b) => isAllScope ? b.callCount : b.turnCount;

    String fmtUsd(double v) => '\$${v.toStringAsFixed(4)}';
    String fmtPct(double r) => '${(r * 100).toStringAsFixed(1)}%';
    const tabular = TextStyle(
      fontFeatures: <FontFeature>[FontFeature.tabularFigures()],
    );

    return LayoutBuilder(
      builder: (context, constraints) {
        final isNarrow = constraints.maxWidth < 520;
        final showCoverageNote = stats != null && _shouldShowCoverageNote(stats);
        return ListView(
          key: const Key('usage_stats_section'),
          padding: EdgeInsets.all(isNarrow ? 14 : 20),
          children: [
            _SurfaceBox(
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      alignment: WrapAlignment.spaceBetween,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        Wrap(
                          spacing: 4,
                          runSpacing: 4,
                          children: [
                            for (final scopeEntry in const <(String, String)>[
                              ('chat', '仅对话'),
                              ('all', '含后台全部'),
                            ])
                              _DiagPillChip(
                                key: Key('usage_scope_${scopeEntry.$1}'),
                                label: scopeEntry.$2,
                                selected: _selectedScope == scopeEntry.$1,
                                onTap: _loading
                                    ? null
                                    : () => unawaited(
                                          _load(
                                            days: _selectedDays,
                                            scope: scopeEntry.$1,
                                          ),
                                        ),
                              ),
                          ],
                        ),
                        Wrap(
                          spacing: 4,
                          runSpacing: 4,
                          children: [
                            for (final entry in const <(int?, String)>[
                              (1, '今天'),
                              (7, '7 天'),
                              (30, '30 天'),
                              (90, '90 天'),
                              (null, '全部'),
                            ])
                              _DiagPillChip(
                                key: Key('usage_range_${entry.$1 ?? 'all'}'),
                                label: entry.$2,
                                selected: _selectedDays == entry.$1,
                                onTap: _loading
                                    ? null
                                    : () => unawaited(
                                          _load(
                                            days: entry.$1,
                                            scope: _selectedScope,
                                          ),
                                        ),
                              ),
                          ],
                        ),
                      ],
                    ),
                    if (showCoverageNote) ...[
                      const SizedBox(height: 8),
                      Align(
                        alignment: Alignment.centerRight,
                        child: Text(
                          '自 ${_fmtDateOnly(stats.coverageSince!)} 起按实际模型调用统计',
                          key: const Key('usage_coverage_since_note'),
                          style: tabular.copyWith(
                            fontSize: 11,
                            color: colors.inkFaint,
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
            const SizedBox(height: 14),
            if (_loading && stats == null)
              const Padding(
                padding: EdgeInsets.all(28),
                child: Center(
                  child: SizedBox(
                    width: 20,
                    height: 20,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                ),
              )
            else if (_error != null)
              _SurfaceBox(
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Text(
                    _error!,
                    style: TextStyle(fontSize: 12.5, color: colors.dangerInk),
                  ),
                ),
              )
            else if (bucket == null || bucketCount(bucket) == 0)
              _SurfaceBox(
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 38, horizontal: 20),
                  child: Column(
                    children: [
                      Icon(PhosphorIconsLight.chartBar, size: 28, color: colors.inkFaint),
                      const SizedBox(height: 8),
                      Text(
                        '暂无用量数据',
                        style: TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w600,
                          color: colors.inkDeep,
                        ),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        '这段时间还没有用量，换个时间范围看看。',
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                    ],
                  ),
                ),
              )
            else ...[
              if (isNarrow) ...[
                _UsageMetricTile(
                  label: '估算费用',
                  value: fmtUsd(bucket.estimatedCostUsd),
                  sub: '${bucketCount(bucket)} $countUnit',
                ),
                const SizedBox(height: 8),
                _UsageMetricTile(
                  label: 'Prompt Cache 命中率',
                  value: fmtPct(bucket.cacheHitRate),
                  sub: '读 ${_formatTokenCount(bucket.cacheReadTokens)} · 写 ${_formatTokenCount(bucket.cacheWriteTokens)}',
                ),
                const SizedBox(height: 8),
                _UsageMetricTile(
                  label: '输入 Token',
                  value: _formatTokenCount(bucket.inputTokens),
                  sub: '今日 ${fmtUsd(stats!.today.estimatedCostUsd)}',
                ),
                const SizedBox(height: 8),
                _UsageMetricTile(
                  label: '输出 Token',
                  value: _formatTokenCount(bucket.outputTokens),
                  sub: '累计 ${fmtUsd(stats.total.estimatedCostUsd)}',
                ),
              ] else ...[
                Row(
                  children: [
                    Expanded(
                      child: _UsageMetricTile(
                        label: '估算费用',
                        value: fmtUsd(bucket.estimatedCostUsd),
                        sub: '${bucketCount(bucket)} $countUnit',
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
              ],
              if (isAllScope && stats.byPurpose.isNotEmpty) ...[
                const SizedBox(height: 16),
                const _SectionLabel('按用途分布'),
                _SurfaceBox(
                  key: const Key('usage_by_purpose_card'),
                  child: Padding(
                    padding: const EdgeInsets.all(12),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        for (var i = 0; i < stats.byPurpose.length; i++) ...[
                          if (i > 0) Divider(height: 12, color: colors.hairline),
                          Wrap(
                            spacing: 8,
                            runSpacing: 3,
                            alignment: WrapAlignment.spaceBetween,
                            crossAxisAlignment: WrapCrossAlignment.center,
                            children: [
                              Text(
                                _diagnosticsPurposeLabel(stats.byPurpose[i].purpose),
                                style: TextStyle(
                                  fontSize: 12.5,
                                  fontWeight: FontWeight.w500,
                                  color: colors.inkDeep,
                                ),
                              ),
                              Text(
                                '${bucketCount(stats.byPurpose[i].bucket)} $shortUnit · ${fmtUsd(stats.byPurpose[i].bucket.estimatedCostUsd)}',
                                style: tabular.copyWith(
                                  fontSize: 11.5,
                                  color: colors.inkQuiet,
                                ),
                              ),
                            ],
                          ),
                        ],
                      ],
                    ),
                  ),
                ),
              ],
              if (stats.byModel.isNotEmpty) ...[
                const SizedBox(height: 16),
                const _SectionLabel('按模型分布'),
                _SurfaceBox(
                  child: Padding(
                    padding: const EdgeInsets.all(12),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        for (var i = 0; i < stats.byModel.length; i++) ...[
                          if (i > 0) Divider(height: 12, color: colors.hairline),
                          Row(
                            children: [
                              Expanded(
                                child: Text(
                                  stats.byModel[i].model,
                                  style: PsyberTheme.monoStyle.copyWith(
                                    fontSize: 12,
                                    color: colors.inkDeep,
                                  ),
                                  overflow: TextOverflow.ellipsis,
                                ),
                              ),
                              const SizedBox(width: 8),
                              Text(
                                '${bucketCount(stats.byModel[i].bucket)} $shortUnit · ${fmtUsd(stats.byModel[i].bucket.estimatedCostUsd)}',
                                style: tabular.copyWith(
                                  fontSize: 11.5,
                                  color: colors.inkQuiet,
                                ),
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
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        for (var i = 0; i < stats.daily.length && i < 14; i++) ...[
                          if (i > 0) Divider(height: 10, color: colors.hairline),
                          Wrap(
                            spacing: 8,
                            runSpacing: 2,
                            alignment: WrapAlignment.spaceBetween,
                            crossAxisAlignment: WrapCrossAlignment.center,
                            children: [
                              Text(
                                stats.daily[i].date,
                                style: PsyberTheme.monoStyle.copyWith(
                                  fontSize: 12,
                                  color: colors.inkDeep,
                                  fontFeatures: const <FontFeature>[
                                    FontFeature.tabularFigures(),
                                  ],
                                ),
                              ),
                              Text(
                                '${bucketCount(stats.daily[i].bucket)} $shortUnit · 命中 ${fmtPct(stats.daily[i].bucket.cacheHitRate)} · ${fmtUsd(stats.daily[i].bucket.estimatedCostUsd)}',
                                style: tabular.copyWith(
                                  fontSize: 11.5,
                                  color: colors.inkQuiet,
                                ),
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
      },
    );
  }
}
