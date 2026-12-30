part of '../settings_panel.dart';

/// 关于与数据页：版本号、配置文件与记忆目录路径（一键复制）、模型元数据目录同步状态。
class _AboutDataSection extends StatefulWidget {
  const _AboutDataSection({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_AboutDataSection> createState() => _AboutDataSectionState();
}

class _AboutDataSectionState extends State<_AboutDataSection> {
  String? _copiedHint;
  bool _syncing = false;
  String? _syncMsg;

  Future<void> _copyPath(String label, String? path) async {
    if (path == null || path.isEmpty) return;
    await Clipboard.setData(ClipboardData(text: path));
    if (!mounted) return;
    setState(() => _copiedHint = '已复制$label路径');
  }

  Future<void> _syncNow() async {
    if (_syncing) return;
    setState(() {
      _syncing = true;
      _syncMsg = null;
    });
    try {
      final res = await widget.controller.syncModelCatalog();
      if (!mounted || res == null) return;
      setState(() {
        _syncing = false;
        _syncMsg = res.ok ? '同步成功：共 ${res.count} 个模型' : (res.error ?? '同步失败');
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _syncing = false;
        _syncMsg = '同步失败，请稍后重试';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final info = widget.snap?.systemInfo;

    Widget rowItem({
      required String label,
      required String value,
      bool mono = false,
      Widget? trailing,
    }) {
      return Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        child: Row(
          children: [
            Text(label, style: TextStyle(fontSize: 13.5, color: colors.inkDeep)),
            const SizedBox(width: 14),
            Expanded(
              child: Text(
                value,
                textAlign: TextAlign.right,
                style: (mono ? PsyberTheme.monoStyle : const TextStyle()).copyWith(
                  fontSize: mono ? 12 : 13,
                  color: colors.inkQuiet,
                ),
                overflow: TextOverflow.ellipsis,
              ),
            ),
            if (trailing != null) ...[
              const SizedBox(width: 8),
              trailing,
            ],
          ],
        ),
      );
    }

    return ListView(
      key: const Key('about_data_section'),
      padding: const EdgeInsets.all(20),
      children: [
        _SurfaceBox(
          child: Column(
            children: [
              rowItem(label: '版本', value: info?.version ?? '0.1.0', mono: true),
              Divider(height: 1, color: colors.hairline),
              rowItem(
                label: '配置文件',
                value: info?.configPath ?? '未返回',
                mono: true,
                trailing: info?.configPath != null
                    ? IconButton(
                        icon: Icon(PhosphorIconsLight.copy, size: 15, color: colors.inkQuiet),
                        tooltip: '复制路径',
                        constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                        padding: EdgeInsets.zero,
                        onPressed: () => unawaited(_copyPath('配置文件', info!.configPath)),
                      )
                    : null,
              ),
              Divider(height: 1, color: colors.hairline),
              rowItem(
                label: '记忆与存储位置',
                value: info?.memoryDir ?? info?.dataDir ?? '未返回',
                mono: true,
                trailing: (info?.memoryDir ?? info?.dataDir) != null
                    ? IconButton(
                        icon: Icon(PhosphorIconsLight.copy, size: 15, color: colors.inkQuiet),
                        tooltip: '复制路径',
                        constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                        padding: EdgeInsets.zero,
                        onPressed: () => unawaited(_copyPath('存储位置', info?.memoryDir ?? info?.dataDir)),
                      )
                    : null,
              ),
              Divider(height: 1, color: colors.hairline),
              rowItem(
                label: '模型能力目录',
                value: '${info?.catalogModelCount ?? 0} 个模型 · ${_formatEpochTime(info?.catalogUpdatedAt)}',
                trailing: OutlinedButton(
                  onPressed: _syncing ? null : () => unawaited(_syncNow()),
                  style: OutlinedButton.styleFrom(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                    minimumSize: Size.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                  child: Text(_syncing ? '同步中…' : '同步', style: const TextStyle(fontSize: 11.5)),
                ),
              ),
            ],
          ),
        ),
        if (_copiedHint != null) ...[
          const SizedBox(height: 10),
          Text(_copiedHint!, style: TextStyle(fontSize: 12, color: colors.statusSuccess)),
        ],
        if (_syncMsg != null) ...[
          const SizedBox(height: 8),
          Text(_syncMsg!, style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
        ],
        const SizedBox(height: 20),
        const _SectionLabel('媒体缓存与自动清理'),
        _MediaCleanupCard(controller: widget.controller, snap: widget.snap),
        const SizedBox(height: 20),
        const _SectionLabel('云端加密备份与导入导出'),
        CloudBackupCard(controller: widget.controller, snap: widget.snap),
      ],
    );
  }
}

/// 引用感知的媒体缓存清理设置：保护记忆、收藏、书桌、抽屉与架子引用，仅清理超期未引用磁盘文件。
class _MediaCleanupCard extends StatefulWidget {
  const _MediaCleanupCard({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_MediaCleanupCard> createState() => _MediaCleanupCardState();
}

class _MediaCleanupCardState extends State<_MediaCleanupCard> {
  static const List<int> _chatDaysPresets = <int>[7, 14, 30, 90, 0];
  static const List<int> _transientHoursPresets = <int>[12, 24, 48, 72, 0];

  final TextEditingController _customDaysCtrl = TextEditingController();

  bool _enabled = true;
  int _chatMediaTtlDays = 30;
  int _transientTtlHours = 24;
  bool _saving = false;
  String? _feedback;
  String? _error;

  @override
  void initState() {
    super.initState();
    _syncFromSnap(widget.snap);
  }

  @override
  void didUpdateWidget(covariant _MediaCleanupCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!_saving && oldWidget.snap?.mediaCleanup != widget.snap?.mediaCleanup) {
      _syncFromSnap(widget.snap);
    }
  }

  @override
  void dispose() {
    _customDaysCtrl.dispose();
    super.dispose();
  }

  void _syncFromSnap(SettingsSnapshot? snap) {
    final cfg = snap?.mediaCleanup ?? const MediaCleanupSettings();
    _enabled = cfg.enabled;
    _chatMediaTtlDays = cfg.chatMediaTtlDays;
    _transientTtlHours = cfg.transientTtlHours;
    _customDaysCtrl.text = '$_chatMediaTtlDays';
  }

  Future<void> _savePatch(Map<String, dynamic> patch) async {
    if (_saving) return;
    final prevEnabled = _enabled;
    final prevChatDays = _chatMediaTtlDays;
    final prevTransientHours = _transientTtlHours;
    setState(() {
      if (patch.containsKey('enabled')) {
        _enabled = patch['enabled'] as bool;
      }
      if (patch.containsKey('chatMediaTtlDays')) {
        _chatMediaTtlDays = patch['chatMediaTtlDays'] as int;
        _customDaysCtrl.text = '$_chatMediaTtlDays';
      }
      if (patch.containsKey('transientTtlHours')) {
        _transientTtlHours = patch['transientTtlHours'] as int;
      }
      _saving = true;
      _feedback = null;
      _error = null;
    });
    try {
      final updated = await widget.controller.patchSettings(<String, dynamic>{
        'mediaCleanup': patch,
      });
      if (!mounted) return;
      setState(() {
        _saving = false;
        if (updated != null) {
          _syncFromSnap(updated);
        }
        _feedback = '已保存';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _enabled = prevEnabled;
        _chatMediaTtlDays = prevChatDays;
        _transientTtlHours = prevTransientHours;
        _customDaysCtrl.text = '$prevChatDays';
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _enabled = prevEnabled;
        _chatMediaTtlDays = prevChatDays;
        _transientTtlHours = prevTransientHours;
        _customDaysCtrl.text = '$prevChatDays';
        _error = '保存失败，请稍后重试';
      });
    }
  }

  Future<void> _applyCustomChatDays() async {
    final parsed = int.tryParse(_customDaysCtrl.text.trim());
    if (parsed == null || parsed < 0 || parsed > 3650) {
      setState(() {
        _feedback = null;
        _error = '请输入 0–3650 之间的整数天数（0 表示永不清理）';
      });
      return;
    }
    if (parsed == _chatMediaTtlDays) {
      setState(() {
        _error = null;
        _feedback = '当前已是该设置';
      });
      return;
    }
    await _savePatch(<String, dynamic>{'chatMediaTtlDays': parsed});
  }

  Widget _buildOptionChip({
    required BuildContext context,
    required Key key,
    required String label,
    required bool selected,
    required VoidCallback? onTap,
  }) {
    final colors = context.colors;
    return InkWell(
      key: key,
      onTap: onTap,
      borderRadius: BorderRadius.circular(8),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        decoration: BoxDecoration(
          color: selected ? colors.accent : colors.mineralCanvas,
          borderRadius: BorderRadius.circular(8),
          border: Border.all(
            color: selected ? colors.accent : colors.hairline,
          ),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 12,
            fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
            color: selected ? colors.onAccent : colors.inkDeep,
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return _SurfaceBox(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _QuietSwitchTile(
            key: const Key('media_cleanup_enabled_switch'),
            title: '自动清理过期未引用媒体',
            subtitle: '每日睡后自动扫描；仅清理超期且未被引用的磁盘文件，文字摘要与记忆始终保留',
            value: _enabled,
            onChanged: (next) {
              if (_saving) return;
              unawaited(_savePatch(<String, dynamic>{'enabled': next}));
            },
          ),
          if (_enabled) ...[
            Divider(height: 1, color: colors.hairline),
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          '聊天与创作媒体保留',
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w500,
                            color: colors.inkDeep,
                          ),
                        ),
                      ),
                      Text(
                        _chatMediaTtlDays == 0 ? '永不清理' : '$_chatMediaTtlDays 天',
                        key: const Key('media_cleanup_chat_days_value'),
                        style: PsyberTheme.monoStyle.copyWith(
                          fontSize: 12,
                          color: colors.accent,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 3),
                  Text(
                    '包含聊天图片、语音、视频与生图原件；被记忆、书桌、抽屉、收藏或架子引用的文件永久保留。',
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                  const SizedBox(height: 10),
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    children: _chatDaysPresets.map((days) {
                      final label = days == 0 ? '永不清理' : '$days 天';
                      return _buildOptionChip(
                        context: context,
                        key: Key('media_cleanup_chat_days_$days'),
                        label: label,
                        selected: _chatMediaTtlDays == days,
                        onTap: _saving
                            ? null
                            : () => unawaited(
                                  _savePatch(<String, dynamic>{'chatMediaTtlDays': days}),
                                ),
                      );
                    }).toList(growable: false),
                  ),
                  const SizedBox(height: 10),
                  Row(
                    children: [
                      Text(
                        '自定义天数',
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                      const SizedBox(width: 8),
                      SizedBox(
                        width: 78,
                        child: TextField(
                          key: const Key('media_cleanup_chat_days_input'),
                          controller: _customDaysCtrl,
                          enabled: !_saving,
                          keyboardType: TextInputType.number,
                          inputFormatters: <TextInputFormatter>[
                            FilteringTextInputFormatter.digitsOnly,
                          ],
                          style: PsyberTheme.monoStyle.copyWith(
                            fontSize: 12,
                            color: colors.inkDeep,
                          ),
                          decoration: InputDecoration(
                            isDense: true,
                            hintText: '0–3650',
                            contentPadding: const EdgeInsets.symmetric(
                              horizontal: 8,
                              vertical: 7,
                            ),
                            border: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(8),
                              borderSide: BorderSide(color: colors.hairline),
                            ),
                            enabledBorder: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(8),
                              borderSide: BorderSide(color: colors.hairline),
                            ),
                          ),
                          onSubmitted: (_) => unawaited(_applyCustomChatDays()),
                        ),
                      ),
                      const SizedBox(width: 6),
                      Text(
                        '天（0 为永不清理）',
                        style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                      ),
                      const Spacer(),
                      OutlinedButton(
                        key: const Key('media_cleanup_chat_days_apply'),
                        onPressed: _saving ? null : () => unawaited(_applyCustomChatDays()),
                        style: OutlinedButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        child: const Text('应用', style: TextStyle(fontSize: 11.5)),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            Divider(height: 1, color: colors.hairline),
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          '伴看帧与瞬态音频保留',
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w500,
                            color: colors.inkDeep,
                          ),
                        ),
                      ),
                      Text(
                        _transientTtlHours == 0 ? '永不清理' : '$_transientTtlHours 小时',
                        key: const Key('media_cleanup_transient_hours_value'),
                        style: PsyberTheme.monoStyle.copyWith(
                          fontSize: 12,
                          color: colors.accent,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 3),
                  Text(
                    '放映伴看画面帧与系统伴音切片等临时媒体；到期后自动释放空间。',
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                  const SizedBox(height: 10),
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    children: _transientHoursPresets.map((hours) {
                      final label = hours == 0 ? '永不清理' : '$hours 小时';
                      return _buildOptionChip(
                        context: context,
                        key: Key('media_cleanup_transient_hours_$hours'),
                        label: label,
                        selected: _transientTtlHours == hours,
                        onTap: _saving
                            ? null
                            : () => unawaited(
                                  _savePatch(<String, dynamic>{'transientTtlHours': hours}),
                                ),
                      );
                    }).toList(growable: false),
                  ),
                ],
              ),
            ),
          ],
          if (_feedback != null || _error != null) ...[
            Divider(height: 1, color: colors.hairline),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
              child: Text(
                _error ?? _feedback!,
                key: const Key('media_cleanup_status_text'),
                style: TextStyle(
                  fontSize: 12,
                  color: _error != null ? colors.dangerInk : colors.statusSuccess,
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// 已配对设备端展示的「配对新设备」二维码弹窗（5 分钟一次性配对码 + 候选局域网地址）。
class _PairNewDeviceQrDialog extends StatefulWidget {
  const _PairNewDeviceQrDialog({required this.controller});

  final AppController controller;

  @override
  State<_PairNewDeviceQrDialog> createState() => _PairNewDeviceQrDialogState();
}

class _PairNewDeviceQrDialogState extends State<_PairNewDeviceQrDialog> {
  IssuedPairCodeView? _issued;
  bool _loading = true;
  String? _error;
  String? _copiedHint;
  Timer? _countdownTimer;

  @override
  void initState() {
    super.initState();
    unawaited(_issue());
  }

  @override
  void dispose() {
    _countdownTimer?.cancel();
    super.dispose();
  }

  Future<void> _issue() async {
    _countdownTimer?.cancel();
    setState(() {
      _loading = true;
      _error = null;
      _copiedHint = null;
    });
    try {
      final res = await widget.controller.issueNewDevicePairCode();
      if (!mounted) return;
      if (res == null) {
        setState(() {
          _loading = false;
          _error = '当前未连接到服务端';
        });
        return;
      }
      setState(() {
        _issued = res;
        _loading = false;
      });
      _countdownTimer = Timer.periodic(const Duration(seconds: 1), (_) {
        if (mounted) setState(() {});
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
        _error = '生成配对二维码失败，请确认服务端在线';
      });
    }
  }

  String _formatRemaining(int expiresAtMs) {
    final diffSec =
        ((expiresAtMs - DateTime.now().millisecondsSinceEpoch) / 1000).ceil();
    if (diffSec <= 0) return '已过期，请重新生成';
    final min = diffSec ~/ 60;
    final sec = diffSec % 60;
    return '剩余 ${min.toString().padLeft(2, '0')}:${sec.toString().padLeft(2, '0')}';
  }

  Future<void> _copy(String label, String value) async {
    await Clipboard.setData(ClipboardData(text: value));
    if (!mounted) return;
    setState(() => _copiedHint = '已复制$label');
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final issued = _issued;

    return Dialog(
      key: const Key('pair_new_device_qr_dialog'),
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 380),
        child: Padding(
          padding: const EdgeInsets.all(20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Text(
                    '扫码配对新设备',
                    style: PsyberTheme.editorialSerif.copyWith(
                      fontSize: 16.5,
                      fontWeight: FontWeight.w500,
                      color: colors.inkDeep,
                    ),
                  ),
                  const Spacer(),
                  IconButton(
                    icon: const Icon(PhosphorIconsLight.x, size: 17),
                    constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                    padding: EdgeInsets.zero,
                    onPressed: () => Navigator.of(context).pop(),
                  ),
                ],
              ),
              const SizedBox(height: 4),
              Text(
                '用手机端 Psyber 扫描二维码即可自动填入地址并完成一次性绑定，二维码不含长期密钥。',
                style: TextStyle(fontSize: 12, color: colors.inkQuiet, height: 1.45),
              ),
              const SizedBox(height: 14),
              if (_loading)
                const Padding(
                  padding: EdgeInsets.symmetric(vertical: 48),
                  child: Center(
                    child: SizedBox(
                      width: 22,
                      height: 22,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                  ),
                )
              else if (_error != null)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 20),
                  child: Text(
                    _error!,
                    style: TextStyle(fontSize: 12.5, color: colors.dangerInk),
                  ),
                )
              else if (issued != null) ...[
                Center(
                  child: QrCodeView(
                    key: const Key('pair_qr_code_view'),
                    data: issued.qrPayload,
                    size: 196,
                  ),
                ),
                const SizedBox(height: 12),
                Center(
                  child: Text(
                    issued.code,
                    key: const Key('pair_qr_code_text'),
                    style: PsyberTheme.monoStyle.copyWith(
                      fontSize: 20,
                      fontWeight: FontWeight.w700,
                      letterSpacing: 2.2,
                      color: colors.inkDeep,
                    ),
                  ),
                ),
                const SizedBox(height: 4),
                Center(
                  child: Text(
                    _formatRemaining(issued.expiresAt),
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                ),
                if (issued.urls.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  Text(
                    '候选地址：${issued.urls.join(' · ')}',
                    textAlign: TextAlign.center,
                    style: PsyberTheme.monoStyle.copyWith(
                      fontSize: 11,
                      color: colors.inkQuiet,
                    ),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
                if (_copiedHint != null) ...[
                  const SizedBox(height: 6),
                  Center(
                    child: Text(
                      _copiedHint!,
                      style: TextStyle(fontSize: 11.5, color: colors.statusSuccess),
                    ),
                  ),
                ],
                const SizedBox(height: 14),
                Row(
                  children: [
                    Expanded(
                      child: OutlinedButton(
                        onPressed: () => unawaited(_copy('配对码', issued.code)),
                        child: const Text('复制配对码', style: TextStyle(fontSize: 12)),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: OutlinedButton(
                        onPressed: () => unawaited(_copy('二维码内容', issued.qrPayload)),
                        child: const Text('复制二维码内容', style: TextStyle(fontSize: 12)),
                      ),
                    ),
                  ],
                ),
              ],
              const SizedBox(height: 10),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton.icon(
                    onPressed: _loading ? null : () => unawaited(_issue()),
                    icon: const Icon(PhosphorIconsLight.arrowClockwise, size: 15),
                    label: const Text('重新生成', style: TextStyle(fontSize: 12.5)),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Mem-mcp（对外记忆 MCP 服务 / 出差互斥模式）开关与基础配置卡片。
class _MemoryMcpCard extends StatefulWidget {
  const _MemoryMcpCard({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_MemoryMcpCard> createState() => _MemoryMcpCardState();
}

class _MemoryMcpCardState extends State<_MemoryMcpCard> {
  bool _busy = false;
  bool _advancedExpanded = false;
  String? _error;
  String? _feedback;

  Future<void> _patchMemoryMcp(Map<String, dynamic> patch) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
      _feedback = null;
    });
    try {
      await widget.controller.patchSettings({'memoryMcp': patch});
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() => _error = e.message);
    } catch (_) {
      if (!mounted) return;
      setState(() => _error = '更新 Mem-mcp 设置失败，请检查网络连接');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _copyEndpoint(String endpoint) async {
    await Clipboard.setData(ClipboardData(text: endpoint));
    if (!mounted) return;
    setState(() {
      _error = null;
      _feedback = '已复制 MCP 端点地址';
    });
  }

  Widget _buildModeChip({
    required Key key,
    required String label,
    required bool selected,
    required VoidCallback? onTap,
  }) {
    final colors = context.colors;
    return Expanded(
      child: InkWell(
        key: key,
        onTap: onTap,
        borderRadius: BorderRadius.circular(8),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: selected ? colors.accentSoft : colors.mineralCanvas,
            borderRadius: BorderRadius.circular(8),
            border: Border.all(
              color: selected ? colors.accentBorder : colors.hairline,
            ),
          ),
          child: Text(
            label,
            style: TextStyle(
              fontSize: 12.5,
              fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
              color: selected ? colors.inkDeep : colors.inkQuiet,
            ),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final cfg = widget.snap?.memoryMcp ?? const MemoryMcpSettings();
    final rawBase = widget.controller.profileNotifier.value?.baseUrl.trim() ?? '';
    final cleanBase = rawBase.endsWith('/')
        ? rawBase.substring(0, rawBase.length - 1)
        : rawBase;
    final endpoint = cleanBase.isNotEmpty ? '$cleanBase/mcp' : '/mcp';

    return _SurfaceBox(
      child: Column(
        key: const Key('memory_mcp_settings_card'),
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _QuietSwitchTile(
            key: const Key('memory_mcp_enabled_switch'),
            title: '开启 Mem-mcp（出差互斥模式）',
            subtitle: '向外部 MCP 客户端开放记忆接口（/mcp）；开启期间暂停本机主动唤醒与聊天写入，关闭后自动重建索引恢复对话',
            value: cfg.enabled,
            onChanged: (v) {
              if (_busy) return;
              unawaited(_patchMemoryMcp({'enabled': v}));
            },
          ),
          Divider(height: 1, color: colors.hairline),
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  children: [
                    Text(
                      '访问权限',
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight: FontWeight.w500,
                        color: colors.inkDeep,
                      ),
                    ),
                    const Spacer(),
                    Text(
                      cfg.enabled ? '服务运行中' : '未启用',
                      style: TextStyle(
                        fontSize: 11.5,
                        color: cfg.enabled ? colors.statusSuccess : colors.inkQuiet,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                Row(
                  children: [
                    _buildModeChip(
                      key: const Key('memory_mcp_mode_read_only'),
                      label: '只读（推荐）',
                      selected: !cfg.isReadWrite,
                      onTap: _busy || !cfg.isReadWrite
                          ? null
                          : () => unawaited(_patchMemoryMcp({'accessMode': 'read_only'})),
                    ),
                    const SizedBox(width: 8),
                    _buildModeChip(
                      key: const Key('memory_mcp_mode_read_write'),
                      label: '读写',
                      selected: cfg.isReadWrite,
                      onTap: _busy || cfg.isReadWrite
                          ? null
                          : () => unawaited(_patchMemoryMcp({'accessMode': 'read_write'})),
                    ),
                  ],
                ),
                const SizedBox(height: 10),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                  decoration: BoxDecoration(
                    color: colors.mineralCanvas,
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(color: colors.hairline),
                  ),
                  child: Row(
                    children: [
                      Icon(PhosphorIconsLight.link, size: 14, color: colors.inkQuiet),
                      const SizedBox(width: 7),
                      Expanded(
                        child: Text(
                          endpoint,
                          key: const Key('memory_mcp_endpoint_text'),
                          style: PsyberTheme.monoStyle.copyWith(
                            fontSize: 11.5,
                            color: colors.inkDeep,
                          ),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (cfg.tokens.isNotEmpty) ...[
                        const SizedBox(width: 6),
                        Text(
                          '${cfg.tokens.length} 个令牌',
                          style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                        ),
                      ],
                      const SizedBox(width: 4),
                      IconButton(
                        key: const Key('memory_mcp_copy_endpoint_button'),
                        icon: Icon(PhosphorIconsLight.copy, size: 14, color: colors.inkQuiet),
                        tooltip: '复制端点地址',
                        constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                        padding: EdgeInsets.zero,
                        onPressed: () => unawaited(_copyEndpoint(endpoint)),
                      ),
                    ],
                  ),
                ),
                if (_error != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    _error!,
                    key: const Key('memory_mcp_error_text'),
                    style: TextStyle(fontSize: 12, color: colors.dangerInk),
                  ),
                ],
                if (_feedback != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    _feedback!,
                    style: TextStyle(fontSize: 12, color: colors.statusSuccess),
                  ),
                ],
              ],
            ),
          ),
          Divider(height: 1, color: colors.hairline),
          InkWell(
            key: const Key('memory_mcp_advanced_toggle'),
            onTap: () => setState(() => _advancedExpanded = !_advancedExpanded),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      '安全与高级选项',
                      style: TextStyle(fontSize: 12.5, color: colors.inkQuiet),
                    ),
                  ),
                  Icon(
                    _advancedExpanded ? Icons.expand_less : Icons.expand_more,
                    size: 18,
                    color: colors.inkQuiet,
                  ),
                ],
              ),
            ),
          ),
          if (_advancedExpanded) ...[
            Divider(height: 1, color: colors.hairline),
            _QuietSwitchTile(
              key: const Key('memory_mcp_allow_remote_switch'),
              title: '允许局域网 / 远程接入',
              subtitle: '关闭时仅允许本机回环地址（127.0.0.1）访问 /mcp',
              value: cfg.allowRemote,
              onChanged: (v) {
                if (_busy) return;
                unawaited(_patchMemoryMcp({'allowRemote': v}));
              },
            ),
            Divider(height: 1, color: colors.hairline),
            _QuietSwitchTile(
              key: const Key('memory_mcp_protect_core_switch'),
              title: '保护 core/ 核心文件',
              subtitle: '读写模式下仍禁止外部客户端直接修改核心人格与锚点文件',
              value: cfg.protectCoreFiles,
              onChanged: (v) {
                if (_busy) return;
                unawaited(_patchMemoryMcp({'protectCoreFiles': v}));
              },
            ),
            Divider(height: 1, color: colors.hairline),
            _QuietSwitchTile(
              key: const Key('memory_mcp_replay_tools_switch'),
              title: '启用历史记忆搬家工具',
              subtitle: '向外部客户端暴露历史迁移专用工具（日常使用建议关闭）',
              value: cfg.replayToolsEnabled,
              onChanged: (v) {
                if (_busy) return;
                unawaited(_patchMemoryMcp({'replayToolsEnabled': v}));
              },
            ),
          ],
        ],
      ),
    );
  }
}
