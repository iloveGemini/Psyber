part of '../settings_panel.dart';

String _diagnosticsPurposeLabel(String purpose) => switch (purpose) {
      'chat' => '主对话',
      'wake' => '主动唤醒',
      'solitude' => '独处自处',
      'tidy' => '记忆整理',
      'review' => '写后复核',
      'revision' => '复核修订',
      'reflect' => '定期反思',
      'gist' => '梗概提炼',
      'digest' => '附件摘要',
      'recall_decision' => '召回门控',
      'embedding' => '向量索引',
      'pulse_gate' => '脉冲门控',
      'cinema_relay' => '伴看接力',
      'plot_synth' => '剧情合成',
      'image_gen' => '自主生图',
      'replay_lite' => '历史回放',
      'probe' => '能力探测',
      _ => purpose,
    };

String _diagnosticsJobLabel(String name) => switch (name) {
      'tidy' => '记忆整理',
      'review' => '写后复核',
      'reflect' => '定期反思',
      'gist' => '梗概提炼',
      'rollover' => '会话换段',
      'digest' => '附件摘要',
      'backup_local' => '本地热备',
      'backup_cloud' => '云端备份',
      'media_cleanup' => '媒体清理',
      'plot_synth' => '剧情合成',
      'cinema_relay' => '伴看接力',
      _ => name,
    };

const List<String> _diagnosticsServerModules = <String>[
  '',
  'boot',
  'api',
  'sse',
  'engine',
  'llm',
  'memory',
  'recall',
  'tidy',
  'review',
  'reflect',
  'gist',
  'digest',
  'tools',
  'mcp',
  'mood',
  'pulse',
  'perception',
  'notify',
  'cinema',
  'hub',
  'music',
  'space',
  'backup',
  'media',
  'process',
];

const TextStyle _tabularStyle = TextStyle(
  fontFeatures: <FontFeature>[FontFeature.tabularFigures()],
);

String _fmtBytes(int bytes) {
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KiB';
  if (bytes < 1024 * 1024 * 1024) {
    return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MiB';
  }
  return '${(bytes / (1024 * 1024 * 1024)).toStringAsFixed(2)} GiB';
}

String _fmtUptime(int seconds) {
  if (seconds <= 0) return '0m';
  final days = seconds ~/ 86400;
  final hours = (seconds % 86400) ~/ 3600;
  final mins = (seconds % 3600) ~/ 60;
  if (days > 0) return '${days}d ${hours}h';
  if (hours > 0) return '${hours}h ${mins}m';
  return '${math.max(1, mins)}m';
}

String _fmtMs(num? ms) {
  if (ms == null) return '—';
  if (ms >= 1000) return '${(ms / 1000).toStringAsFixed(2)}s';
  return '${ms.round()}ms';
}

String _fmtDiagTimestamp(int? tsMs) {
  if (tsMs == null || tsMs <= 0) return '—';
  final dt = DateTime.fromMillisecondsSinceEpoch(tsMs);
  String p2(int n) => n.toString().padLeft(2, '0');
  return '${p2(dt.month)}-${p2(dt.day)} ${p2(dt.hour)}:${p2(dt.minute)}:${p2(dt.second)}';
}

String _fmtDateOnly(int tsMs) {
  final dt = DateTime.fromMillisecondsSinceEpoch(tsMs);
  String p2(int n) => n.toString().padLeft(2, '0');
  return '${dt.year}-${p2(dt.month)}-${p2(dt.day)}';
}

enum _DiagTab { overview, llm, jobs, logs }

enum _DiagLogSource { server, client }

class _DiagnosticsSection extends StatefulWidget {
  const _DiagnosticsSection({required this.controller});
  final AppController controller;

  @override
  State<_DiagnosticsSection> createState() => _DiagnosticsSectionState();
}

class _DiagnosticsSectionState extends State<_DiagnosticsSection> {
  _DiagTab _activeTab = _DiagTab.overview;
  int _selectedDays = 7;

  bool _loadingSummary = false;
  int _summarySeq = 0;
  DiagnosticsSummary? _summary;
  String? _summaryError;

  bool _exporting = false;
  String? _actionMessage;
  bool _actionIsError = false;

  _DiagLogSource _logSource = _DiagLogSource.server;
  String _logLevel = 'warn_error';
  String _logModule = '';
  final TextEditingController _searchCtrl = TextEditingController();
  bool _loadingLogs = false;
  bool _loadingMoreLogs = false;
  int _logsSeq = 0;
  List<SystemLogEntryModel> _serverLogs = const <SystemLogEntryModel>[];
  bool _logsHasMore = false;
  int? _logsNextBeforeTs;
  String? _logsNextCursor;
  String? _logsError;
  bool _logsInitialized = false;

  @override
  void initState() {
    super.initState();
    unawaited(_loadSummary(_selectedDays));
  }

  @override
  void dispose() {
    _searchCtrl.dispose();
    super.dispose();
  }

  Future<void> _loadSummary(int days) async {
    final seq = ++_summarySeq;
    setState(() {
      _selectedDays = days;
      _loadingSummary = true;
      _summaryError = null;
    });
    try {
      final res = await widget.controller.loadDiagnosticsSummary(days: days);
      if (!mounted || seq != _summarySeq) return;
      setState(() {
        _summary = res;
        _loadingSummary = false;
      });
    } on ApiException catch (e) {
      if (!mounted || seq != _summarySeq) return;
      setState(() {
        _loadingSummary = false;
        _summaryError = e.message;
      });
    } catch (_) {
      if (!mounted || seq != _summarySeq) return;
      setState(() {
        _loadingSummary = false;
        _summaryError = '暂时无法拉取运行诊断数据';
      });
    }
  }

  Future<void> _loadServerLogs({bool append = false}) async {
    if (append) {
      if (_loadingLogs ||
          _loadingMoreLogs ||
          !_logsHasMore ||
          (_logsNextCursor == null && _logsNextBeforeTs == null)) {
        return;
      }
      setState(() => _loadingMoreLogs = true);
    } else {
      setState(() {
        _loadingLogs = true;
        _loadingMoreLogs = false;
        _logsError = null;
        _logsInitialized = true;
      });
    }
    final seq = ++_logsSeq;
    try {
      final page = await widget.controller.loadDiagnosticsLogs(
        level: _logLevel,
        module: _logModule.isEmpty ? null : _logModule,
        q: _searchCtrl.text.trim().isEmpty ? null : _searchCtrl.text.trim(),
        beforeTs: append ? _logsNextBeforeTs : null,
        beforeCursor: append ? _logsNextCursor : null,
        limit: 80,
      );
      if (!mounted || seq != _logsSeq) return;
      if (page == null) {
        setState(() {
          _loadingLogs = false;
          _loadingMoreLogs = false;
        });
        return;
      }
      setState(() {
        _serverLogs = append
            ? <SystemLogEntryModel>[..._serverLogs, ...page.entries]
            : page.entries;
        _logsHasMore = page.hasMore;
        _logsNextBeforeTs = page.nextBeforeTs;
        _logsNextCursor = page.nextCursor;
        _loadingLogs = false;
        _loadingMoreLogs = false;
      });
    } on ApiException catch (e) {
      if (!mounted || seq != _logsSeq) return;
      setState(() {
        _loadingLogs = false;
        _loadingMoreLogs = false;
        _logsError = e.message;
      });
    } catch (_) {
      if (!mounted || seq != _logsSeq) return;
      setState(() {
        _loadingLogs = false;
        _loadingMoreLogs = false;
        _logsError = '暂时无法读取服务端日志';
      });
    }
  }

  Future<void> _refreshActive() async {
    await _loadSummary(_selectedDays);
    if (_activeTab == _DiagTab.logs && _logSource == _DiagLogSource.server) {
      await _loadServerLogs();
    }
  }

  Future<void> _exportBundle() async {
    if (_exporting) return;
    setState(() {
      _exporting = true;
      _actionMessage = null;
      _actionIsError = false;
    });
    try {
      final exported = await widget.controller.exportDiagnosticsBundle();
      if (!mounted || exported == null) {
        if (mounted) setState(() => _exporting = false);
        return;
      }
      final savedLocation = await saveDiagnosticsBundleFile(
        filename: exported.filename,
        content: exported.content,
      );
      if (savedLocation != null && savedLocation.isNotEmpty) {
        if (!mounted) return;
        setState(() {
          _exporting = false;
          _actionIsError = false;
          _actionMessage = '已导出：$savedLocation';
        });
      } else {
        await Clipboard.setData(ClipboardData(text: exported.content));
        if (!mounted) return;
        setState(() {
          _exporting = false;
          _actionIsError = false;
          _actionMessage = '已复制脱敏诊断包（${exported.filename}）';
        });
      }
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _exporting = false;
        _actionIsError = true;
        _actionMessage = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _exporting = false;
        _actionIsError = true;
        _actionMessage = '导出诊断包失败';
      });
    }
  }

  Future<void> _showClearDialog() async {
    String selectedScope = 'all';
    final confirmed = await showDialog<String>(
      context: context,
      builder: (dialogCtx) {
        final colors = dialogCtx.colors;
        return StatefulBuilder(
          builder: (ctx, setDialogState) {
            Widget choice(String scope, String label, String sub) {
              final selected = selectedScope == scope;
              return InkWell(
                key: Key('diag_clear_scope_$scope'),
                borderRadius: BorderRadius.circular(10),
                onTap: () => setDialogState(() => selectedScope = scope),
                child: Container(
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
                  decoration: BoxDecoration(
                    color: selected ? colors.accentSoft : colors.mineralCanvas,
                    borderRadius: BorderRadius.circular(10),
                    border: Border.all(
                      color: selected ? colors.accentBorder : colors.hairline,
                    ),
                  ),
                  child: Row(
                    children: [
                      Icon(
                        selected
                            ? PhosphorIconsFill.checkCircle
                            : PhosphorIconsLight.circle,
                        size: 16,
                        color: selected ? colors.inkDeep : colors.inkFaint,
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              label,
                              style: TextStyle(
                                fontSize: 13,
                                fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                                color: colors.inkDeep,
                              ),
                            ),
                            Text(
                              sub,
                              style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              );
            }

            return AlertDialog(
              key: const Key('diag_clear_dialog'),
              backgroundColor: colors.letterSurface,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(14),
                side: BorderSide(color: colors.hairline),
              ),
              title: Text(
                '清空统计与日志',
                style: PsyberTheme.editorialSerif.copyWith(
                  fontSize: 16.5,
                  fontWeight: FontWeight.w500,
                  color: colors.inkDeep,
                ),
              ),
              content: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  choice('stats', '仅清空统计', '清除派生调用与耗时统计表'),
                  const SizedBox(height: 8),
                  choice('logs', '仅清空日志', '移除 system.jsonl 及轮转文件'),
                  const SizedBox(height: 8),
                  choice('all', '全部清空', '同时清除派生统计与系统日志'),
                ],
              ),
              actions: [
                TextButton(
                  onPressed: () => Navigator.of(dialogCtx).pop(null),
                  child: Text('取消', style: TextStyle(color: colors.inkQuiet)),
                ),
                FilledButton(
                  key: const Key('diag_clear_confirm_btn'),
                  style: FilledButton.styleFrom(
                    backgroundColor: colors.dangerInk,
                    foregroundColor: Colors.white,
                  ),
                  onPressed: () => Navigator.of(dialogCtx).pop(selectedScope),
                  child: const Text('确认清空'),
                ),
              ],
            );
          },
        );
      },
    );
    if (confirmed == null || !mounted) return;
    try {
      final res = await widget.controller.clearDiagnosticsStats(confirmed);
      if (!mounted) return;
      final label = switch (confirmed) {
        'stats' => '已清空派生统计',
        'logs' => '已清理 ${res?.removedLogFiles ?? 0} 个日志文件',
        _ => '已清空统计并清理 ${res?.removedLogFiles ?? 0} 个日志文件',
      };
      setState(() {
        _actionIsError = false;
        _actionMessage = label;
        if (confirmed == 'logs' || confirmed == 'all') {
          _logsSeq += 1;
          _loadingLogs = false;
          _loadingMoreLogs = false;
          _serverLogs = const <SystemLogEntryModel>[];
          _logsHasMore = false;
          _logsNextBeforeTs = null;
          _logsNextCursor = null;
        }
      });
      await _loadSummary(_selectedDays);
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _actionIsError = true;
        _actionMessage = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _actionIsError = true;
        _actionMessage = '清空操作失败';
      });
    }
  }

  Future<void> _clearClientLogs() async {
    await widget.controller.diagnosticsBuffer.clear();
    if (!mounted) return;
    setState(() {
      _actionIsError = false;
      _actionMessage = '已清空本端 App 日志';
    });
  }

  void _selectTab(_DiagTab tab) {
    setState(() => _activeTab = tab);
    if (tab == _DiagTab.logs &&
        _logSource == _DiagLogSource.server &&
        !_logsInitialized) {
      unawaited(_loadServerLogs());
    }
  }

  Color _statusColor(BuildContext context, String status) {
    final colors = context.colors;
    return switch (status) {
      'error' || 'failed' || 'degraded' => colors.dangerInk,
      'warn' || 'skipped' || 'rate_limited' || 'blocked' => colors.thresholdAmber,
      _ => colors.statusSuccess,
    };
  }

  String _statusText(String status) => switch (status) {
        'error' => '严重',
        'warn' => '提醒',
        _ => '正常',
      };

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final summary = _summary;

    return LayoutBuilder(
      builder: (context, constraints) {
        final isNarrow = constraints.maxWidth < 640;
        return ListView(
          key: const Key('diagnostics_section'),
          padding: EdgeInsets.all(isNarrow ? 14 : 20),
          children: [
            _buildTopBar(context, summary, isNarrow),
            if (_actionMessage != null) ...[
              const SizedBox(height: 8),
              Text(
                _actionMessage!,
                key: const Key('diag_action_feedback'),
                style: TextStyle(
                  fontSize: 12,
                  color: _actionIsError ? colors.dangerInk : colors.statusSuccess,
                ),
              ),
            ],
            const SizedBox(height: 12),
            _buildSegmentTabs(context),
            const SizedBox(height: 14),
            if (_activeTab == _DiagTab.logs)
              _buildLogsTab(context, isNarrow)
            else if (_loadingSummary && summary == null)
              const Padding(
                padding: EdgeInsets.all(32),
                child: Center(
                  child: SizedBox(
                    width: 20,
                    height: 20,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                ),
              )
            else if (_summaryError != null && summary == null)
              _SurfaceBox(
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Text(
                    _summaryError!,
                    style: TextStyle(fontSize: 12.5, color: colors.dangerInk),
                  ),
                ),
              )
            else if (summary != null) ...[
              if (_activeTab == _DiagTab.overview)
                _buildOverviewTab(context, summary, isNarrow)
              else if (_activeTab == _DiagTab.llm)
                _buildLlmTab(context, summary, isNarrow)
              else
                _buildJobsMemoryToolsTab(context, summary, isNarrow),
            ],
          ],
        );
      },
    );
  }

  Widget _buildTopBar(
    BuildContext context,
    DiagnosticsSummary? summary,
    bool isNarrow,
  ) {
    final colors = context.colors;
    final status = summary?.overallStatus ?? 'ok';
    final statusWidget = Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        _DiagStatusDot(color: _statusColor(context, status)),
        const SizedBox(width: 7),
        Text(
          summary == null ? '加载中' : _statusText(status),
          style: TextStyle(
            fontSize: 13,
            fontWeight: FontWeight.w600,
            color: colors.inkDeep,
          ),
        ),
        if (summary != null) ...[
          const SizedBox(width: 8),
          Text(
            '运行 ${_fmtUptime(summary.process.uptimeSec)}',
            style: _tabularStyle.copyWith(fontSize: 12, color: colors.inkQuiet),
          ),
        ],
      ],
    );

    final controls = Wrap(
      spacing: 6,
      runSpacing: 6,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        for (final entry in const <(int, String)>[
          (1, '今天'),
          (7, '7 天'),
          (30, '30 天'),
        ])
          _DiagPillChip(
            key: Key('diag_range_${entry.$1}'),
            label: entry.$2,
            selected: _selectedDays == entry.$1,
            onTap: _loadingSummary ? null : () => unawaited(_loadSummary(entry.$1)),
          ),
        OutlinedButton.icon(
          key: const Key('diag_refresh_btn'),
          onPressed: _loadingSummary ? null : () => unawaited(_refreshActive()),
          icon: const Icon(PhosphorIconsLight.arrowClockwise, size: 13.5),
          label: const Text('刷新', style: TextStyle(fontSize: 11.5)),
          style: OutlinedButton.styleFrom(
            padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 6),
            minimumSize: Size.zero,
            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            side: BorderSide(color: colors.hairline),
          ),
        ),
        OutlinedButton.icon(
          key: const Key('diag_export_btn'),
          onPressed: _exporting ? null : () => unawaited(_exportBundle()),
          icon: const Icon(PhosphorIconsLight.export, size: 13.5),
          label: Text(
            _exporting ? '导出中…' : '导出诊断包',
            style: const TextStyle(fontSize: 11.5),
          ),
          style: OutlinedButton.styleFrom(
            padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 6),
            minimumSize: Size.zero,
            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            side: BorderSide(color: colors.hairline),
          ),
        ),
      ],
    );

    return _SurfaceBox(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
        child: LayoutBuilder(
          builder: (context, topBox) {
            // 桌面 760px 设置弹层右侧面板内宽约 504px，小于外层 640px 断点；仅超窄屏（< 460px）强制上下堆叠
            if (topBox.maxWidth < 460) {
              return Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  statusWidget,
                  const SizedBox(height: 10),
                  controls,
                ],
              );
            }
            return Wrap(
              spacing: 12,
              runSpacing: 8,
              alignment: WrapAlignment.spaceBetween,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [statusWidget, controls],
            );
          },
        ),
      ),
    );
  }

  Widget _buildSegmentTabs(BuildContext context) {
    return Wrap(
      spacing: 6,
      runSpacing: 6,
      children: [
        for (final tab in const <(_DiagTab, String)>[
          (_DiagTab.overview, '概览'),
          (_DiagTab.llm, '模型与耗时'),
          (_DiagTab.jobs, '任务、记忆与工具'),
          (_DiagTab.logs, '日志'),
        ])
          _DiagPillChip(
            key: Key('diag_tab_${tab.$1.name}'),
            label: tab.$2,
            selected: _activeTab == tab.$1,
            onTap: () => _selectTab(tab.$1),
          ),
      ],
    );
  }

  Widget _buildOverviewTab(
    BuildContext context,
    DiagnosticsSummary summary,
    bool isNarrow,
  ) {
    final colors = context.colors;
    int severityRank(String s) => switch (s) {
          'error' => 0,
          'warn' => 1,
          _ => 2,
        };
    final sortedChecks = List<DiagnosticsHealthCheck>.from(summary.checks)
      ..sort((a, b) => severityRank(a.status).compareTo(severityRank(b.status)));

    final p = summary.process;
    final st = summary.storage;
    final conn = summary.connections;

    final cards = <Widget>[
      _DiagMetricCard(
        title: '进程与运行时',
        rows: <(String, String)>[
          ('常驻内存 (RSS)', _fmtBytes(p.rssBytes)),
          ('堆内存 (Heap)', _fmtBytes(p.heapUsedBytes)),
          ('事件循环 P95', _fmtMs(p.eventLoopLagP95Ms)),
          ('进程 PID', '${p.pid}'),
          ('未捕获异常 / 拒绝', '${p.uncaughtExceptions} / ${p.unhandledRejections}'),
          ('丢弃日志 / 写入失败', '${p.droppedLogCount} / ${p.telemetryWriteErrors}'),
        ],
      ),
      _DiagMetricCard(
        title: '存储与备份',
        rows: <(String, String)>[
          ('SQLite / WAL', '${_fmtBytes(st.sqliteBytes)} / ${_fmtBytes(st.walBytes)}'),
          ('事件总数', '${st.eventsCount}'),
          ('媒体资产', '${_fmtBytes(st.mediaBytes)}（${st.mediaAssetCount}）'),
          ('运行日志体积', _fmtBytes(st.logsBytes)),
          ('本地热备', st.lastLocalBackupAt != null ? _fmtDiagTimestamp(st.lastLocalBackupAt) : st.lastLocalBackupStatus),
          ('云端备份', st.lastCloudBackupAt != null ? _fmtDiagTimestamp(st.lastCloudBackupAt) : st.lastCloudBackupStatus),
          ('连续备份失败', '${st.consecutiveBackupFailures}'),
          ('记忆 Git', st.memoryGitIndexLock ? 'index.lock 残留' : (st.memoryGitDirty ? '有未提交更改' : '干净')),
        ],
      ),
      _DiagMetricCard(
        title: '连接与扩展',
        rows: <(String, String)>[
          ('SSE 在线', '${conn.sseOnlineTotal}（前 ${conn.sseForeground} / 后 ${conn.sseBackground}）'),
          ('sync.reset 次数', '${conn.syncResetCount}'),
          ('伴看状态', conn.cowatchActive ? '活跃（恢复 ${conn.cowatchRecoveries}）' : '空闲（恢复 ${conn.cowatchRecoveries}）'),
          ('MCP 服务数', '${conn.mcpServers.length}'),
        ],
      ),
    ];

    return Column(
      key: const Key('diag_overview_panel'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const _SectionLabel('健康检查'),
        _SurfaceBox(
          child: sortedChecks.isEmpty
              ? Padding(
                  padding: const EdgeInsets.all(16),
                  child: Text('暂无检查项', style: TextStyle(fontSize: 12.5, color: colors.inkQuiet)),
                )
              : Column(
                  children: [
                    for (var i = 0; i < sortedChecks.length; i++) ...[
                      if (i > 0) Divider(height: 1, color: colors.hairline),
                      Padding(
                        key: Key('diag_check_${sortedChecks[i].id}'),
                        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Padding(
                              padding: const EdgeInsets.only(top: 5),
                              child: _DiagStatusDot(
                                color: _statusColor(context, sortedChecks[i].status),
                              ),
                            ),
                            const SizedBox(width: 10),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Row(
                                    children: [
                                      Expanded(
                                        child: Text(
                                          sortedChecks[i].label,
                                          style: TextStyle(
                                            fontSize: 13,
                                            fontWeight: FontWeight.w600,
                                            color: colors.inkDeep,
                                          ),
                                        ),
                                      ),
                                      Text(
                                        _statusText(sortedChecks[i].status),
                                        style: TextStyle(
                                          fontSize: 11,
                                          fontWeight: FontWeight.w500,
                                          color: _statusColor(context, sortedChecks[i].status),
                                        ),
                                      ),
                                    ],
                                  ),
                                  const SizedBox(height: 2),
                                  Text(
                                    sortedChecks[i].summary,
                                    style: TextStyle(fontSize: 12, color: colors.inkDeep),
                                  ),
                                  if (sortedChecks[i].hint.trim().isNotEmpty &&
                                      sortedChecks[i].status != 'ok') ...[
                                    const SizedBox(height: 2),
                                    Text(
                                      sortedChecks[i].hint,
                                      style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                                    ),
                                  ],
                                ],
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ],
                ),
        ),
        const SizedBox(height: 16),
        const _SectionLabel('运行指标'),
        if (isNarrow)
          Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (var i = 0; i < cards.length; i++) ...[
                if (i > 0) const SizedBox(height: 10),
                cards[i],
              ],
            ],
          )
        else ...[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(child: cards[0]),
              const SizedBox(width: 10),
              Expanded(child: cards[1]),
            ],
          ),
          const SizedBox(height: 10),
          cards[2],
        ],
      ],
    );
  }

  Widget _buildLlmTab(
    BuildContext context,
    DiagnosticsSummary summary,
    bool isNarrow,
  ) {
    final colors = context.colors;
    final llm = summary.llm;
    final lat = summary.turnLatency;
    String fmtUsd(double v) => '\$${v.toStringAsFixed(4)}';
    String fmtPct(double r) => '${(r * 100).toStringAsFixed(1)}%';

    final tiles = <Widget>[
      _DiagStatTile(
        label: '总调用数',
        value: '${llm.totalCalls}',
        sub: '错误 ${llm.errorCount} (${fmtPct(llm.errorRate)})',
      ),
      _DiagStatTile(
        label: '主备降级 / 破缓存',
        value: '${llm.fallbackCount} / ${llm.unexpectedCacheMisses}',
        sub: '意外破缓存计入告警',
      ),
      _DiagStatTile(
        label: '首字延迟 (TTFT)',
        value: _fmtMs(llm.avgTtftMs),
        sub: 'P95 ${_fmtMs(llm.p95TtftMs)}',
      ),
      _DiagStatTile(
        label: '对话轮数',
        value: '${lat.turnCount}',
        sub: '静默 ${lat.silentCount} · 均耗 ${_fmtMs(lat.total.avgMs)}',
      ),
    ];

    final stagePairs = <(String, DiagnosticsLatencyPair)>[
      ('互斥锁等待', lat.lockWaitMs),
      ('记忆召回', lat.recallMs),
      ('上下文拼装', lat.assembleMs),
      ('媒体准备', lat.mediaPrepMs),
      ('首字延迟', lat.ttftMs),
      ('模型总耗时', lat.llmTotalMs),
      ('工具总耗时', lat.toolsTotalMs),
      ('落盘持久化', lat.persistMs),
    ];
    final maxStageMs = stagePairs.fold<double>(
      1,
      (m, e) => math.max(m, math.max(e.$2.avgMs ?? 0, e.$2.p95Ms ?? 0)),
    );

    return Column(
      key: const Key('diag_llm_panel'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _buildResponsiveTileGrid(tiles, isNarrow),
        const SizedBox(height: 16),
        const _SectionLabel('单轮分段耗时（均值 / P95）'),
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: lat.turnCount == 0
                ? Text('该时段暂无单轮耗时样本', style: TextStyle(fontSize: 12, color: colors.inkQuiet))
                : Column(
                    children: [
                      for (var i = 0; i < stagePairs.length; i++) ...[
                        if (i > 0) const SizedBox(height: 9),
                        _DiagLatencyBarRow(
                          label: stagePairs[i].$1,
                          pair: stagePairs[i].$2,
                          maxMs: maxStageMs,
                        ),
                      ],
                    ],
                  ),
          ),
        ),
        const SizedBox(height: 16),
        const _SectionLabel('按用途拆账'),
        _SurfaceBox(
          child: llm.byPurpose.isEmpty
              ? Padding(
                  padding: const EdgeInsets.all(14),
                  child: Text('暂无模型调用记录', style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
                )
              : Padding(
                  padding: const EdgeInsets.all(12),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      for (var i = 0; i < llm.byPurpose.length; i++) ...[
                        if (i > 0) Divider(height: 12, color: colors.hairline),
                        Wrap(
                          spacing: 10,
                          runSpacing: 4,
                          alignment: WrapAlignment.spaceBetween,
                          crossAxisAlignment: WrapCrossAlignment.center,
                          children: [
                            Text(
                              _diagnosticsPurposeLabel(llm.byPurpose[i].purpose),
                              style: TextStyle(
                                fontSize: 12.5,
                                fontWeight: FontWeight.w600,
                                color: colors.inkDeep,
                              ),
                            ),
                            Text(
                              '${llm.byPurpose[i].calls} 次 · 错 ${llm.byPurpose[i].errors} · 降级 ${llm.byPurpose[i].fallbacks} · 均 ${_fmtMs(llm.byPurpose[i].avgDurationMs)} · ${fmtUsd(llm.byPurpose[i].estimatedCostUsd)}',
                              style: _tabularStyle.copyWith(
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
        if (llm.byProviderModel.isNotEmpty) ...[
          const SizedBox(height: 16),
          const _SectionLabel('按服务商与模型'),
          _SurfaceBox(
            child: Padding(
              padding: const EdgeInsets.all(12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (var i = 0; i < llm.byProviderModel.length; i++) ...[
                    if (i > 0) Divider(height: 12, color: colors.hairline),
                    Wrap(
                      spacing: 10,
                      runSpacing: 4,
                      alignment: WrapAlignment.spaceBetween,
                      children: [
                        Text(
                          '${llm.byProviderModel[i].provider} / ${llm.byProviderModel[i].model}',
                          style: PsyberTheme.monoStyle.copyWith(
                            fontSize: 11.5,
                            color: colors.inkDeep,
                          ),
                        ),
                        Text(
                          '${llm.byProviderModel[i].calls} 次 · 错 ${fmtPct(llm.byProviderModel[i].errorRate)} · 均 ${_fmtMs(llm.byProviderModel[i].avgDurationMs)} · ${fmtUsd(llm.byProviderModel[i].estimatedCostUsd)}',
                          style: _tabularStyle.copyWith(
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
    );
  }

  Widget _buildJobsMemoryToolsTab(
    BuildContext context,
    DiagnosticsSummary summary,
    bool isNarrow,
  ) {
    final colors = context.colors;
    final mem = summary.memory;
    final notif = summary.notifications;
    final mcpServers = summary.connections.mcpServers;

    return Column(
      key: const Key('diag_jobs_panel'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const _SectionLabel('记忆与游标'),
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Wrap(
                  spacing: 14,
                  runSpacing: 6,
                  children: [
                    _DiagInlineStat('活跃卡片', '${mem.activeCardsCount}'),
                    _DiagInlineStat(
                      '向量覆盖',
                      mem.embeddingConfigured
                          ? '${mem.vectorCoveredCount}/${mem.eligibleCardsCount} (${(mem.vectorCoverageRate * 100).toStringAsFixed(1)}%)'
                          : '未配置向量',
                    ),
                    _DiagInlineStat('Frontmatter 异常', '${mem.frontmatterErrorCount}'),
                    _DiagInlineStat('争议卡', '${mem.disputedCardsCount}'),
                  ],
                ),
                Divider(height: 18, color: colors.hairline),
                Wrap(
                  spacing: 12,
                  runSpacing: 6,
                  children: [
                    _DiagInlineStat('日结游标', '${mem.dailyWrapupLag.lagItems} 条 · ${mem.dailyWrapupLag.lagHours.toStringAsFixed(1)}h'),
                    _DiagInlineStat('睡前游标', '${mem.bedtimeLag.lagItems} 条 · ${mem.bedtimeLag.lagHours.toStringAsFixed(1)}h'),
                    _DiagInlineStat('日反思游标', '${mem.reflectDailyLag.lagItems} 条 · ${mem.reflectDailyLag.lagHours.toStringAsFixed(1)}h'),
                    _DiagInlineStat('周反思游标', '${mem.reflectWeeklyLag.lagItems} 条 · ${mem.reflectWeeklyLag.lagHours.toStringAsFixed(1)}h'),
                  ],
                ),
                Divider(height: 18, color: colors.hairline),
                Wrap(
                  spacing: 12,
                  runSpacing: 6,
                  children: [
                    _DiagInlineStat('24h 向量降级', '${mem.downgrades24h.embeddingDegraded}'),
                    _DiagInlineStat('24h 门控异常', '${mem.downgrades24h.decisionErrors}'),
                    _DiagInlineStat('24h 雷达跳过', '${mem.downgrades24h.radarSkips}'),
                    _DiagInlineStat('24h 意外破缓存', '${mem.downgrades24h.unexpectedCacheMisses}'),
                  ],
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 16),
        const _SectionLabel('后台作业'),
        _SurfaceBox(
          child: summary.jobs.isEmpty
              ? Padding(
                  padding: const EdgeInsets.all(14),
                  child: Text('暂无后台作业记录', style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
                )
              : Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    for (var i = 0; i < summary.jobs.length; i++) ...[
                      if (i > 0) Divider(height: 1, color: colors.hairline),
                      Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                        child: Wrap(
                          spacing: 10,
                          runSpacing: 4,
                          alignment: WrapAlignment.spaceBetween,
                          crossAxisAlignment: WrapCrossAlignment.center,
                          children: [
                            Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                _DiagStatusDot(
                                  color: _statusColor(
                                    context,
                                    summary.jobs[i].lastStatus ?? 'ok',
                                  ),
                                ),
                                const SizedBox(width: 8),
                                Text(
                                  _diagnosticsJobLabel(summary.jobs[i].name),
                                  style: TextStyle(
                                    fontSize: 12.5,
                                    fontWeight: FontWeight.w500,
                                    color: colors.inkDeep,
                                  ),
                                ),
                              ],
                            ),
                            Text(
                              '共 ${summary.jobs[i].total} · 成功 ${summary.jobs[i].ok} · 失败 ${summary.jobs[i].failed} · 跳过 ${summary.jobs[i].skipped} · 降级 ${summary.jobs[i].degraded}${summary.jobs[i].consecutiveFailures > 0 ? ' · 连败 ${summary.jobs[i].consecutiveFailures}' : ''} · ${_fmtMs(summary.jobs[i].lastDurationMs)}',
                              style: _tabularStyle.copyWith(
                                fontSize: 11.5,
                                color: summary.jobs[i].consecutiveFailures > 0
                                    ? colors.dangerInk
                                    : colors.inkQuiet,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ],
                ),
        ),
        const SizedBox(height: 16),
        const _SectionLabel('工具、MCP 与上游'),
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (summary.tools.isEmpty && mcpServers.isEmpty && summary.upstream.isEmpty)
                  Text('暂无工具或上游异常记录', style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
                if (summary.tools.isNotEmpty) ...[
                  for (var i = 0; i < summary.tools.length && i < 12; i++) ...[
                    if (i > 0) Divider(height: 10, color: colors.hairline),
                    Wrap(
                      spacing: 8,
                      runSpacing: 2,
                      alignment: WrapAlignment.spaceBetween,
                      children: [
                        Text(
                          summary.tools[i].name,
                          style: PsyberTheme.monoStyle.copyWith(
                            fontSize: 11.5,
                            color: colors.inkDeep,
                          ),
                        ),
                        Text(
                          '${summary.tools[i].total} 次 · 失败 ${(summary.tools[i].failRate * 100).toStringAsFixed(0)}% · 拦截 ${summary.tools[i].blocked} · 均 ${_fmtMs(summary.tools[i].avgDurationMs)}',
                          style: _tabularStyle.copyWith(
                            fontSize: 11.5,
                            color: summary.tools[i].failRate >= 0.3
                                ? colors.dangerInk
                                : colors.inkQuiet,
                          ),
                        ),
                      ],
                    ),
                  ],
                ],
                if (mcpServers.isNotEmpty) ...[
                  if (summary.tools.isNotEmpty) Divider(height: 18, color: colors.hairline),
                  Wrap(
                    spacing: 8,
                    runSpacing: 6,
                    children: [
                      for (final s in mcpServers)
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                          decoration: BoxDecoration(
                            color: colors.mineralCanvas,
                            borderRadius: BorderRadius.circular(7),
                            border: Border.all(color: colors.hairline),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              _DiagStatusDot(
                                color: s.status == 'connected'
                                    ? colors.statusSuccess
                                    : (s.status == 'degraded'
                                        ? colors.dangerInk
                                        : colors.inkFaint),
                              ),
                              const SizedBox(width: 6),
                              Text(
                                '${s.id} · ${s.status}${s.restartCount > 0 ? ' (重启 ${s.restartCount})' : ''}',
                                style: _tabularStyle.copyWith(
                                  fontSize: 11.5,
                                  color: colors.inkDeep,
                                ),
                              ),
                            ],
                          ),
                        ),
                    ],
                  ),
                ],
                if (summary.upstream.isNotEmpty) ...[
                  if (summary.tools.isNotEmpty || mcpServers.isNotEmpty)
                    Divider(height: 18, color: colors.hairline),
                  for (var i = 0; i < summary.upstream.length; i++) ...[
                    if (i > 0) const SizedBox(height: 6),
                    Wrap(
                      spacing: 8,
                      runSpacing: 2,
                      alignment: WrapAlignment.spaceBetween,
                      children: [
                        Text(
                          summary.upstream[i].name,
                          style: PsyberTheme.monoStyle.copyWith(
                            fontSize: 11.5,
                            color: colors.inkDeep,
                          ),
                        ),
                        Text(
                          '共 ${summary.upstream[i].total} · 限流 ${summary.upstream[i].rateLimited} · 错误 ${summary.upstream[i].errors} · 恢复 ${summary.upstream[i].recoveries}',
                          style: _tabularStyle.copyWith(
                            fontSize: 11.5,
                            color: colors.inkQuiet,
                          ),
                        ),
                      ],
                    ),
                  ],
                ],
              ],
            ),
          ),
        ),
        const SizedBox(height: 16),
        const _SectionLabel('离线通知'),
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Wrap(
                  spacing: 14,
                  runSpacing: 6,
                  children: [
                    _DiagInlineStat('总计', '${notif.total}'),
                    _DiagInlineStat('已发送', '${notif.sentCount}'),
                    _DiagInlineStat('失败', '${notif.failedCount}'),
                    _DiagInlineStat('已抑制', '${notif.suppressedCount}'),
                  ],
                ),
                if (notif.failedChannels.isNotEmpty) ...[
                  const SizedBox(height: 10),
                  Text(
                    '失败通道：${notif.failedChannels.map((e) => '${e.label} (${e.count})').join(' · ')}',
                    style: _tabularStyle.copyWith(
                      fontSize: 11.5,
                      color: colors.dangerInk,
                    ),
                  ),
                ],
                if (notif.suppressedReasons.isNotEmpty) ...[
                  const SizedBox(height: 6),
                  Text(
                    '抑制原因：${notif.suppressedReasons.map((e) => '${e.label} (${e.count})').join(' · ')}',
                    style: _tabularStyle.copyWith(
                      fontSize: 11.5,
                      color: colors.inkQuiet,
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildLogsTab(BuildContext context, bool isNarrow) {
    final colors = context.colors;
    final clientEntries = _logSource == _DiagLogSource.client
        ? widget.controller.diagnosticsBuffer.query(
            level: _logLevel,
            q: _searchCtrl.text.trim(),
          )
        : const <ClientLogEntry>[];

    return Column(
      key: const Key('diag_logs_panel'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.all(12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    _DiagPillChip(
                      key: const Key('diag_log_source_server'),
                      label: '服务端日志',
                      selected: _logSource == _DiagLogSource.server,
                      onTap: () {
                        setState(() => _logSource = _DiagLogSource.server);
                        if (!_logsInitialized) {
                          unawaited(_loadServerLogs());
                        }
                      },
                    ),
                    _DiagPillChip(
                      key: const Key('diag_log_source_client'),
                      label: '本端 App',
                      selected: _logSource == _DiagLogSource.client,
                      onTap: () => setState(() => _logSource = _DiagLogSource.client),
                    ),
                    const SizedBox(width: 4),
                    for (final lv in const <(String, String)>[
                      ('warn_error', '告警与错误'),
                      ('all', '全部'),
                      ('error', '仅错误'),
                    ])
                      _DiagPillChip(
                        key: Key('diag_log_level_${lv.$1}'),
                        label: lv.$2,
                        selected: _logLevel == lv.$1,
                        onTap: () {
                          setState(() => _logLevel = lv.$1);
                          if (_logSource == _DiagLogSource.server) {
                            unawaited(_loadServerLogs());
                          }
                        },
                      ),
                  ],
                ),
                const SizedBox(height: 10),
                LayoutBuilder(
                  builder: (context, filterBox) {
                    final moduleDropdown = Container(
                      height: 32,
                      padding: const EdgeInsets.symmetric(horizontal: 10),
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        color: colors.mineralCanvas,
                        borderRadius: BorderRadius.circular(8),
                        border: Border.all(color: colors.hairline),
                      ),
                      child: DropdownButtonHideUnderline(
                        child: DropdownButton<String>(
                          key: const Key('diag_log_module_dropdown'),
                          value: _logModule,
                          isDense: true,
                          style: TextStyle(fontSize: 12, color: colors.inkDeep),
                          dropdownColor: colors.letterSurface,
                          items: [
                            for (final mod in _diagnosticsServerModules)
                              DropdownMenuItem<String>(
                                value: mod,
                                child: Text(mod.isEmpty ? '全部模块' : mod),
                              ),
                          ],
                          onChanged: (val) {
                            setState(() => _logModule = val ?? '');
                            unawaited(_loadServerLogs());
                          },
                        ),
                      ),
                    );

                    final searchField = TextField(
                      key: const Key('diag_log_search_input'),
                      controller: _searchCtrl,
                      style: TextStyle(fontSize: 12, color: colors.inkDeep),
                      decoration: InputDecoration(
                        isDense: true,
                        hintText: '搜索事件 / 摘要 / 错误码',
                        hintStyle: TextStyle(fontSize: 11.5, color: colors.inkFaint),
                        contentPadding: const EdgeInsets.symmetric(
                          horizontal: 10,
                          vertical: 8,
                        ),
                        filled: true,
                        fillColor: colors.mineralCanvas,
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(8),
                          borderSide: BorderSide(color: colors.hairline),
                        ),
                        enabledBorder: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(8),
                          borderSide: BorderSide(color: colors.hairline),
                        ),
                      ),
                      onSubmitted: (_) {
                        if (_logSource == _DiagLogSource.server) {
                          unawaited(_loadServerLogs());
                        } else {
                          setState(() {});
                        }
                      },
                    );

                    final filterButton = OutlinedButton(
                      key: const Key('diag_log_search_btn'),
                      onPressed: () {
                        if (_logSource == _DiagLogSource.server) {
                          unawaited(_loadServerLogs());
                        } else {
                          setState(() {});
                        }
                      },
                      style: OutlinedButton.styleFrom(
                        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
                        minimumSize: const Size(0, 32),
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        side: BorderSide(color: colors.hairline),
                      ),
                      child: const Text('筛选', style: TextStyle(fontSize: 11.5)),
                    );

                    // 桌面设置窗口右侧面板内宽通常在 460~600px 之间，用单行 Row 避免被外层 640px 断点误竖排
                    if (filterBox.maxWidth >= 360) {
                      return Row(
                        children: [
                          if (_logSource == _DiagLogSource.server) ...[
                            moduleDropdown,
                            const SizedBox(width: 8),
                          ],
                          Expanded(child: searchField),
                          const SizedBox(width: 8),
                          filterButton,
                        ],
                      );
                    }

                    return Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        if (_logSource == _DiagLogSource.server) moduleDropdown,
                        SizedBox(width: double.infinity, child: searchField),
                        filterButton,
                      ],
                    );
                  },
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 12),
        if (_logSource == _DiagLogSource.server) ...[
          if (_loadingLogs)
            const Padding(
              padding: EdgeInsets.all(24),
              child: Center(
                child: SizedBox(
                  width: 18,
                  height: 18,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
              ),
            )
          else if (_logsError != null)
            _SurfaceBox(
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Text(_logsError!, style: TextStyle(fontSize: 12, color: colors.dangerInk)),
              ),
            )
          else if (_serverLogs.isEmpty)
            _SurfaceBox(
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 28, horizontal: 16),
                child: Center(
                  child: Text('暂无匹配的服务端日志', style: TextStyle(fontSize: 12.5, color: colors.inkQuiet)),
                ),
              ),
            )
          else
            _SurfaceBox(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (var i = 0; i < _serverLogs.length; i++) ...[
                    if (i > 0) Divider(height: 1, color: colors.hairline),
                    _DiagLogRow(
                      ts: _serverLogs[i].ts,
                      level: _serverLogs[i].level,
                      tag: _serverLogs[i].module,
                      event: _serverLogs[i].event,
                      msg: _serverLogs[i].msg,
                      code: _serverLogs[i].code,
                      durationMs: _serverLogs[i].durationMs,
                      statusColor: _statusColor(context, _serverLogs[i].level),
                    ),
                  ],
                ],
              ),
            ),
          if (_logsHasMore &&
              (_logsNextCursor != null || _logsNextBeforeTs != null)) ...[
            const SizedBox(height: 10),
            Center(
              child: OutlinedButton(
                key: const Key('diag_logs_load_more'),
                onPressed: _loadingMoreLogs
                    ? null
                    : () => unawaited(_loadServerLogs(append: true)),
                style: OutlinedButton.styleFrom(
                  side: BorderSide(color: colors.hairline),
                ),
                child: Text(
                  _loadingMoreLogs ? '加载中…' : '加载更多',
                  style: const TextStyle(fontSize: 12),
                ),
              ),
            ),
          ],
        ] else ...[
          if (clientEntries.isEmpty)
            _SurfaceBox(
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 28, horizontal: 16),
                child: Center(
                  child: Text('暂无匹配的本端日志', style: TextStyle(fontSize: 12.5, color: colors.inkQuiet)),
                ),
              ),
            )
          else
            _SurfaceBox(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (var i = 0; i < clientEntries.length; i++) ...[
                    if (i > 0) Divider(height: 1, color: colors.hairline),
                    _DiagLogRow(
                      ts: clientEntries[i].ts,
                      level: clientEntries[i].level,
                      tag: clientEntries[i].category,
                      event: clientEntries[i].event,
                      msg: clientEntries[i].msg,
                      code: clientEntries[i].statusCode != null
                          ? 'HTTP ${clientEntries[i].statusCode}'
                          : null,
                      durationMs: clientEntries[i].durationMs,
                      statusColor: _statusColor(context, clientEntries[i].level),
                    ),
                  ],
                ],
              ),
            ),
        ],
        const SizedBox(height: 16),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          alignment: WrapAlignment.end,
          children: [
            if (_logSource == _DiagLogSource.client)
              OutlinedButton(
                key: const Key('diag_clear_client_btn'),
                onPressed: () => unawaited(_clearClientLogs()),
                style: OutlinedButton.styleFrom(
                  side: BorderSide(color: colors.hairline),
                ),
                child: Text(
                  '清空本端日志',
                  style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                ),
              ),
            OutlinedButton.icon(
              key: const Key('diag_clear_btn'),
              onPressed: () => unawaited(_showClearDialog()),
              icon: Icon(PhosphorIconsLight.trash, size: 14, color: colors.dangerInk),
              label: Text(
                '清空统计与日志',
                style: TextStyle(fontSize: 12, color: colors.dangerInk),
              ),
              style: OutlinedButton.styleFrom(
                side: BorderSide(color: colors.dangerInk.withValues(alpha: 0.4)),
              ),
            ),
          ],
        ),
      ],
    );
  }

  Widget _buildResponsiveTileGrid(List<Widget> tiles, bool isNarrow) {
    if (isNarrow) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          for (var i = 0; i < tiles.length; i++) ...[
            if (i > 0) const SizedBox(height: 8),
            tiles[i],
          ],
        ],
      );
    }
    return Column(
      children: [
        for (var i = 0; i < tiles.length; i += 2) ...[
          if (i > 0) const SizedBox(height: 8),
          Row(
            children: [
              Expanded(child: tiles[i]),
              const SizedBox(width: 8),
              Expanded(
                child: i + 1 < tiles.length ? tiles[i + 1] : const SizedBox.shrink(),
              ),
            ],
          ),
        ],
      ],
    );
  }
}

class _DiagStatusDot extends StatelessWidget {
  const _DiagStatusDot({required this.color});
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 8,
      height: 8,
      decoration: BoxDecoration(color: color, shape: BoxShape.circle),
    );
  }
}

class _DiagPillChip extends StatelessWidget {
  const _DiagPillChip({
    super.key,
    required this.label,
    required this.selected,
    this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return InkWell(
      borderRadius: BorderRadius.circular(7),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
        decoration: BoxDecoration(
          color: selected ? colors.accentSoft : colors.mineralCanvas,
          borderRadius: BorderRadius.circular(7),
          border: Border.all(
            color: selected ? colors.accentBorder : colors.hairline,
          ),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 11.5,
            fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
            color: selected ? colors.inkDeep : colors.inkQuiet,
          ),
        ),
      ),
    );
  }
}

class _DiagMetricCard extends StatelessWidget {
  const _DiagMetricCard({required this.title, required this.rows});

  final String title;
  final List<(String, String)> rows;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return _SurfaceBox(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              title,
              style: TextStyle(
                fontSize: 12.5,
                fontWeight: FontWeight.w600,
                color: colors.inkDeep,
              ),
            ),
            const SizedBox(height: 8),
            for (var i = 0; i < rows.length; i++) ...[
              if (i > 0) Divider(height: 10, color: colors.hairline),
              Row(
                children: [
                  Expanded(
                    child: Text(
                      rows[i].$1,
                      style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Flexible(
                    child: Text(
                      rows[i].$2,
                      textAlign: TextAlign.right,
                      style: _tabularStyle.copyWith(
                        fontSize: 11.5,
                        color: colors.inkDeep,
                      ),
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _DiagStatTile extends StatelessWidget {
  const _DiagStatTile({
    required this.label,
    required this.value,
    required this.sub,
  });

  final String label;
  final String value;
  final String sub;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(label, style: TextStyle(fontSize: 11, color: colors.inkQuiet)),
          const SizedBox(height: 4),
          Text(
            value,
            style: PsyberTheme.monoStyle.copyWith(
              fontSize: 15,
              fontWeight: FontWeight.w600,
              color: colors.inkDeep,
              fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
            ),
          ),
          const SizedBox(height: 2),
          Text(
            sub,
            style: _tabularStyle.copyWith(fontSize: 11, color: colors.inkQuiet),
          ),
        ],
      ),
    );
  }
}

class _DiagInlineStat extends StatelessWidget {
  const _DiagInlineStat(this.label, this.value);
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Text('$label ', style: TextStyle(fontSize: 11.5, color: colors.inkQuiet)),
        Text(
          value,
          style: _tabularStyle.copyWith(
            fontSize: 12,
            fontWeight: FontWeight.w600,
            color: colors.inkDeep,
          ),
        ),
      ],
    );
  }
}

class _DiagLatencyBarRow extends StatelessWidget {
  const _DiagLatencyBarRow({
    required this.label,
    required this.pair,
    required this.maxMs,
  });

  final String label;
  final DiagnosticsLatencyPair pair;
  final double maxMs;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final avgFrac = ((pair.avgMs ?? 0) / maxMs).clamp(0.0, 1.0);
    final p95Frac = ((pair.p95Ms ?? 0) / maxMs).clamp(0.0, 1.0);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: Text(label, style: TextStyle(fontSize: 12, color: colors.inkDeep)),
            ),
            Text(
              '${_fmtMs(pair.avgMs)} / ${_fmtMs(pair.p95Ms)}',
              style: _tabularStyle.copyWith(fontSize: 11.5, color: colors.inkQuiet),
            ),
          ],
        ),
        const SizedBox(height: 4),
        LayoutBuilder(
          builder: (context, box) {
            final w = box.maxWidth;
            return Stack(
              children: [
                Container(
                  height: 6,
                  width: w,
                  decoration: BoxDecoration(
                    color: colors.celadonWash,
                    borderRadius: BorderRadius.circular(3),
                  ),
                ),
                Container(
                  height: 6,
                  width: w * p95Frac,
                  decoration: BoxDecoration(
                    color: colors.accentBorder,
                    borderRadius: BorderRadius.circular(3),
                  ),
                ),
                Container(
                  height: 6,
                  width: w * avgFrac,
                  decoration: BoxDecoration(
                    color: colors.accent,
                    borderRadius: BorderRadius.circular(3),
                  ),
                ),
              ],
            );
          },
        ),
      ],
    );
  }
}

class _DiagLogRow extends StatelessWidget {
  const _DiagLogRow({
    required this.ts,
    required this.level,
    required this.tag,
    required this.event,
    required this.msg,
    this.code,
    this.durationMs,
    required this.statusColor,
  });

  final int ts;
  final String level;
  final String tag;
  final String event;
  final String msg;
  final String? code;
  final int? durationMs;
  final Color statusColor;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Wrap(
            spacing: 8,
            runSpacing: 3,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              _DiagStatusDot(color: statusColor),
              Text(
                _fmtDiagTimestamp(ts),
                style: PsyberTheme.monoStyle.copyWith(
                  fontSize: 10.5,
                  color: colors.inkFaint,
                  fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
                ),
              ),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                decoration: BoxDecoration(
                  color: colors.celadonWash,
                  borderRadius: BorderRadius.circular(4),
                ),
                child: Text(
                  tag,
                  style: PsyberTheme.monoStyle.copyWith(
                    fontSize: 10,
                    color: colors.inkQuiet,
                  ),
                ),
              ),
              Text(
                event,
                style: PsyberTheme.monoStyle.copyWith(
                  fontSize: 11,
                  fontWeight: FontWeight.w500,
                  color: colors.inkDeep,
                ),
              ),
              if (code != null && code!.isNotEmpty)
                Text(
                  code!,
                  style: PsyberTheme.monoStyle.copyWith(
                    fontSize: 10.5,
                    color: statusColor,
                  ),
                ),
              if (durationMs != null)
                Text(
                  _fmtMs(durationMs),
                  style: _tabularStyle.copyWith(
                    fontSize: 10.5,
                    color: colors.inkFaint,
                  ),
                ),
            ],
          ),
          if (msg.isNotEmpty) ...[
            const SizedBox(height: 4),
            Text(
              msg,
              style: TextStyle(fontSize: 12, color: colors.inkDeep),
            ),
          ],
        ],
      ),
    );
  }
}
