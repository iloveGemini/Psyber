part of '../settings_panel.dart';

class _McpEditorDialog extends StatefulWidget {
  const _McpEditorDialog({
    required this.controller,
    this.preset,
  });

  final AppController controller;
  final McpPresetView? preset;

  @override
  State<_McpEditorDialog> createState() => _McpEditorDialogState();
}

class _McpEditorDialogState extends State<_McpEditorDialog> {
  late final TextEditingController _idCtrl;
  late final TextEditingController _descCtrl;
  late final TextEditingController _cmdCtrl;
  late final TextEditingController _argsCtrl;
  late final TextEditingController _urlCtrl;
  late final TextEditingController _authCtrl;
  late final TextEditingController _secretValCtrl;
  late String _transport;
  late String _trustLevel;
  late final String _secretKey;
  bool _obscureAuth = true;
  String? _errText;
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    final preset = widget.preset;
    _idCtrl = TextEditingController(text: preset?.id ?? '');
    _descCtrl = TextEditingController(text: preset?.description ?? '');
    _cmdCtrl = TextEditingController(text: preset?.command ?? '');
    _argsCtrl = TextEditingController(text: (preset?.args ?? const <String>[]).join(' '));
    _urlCtrl = TextEditingController(text: preset?.url ?? '');
    _authCtrl = TextEditingController();
    _secretValCtrl = TextEditingController();
    _transport = preset?.transport ?? 'stdio';
    _trustLevel = preset?.trustLevel ?? 'confirm';
    _secretKey = preset != null && preset.secretKeys.isNotEmpty ? preset.secretKeys.first : '';
  }

  @override
  void dispose() {
    _idCtrl.dispose();
    _descCtrl.dispose();
    _cmdCtrl.dispose();
    _argsCtrl.dispose();
    _urlCtrl.dispose();
    _authCtrl.dispose();
    _secretValCtrl.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final id = _idCtrl.text.trim();
    if (id.isEmpty) {
      setState(() => _errText = '请填写服务器 ID');
      return;
    }
    if (_transport == 'stdio' && _cmdCtrl.text.trim().isEmpty) {
      setState(() => _errText = 'stdio 模式请填写启动命令');
      return;
    }
    if (_transport == 'streamable_http' && _urlCtrl.text.trim().isEmpty) {
      setState(() => _errText = 'HTTP 模式请填写端点 URL');
      return;
    }
    setState(() {
      _saving = true;
      _errText = null;
    });
    try {
      final preset = widget.preset;
      final existing =
          widget.controller.settingsNotifier.value?.mcpServers ?? const <McpServerView>[];
      final headers = <String, String>{
        if (preset != null && preset.headers.isNotEmpty) ...preset.headers,
      };
      final secrets = <String, String>{};
      if (_secretKey.isNotEmpty && _secretValCtrl.text.trim().isNotEmpty) {
        secrets[_secretKey] = _secretValCtrl.text.trim();
      }
      final rawAuth = _authCtrl.text.trim();
      if (_transport == 'streamable_http' && _secretKey.isEmpty && rawAuth.isNotEmpty) {
        final authSecretKey = '${id}_auth';
        final hasScheme = RegExp(r'^[A-Za-z][A-Za-z0-9_-]*\s+\S').hasMatch(rawAuth);
        headers['Authorization'] =
            hasScheme ? '\${cred:$authSecretKey}' : 'Bearer \${cred:$authSecretKey}';
        secrets[authSecretKey] = rawAuth;
      }
      final nextList = [
        for (final s in existing)
          if (s.id != id) s.toConfigJson(),
        {
          'id': id,
          'enabled': true,
          'transport': _transport,
          if (_descCtrl.text.trim().isNotEmpty) 'description': _descCtrl.text.trim(),
          if (_transport == 'stdio') 'command': _cmdCtrl.text.trim(),
          if (_transport == 'stdio' && _argsCtrl.text.trim().isNotEmpty)
            'args': _argsCtrl.text.trim().split(RegExp(r'\s+')),
          if (preset != null && preset.env.isNotEmpty) 'env': preset.env,
          if (_transport == 'streamable_http') 'url': _urlCtrl.text.trim(),
          if (headers.isNotEmpty) 'headers': headers,
          if (preset != null && preset.autoAllowTools.isNotEmpty)
            'autoAllowTools': preset.autoAllowTools,
          if (preset != null && preset.includeTools.isNotEmpty)
            'includeTools': preset.includeTools,
          if (preset != null && preset.excludeTools.isNotEmpty)
            'excludeTools': preset.excludeTools,
          if (preset != null && preset.companionChrome != null)
            'companionChrome': preset.companionChrome,
          'trustLevel': _trustLevel,
        },
      ];
      final patch = <String, dynamic>{'mcpServers': nextList};
      if (secrets.isNotEmpty) {
        patch['mcpSecrets'] = secrets;
      }
      await widget.controller.patchSettings(patch);
      if (mounted) Navigator.of(context).pop();
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _errText = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _errText = '保存失败，请检查网络连接';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final preset = widget.preset;
    return Dialog(
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 440),
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                preset != null ? '接入预设：${preset.label}' : '添加外部 MCP 服务器',
                style: TextStyle(
                  fontSize: 16.5,
                  fontWeight: FontWeight.w600,
                  color: colors.inkDeep,
                ),
              ),
              const SizedBox(height: 6),
              Text(
                '工具强制归入 Tier 3 按需搜索池，默认需审批确认，密钥仅写入 0600 凭证文件。',
                style: TextStyle(fontSize: 12, color: colors.inkQuiet),
              ),
              const SizedBox(height: 12),
              TextField(
                key: const Key('mcp_id_field'),
                controller: _idCtrl,
                style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                decoration: const InputDecoration(
                  labelText: '服务器 ID（小写字母/数字/-）',
                  hintText: '例如 fetch / tavily',
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _descCtrl,
                decoration: const InputDecoration(labelText: '一句话说明（可选）'),
              ),
              const SizedBox(height: 10),
              DropdownButtonFormField<String>(
                initialValue: _transport,
                isExpanded: true,
                decoration: const InputDecoration(labelText: '传输方式'),
                items: const [
                  DropdownMenuItem(
                    value: 'stdio',
                    child: Text('本地子进程 (stdio)', overflow: TextOverflow.ellipsis),
                  ),
                  DropdownMenuItem(
                    value: 'streamable_http',
                    child: Text('远程 HTTP (streamable_http)', overflow: TextOverflow.ellipsis),
                  ),
                ],
                onChanged: (v) {
                  if (v != null) setState(() => _transport = v);
                },
              ),
              const SizedBox(height: 10),
              if (_transport == 'stdio') ...[
                TextField(
                  key: const Key('mcp_command_field'),
                  controller: _cmdCtrl,
                  style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                  decoration: const InputDecoration(labelText: '启动命令', hintText: 'uvx / npx'),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: _argsCtrl,
                  style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                  decoration: const InputDecoration(labelText: '启动参数（空格分隔）'),
                ),
              ] else ...[
                TextField(
                  key: const Key('mcp_url_field'),
                  controller: _urlCtrl,
                  style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                  decoration: const InputDecoration(
                    labelText: 'MCP 端点 URL',
                    hintText: 'https://.../mcp/',
                  ),
                ),
                if (_secretKey.isEmpty) ...[
                  const SizedBox(height: 10),
                  TextField(
                    key: const Key('mcp_auth_field'),
                    controller: _authCtrl,
                    obscureText: _obscureAuth,
                    style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                    decoration: InputDecoration(
                      labelText: 'Authorization（可选）',
                      hintText: '填 Token 自动补 Bearer，或填完整请求头值',
                      suffixIcon: IconButton(
                        icon: Icon(
                          _obscureAuth ? PhosphorIconsLight.eyeSlash : PhosphorIconsLight.eye,
                          size: 16,
                        ),
                        onPressed: () => setState(() => _obscureAuth = !_obscureAuth),
                      ),
                    ),
                  ),
                ],
              ],
              if (_secretKey.isNotEmpty) ...[
                const SizedBox(height: 10),
                TextField(
                  key: const Key('mcp_secret_field'),
                  controller: _secretValCtrl,
                  obscureText: true,
                  style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                  decoration: InputDecoration(
                    labelText: '凭证密钥 ($_secretKey)',
                    hintText: '仅存 credentials.json，不入 config.json',
                  ),
                ),
              ],
              const SizedBox(height: 10),
              DropdownButtonFormField<String>(
                initialValue: _trustLevel,
                isExpanded: true,
                decoration: const InputDecoration(labelText: '调用审批策略'),
                items: const [
                  DropdownMenuItem(
                    value: 'confirm',
                    child: Text('每次调用确认（推荐）', overflow: TextOverflow.ellipsis),
                  ),
                  DropdownMenuItem(
                    value: 'auto',
                    child: Text('自动放行（仅限信任的只读服务）', overflow: TextOverflow.ellipsis),
                  ),
                ],
                onChanged: (v) {
                  if (v != null) setState(() => _trustLevel = v);
                },
              ),
              if (_errText != null) ...[
                const SizedBox(height: 8),
                Text(_errText!, style: TextStyle(fontSize: 12, color: colors.dangerInk)),
              ],
              const SizedBox(height: 14),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: _saving ? null : () => Navigator.of(context).pop(),
                    child: const Text('取消'),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    key: const Key('mcp_save_button'),
                    onPressed: _saving ? null : () => unawaited(_save()),
                    child: Text(_saving ? '保存中…' : '保存并热加载'),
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

/// 本机授权目录配置卡片：管理 bash / fs_read / fs_write / fs_edit 共用的 allowedDirs 白名单。
class _AllowedDirsCard extends StatefulWidget {
  const _AllowedDirsCard({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_AllowedDirsCard> createState() => _AllowedDirsCardState();
}

class _AllowedDirsCardState extends State<_AllowedDirsCard> {
  final _dirCtrl = TextEditingController();
  bool _saving = false;
  String? _error;
  String? _feedback;

  @override
  void dispose() {
    _dirCtrl.dispose();
    super.dispose();
  }

  Future<void> _saveDirs(List<String> nextDirs, {String? successMsg}) async {
    if (_saving) return;
    setState(() {
      _saving = true;
      _error = null;
      _feedback = null;
    });
    try {
      await widget.controller.patchSettings({
        'bash': {'allowedDirs': nextDirs},
      });
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedback = successMsg;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = '保存授权目录失败，请检查网络连接';
      });
    }
  }

  Future<void> _handleAdd() async {
    final snap = widget.snap;
    if (snap == null) return;
    final raw = _dirCtrl.text.trim();
    if (raw.isEmpty) {
      setState(() {
        _error = '请输入文件夹路径（须以 / 或 ~/ 开头）';
        _feedback = null;
      });
      return;
    }
    final current = snap.bash.allowedDirs;
    if (current.contains(raw)) {
      setState(() {
        _error = '该目录已在授权列表中';
        _feedback = null;
      });
      return;
    }
    await _saveDirs([...current, raw], successMsg: '已添加授权目录');
    if (mounted && _error == null) {
      _dirCtrl.clear();
    }
  }

  Future<void> _handleRemove(String dir) async {
    final snap = widget.snap;
    if (snap == null) return;
    final next = snap.bash.allowedDirs.where((d) => d != dir).toList(growable: false);
    await _saveDirs(next, successMsg: '已移除授权目录');
  }

  Future<void> _copyDeskDir(String deskDir) async {
    await Clipboard.setData(ClipboardData(text: deskDir));
    if (!mounted) return;
    setState(() {
      _error = null;
      _feedback = '已复制默认书桌路径';
    });
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final bash = widget.snap?.bash ?? const BashSettings();
    final dirs = bash.allowedDirs;
    final deskDir = bash.deskDir;

    return _SurfaceBox(
      child: Padding(
        key: const Key('allowed_dirs_section'),
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              '授权目录内 fs_read、bash 只读命令与可逆 trash 免审批；写入与编辑仍需确认。敏感目录（memory/、private/、~/.ssh 等）始终硬拦截。',
              style: TextStyle(fontSize: 12, color: colors.inkQuiet, height: 1.45),
            ),
            if (deskDir != null && deskDir.isNotEmpty) ...[
              const SizedBox(height: 10),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                decoration: BoxDecoration(
                  color: colors.mineralCanvas,
                  borderRadius: BorderRadius.circular(8),
                  border: Border.all(color: colors.hairline),
                ),
                child: Row(
                  children: [
                    Icon(PhosphorIconsLight.folderSimple, size: 15, color: colors.inkQuiet),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        deskDir,
                        key: const Key('allowed_dir_desk_path'),
                        style: PsyberTheme.monoStyle.copyWith(fontSize: 12, color: colors.inkDeep),
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: 6),
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                      decoration: BoxDecoration(
                        color: colors.celadonWash,
                        borderRadius: BorderRadius.circular(6),
                        border: Border.all(color: colors.hairline),
                      ),
                      child: Text(
                        '默认书桌',
                        style: TextStyle(fontSize: 10.5, color: colors.inkQuiet),
                      ),
                    ),
                    const SizedBox(width: 4),
                    IconButton(
                      icon: Icon(PhosphorIconsLight.copy, size: 14, color: colors.inkQuiet),
                      tooltip: '复制路径',
                      constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                      padding: EdgeInsets.zero,
                      onPressed: () => unawaited(_copyDeskDir(deskDir)),
                    ),
                  ],
                ),
              ),
            ],
            if (dirs.isEmpty) ...[
              const SizedBox(height: 10),
              Text(
                '尚未添加额外授权目录，目前仅默认书桌目录免审。',
                style: TextStyle(fontSize: 12, color: colors.inkFaint),
              ),
            ] else ...[
              const SizedBox(height: 10),
              for (var i = 0; i < dirs.length; i++) ...[
                if (i > 0) Divider(height: 1, color: colors.hairline),
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 6),
                  child: Row(
                    children: [
                      Icon(PhosphorIconsLight.folderSimple, size: 15, color: colors.inkQuiet),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          dirs[i],
                          key: Key('allowed_dir_item_$i'),
                          style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5, color: colors.inkDeep),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      IconButton(
                        key: Key('allowed_dir_delete_$i'),
                        icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.dangerInk),
                        tooltip: '移除授权目录',
                        constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
                        padding: EdgeInsets.zero,
                        onPressed: _saving ? null : () => unawaited(_handleRemove(dirs[i])),
                      ),
                    ],
                  ),
                ),
              ],
            ],
            const SizedBox(height: 10),
            Row(
              children: [
                Expanded(
                  child: TextField(
                    key: const Key('allowed_dir_input'),
                    controller: _dirCtrl,
                    enabled: !_saving && widget.snap != null,
                    style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                    decoration: const InputDecoration(
                      hintText: '~/Documents/notes 或 /Users/...',
                      isDense: true,
                    ),
                    onSubmitted: (_) => unawaited(_handleAdd()),
                  ),
                ),
                const SizedBox(width: 8),
                FilledButton(
                  key: const Key('allowed_dir_add_button'),
                  onPressed: (_saving || widget.snap == null) ? null : () => unawaited(_handleAdd()),
                  style: FilledButton.styleFrom(
                    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                  ),
                  child: Text(_saving ? '保存中…' : '添加', style: const TextStyle(fontSize: 12.5)),
                ),
              ],
            ),
            if (_error != null) ...[
              const SizedBox(height: 8),
              Text(
                _error!,
                key: const Key('allowed_dir_error'),
                style: TextStyle(fontSize: 12, color: colors.dangerInk),
              ),
            ],
            if (_feedback != null) ...[
              const SizedBox(height: 8),
              Text(
                _feedback!,
                key: const Key('allowed_dir_feedback'),
                style: TextStyle(fontSize: 12, color: colors.statusSuccess),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// 内置原生联网搜索卡片（Tavily Key 配置与总开关；配置后 web_search 自动常驻 Tier 1）。
class _WebSearchCard extends StatefulWidget {
  const _WebSearchCard({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_WebSearchCard> createState() => _WebSearchCardState();
}

class _WebSearchCardState extends State<_WebSearchCard> {
  bool _busy = false;

  Future<void> _toggleEnabled(bool nextEnabled) async {
    setState(() => _busy = true);
    try {
      await widget.controller.patchSettings({
        'webSearch': {'enabled': nextEnabled},
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _openKeyDialog(BuildContext context, bool configured) async {
    final result = await showDialog<({String action, String key})>(
      context: context,
      builder: (_) => _TavilyKeyDialog(configured: configured),
    );
    if (result == null) return;
    if (result.action == 'save' && result.key.isEmpty) return;

    setState(() => _busy = true);
    try {
      await widget.controller.patchSettings({
        'webSearchSecrets': {
          'tavilyApiKey': result.action == 'clear' ? null : result.key,
        },
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final ws = widget.snap?.webSearch ?? const WebSearchSettings();
    final statusLabel = ws.isReady
        ? '已就绪 · 常驻'
        : (!ws.enabled ? '已关闭' : '未配置密钥');
    final statusColor = ws.isReady ? colors.statusSuccess : colors.inkQuiet;

    return _SurfaceBox(
      child: Padding(
        key: const Key('web_search_settings_card'),
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Expanded(
                  child: Row(
                    children: [
                      Flexible(
                        child: Text(
                          'Tavily 联网搜索',
                          style: TextStyle(
                            fontSize: 13.5,
                            fontWeight: FontWeight.w500,
                            color: colors.inkDeep,
                          ),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      const SizedBox(width: 8),
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                        decoration: BoxDecoration(
                          color: ws.isReady ? colors.celadonWash : colors.mineralCanvas,
                          borderRadius: BorderRadius.circular(6),
                          border: Border.all(color: colors.hairline),
                        ),
                        child: Text(
                          statusLabel,
                          style: TextStyle(fontSize: 10.5, color: statusColor),
                        ),
                      ),
                    ],
                  ),
                ),
                Transform.scale(
                  scale: 0.78,
                  alignment: Alignment.centerRight,
                  child: CupertinoSwitch(
                    key: const Key('web_search_enabled_switch'),
                    value: ws.enabled,
                    activeTrackColor: colors.accent,
                    inactiveTrackColor: colors.hairline,
                    thumbColor: ws.enabled ? colors.onAccent : colors.letterSurface,
                    onChanged: _busy ? null : (v) => unawaited(_toggleEnabled(v)),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              ws.isReady
                  ? '原生 web_search 已常驻常用工具栏，查新闻与公开资料无需先绕一轮工具检索，也不受外部 MCP 断连影响。'
                  : '填入 Tavily API Key 后即自动启用原生 web_search（Tier 1 常驻，无需挂载外部 MCP）。',
              style: TextStyle(fontSize: 11.5, color: colors.inkQuiet, height: 1.45),
            ),
            const SizedBox(height: 10),
            Align(
              alignment: Alignment.centerLeft,
              child: OutlinedButton.icon(
                key: const Key('web_search_configure_key_button'),
                onPressed: _busy ? null : () => unawaited(_openKeyDialog(context, ws.tavilyKeyConfigured)),
                icon: const Icon(PhosphorIconsLight.key, size: 15),
                label: Text(
                  ws.tavilyKeyConfigured ? '更换或清除 API Key' : '配置 Tavily API Key',
                  style: const TextStyle(fontSize: 12),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Tavily API Key 配置弹窗（独立 StatefulWidget 妥善管理 TextEditingController 生命周期，避免退场动画提前 dispose）。
class _TavilyKeyDialog extends StatefulWidget {
  const _TavilyKeyDialog({required this.configured});

  final bool configured;

  @override
  State<_TavilyKeyDialog> createState() => _TavilyKeyDialogState();
}

class _TavilyKeyDialogState extends State<_TavilyKeyDialog> {
  final TextEditingController _keyCtrl = TextEditingController();
  bool _obscure = true;

  @override
  void dispose() {
    _keyCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return AlertDialog(
      backgroundColor: colors.letterSurface,
      title: Text(
        widget.configured ? '更换 Tavily API Key' : '配置 Tavily API Key',
        style: TextStyle(fontSize: 15, color: colors.inkDeep),
      ),
      content: SizedBox(
        width: 360,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              '密钥仅加密保存于本机 0600 credentials.json，配置后 Psyber 可直接调用 web_search 实时联网搜索。',
              style: TextStyle(fontSize: 12, color: colors.inkQuiet, height: 1.45),
            ),
            const SizedBox(height: 12),
            TextField(
              key: const Key('web_search_tavily_key_input'),
              controller: _keyCtrl,
              obscureText: _obscure,
              autofocus: true,
              style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5, color: colors.inkDeep),
              decoration: InputDecoration(
                labelText: 'Tavily API Key',
                hintText: 'tvly-...',
                isDense: true,
                suffixIcon: IconButton(
                  icon: Icon(
                    _obscure ? PhosphorIconsLight.eye : PhosphorIconsLight.eyeSlash,
                    size: 16,
                  ),
                  onPressed: () => setState(() => _obscure = !_obscure),
                ),
              ),
            ),
          ],
        ),
      ),
      actions: [
        if (widget.configured)
          TextButton(
            key: const Key('web_search_clear_key_button'),
            onPressed: () => Navigator.of(context).pop((action: 'clear', key: '')),
            child: Text('清除密钥', style: TextStyle(color: colors.dangerInk)),
          ),
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('取消'),
        ),
        FilledButton(
          key: const Key('web_search_save_key_button'),
          onPressed: () => Navigator.of(context).pop((action: 'save', key: _keyCtrl.text.trim())),
          child: const Text('保存'),
        ),
      ],
    );
  }
}

/// 内置看风景工具卡片（Windy Webcams API Key 配置；配置后自动注册 Tier 3 工具 world_webcam）。
class _WorldWebcamCard extends StatefulWidget {
  const _WorldWebcamCard({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_WorldWebcamCard> createState() => _WorldWebcamCardState();
}

class _WorldWebcamCardState extends State<_WorldWebcamCard> {
  bool _busy = false;

  Future<void> _openKeyDialog(BuildContext context, bool configured) async {
    final result = await showDialog<({String action, String key})>(
      context: context,
      builder: (_) => _WindyKeyDialog(configured: configured),
    );
    if (result == null) return;
    if (result.action == 'save' && result.key.isEmpty) return;

    setState(() => _busy = true);
    try {
      final updated = await widget.controller.patchSettings({
        'worldWebcamSecrets': {
          'windyApiKey': result.action == 'clear' ? null : result.key,
        },
      });
      if (updated == null && context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              result.action == 'clear'
                  ? '当前未连接服务端，无法清除 Windy API Key'
                  : '当前未连接服务端，无法保存 Windy API Key',
            ),
          ),
        );
      }
    } catch (err) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              result.action == 'clear'
                  ? '清除 Windy API Key 失败：$err'
                  : '保存 Windy API Key 失败：$err',
            ),
          ),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final wc = widget.snap?.worldWebcam ?? const WorldWebcamSettings();
    final statusLabel = wc.isReady ? '已就绪 · 按需调用' : '未配置密钥';
    final statusColor = wc.isReady ? colors.statusSuccess : colors.inkQuiet;

    return _SurfaceBox(
      child: Padding(
        key: const Key('world_webcam_settings_card'),
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Wrap(
              spacing: 8,
              runSpacing: 6,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Text(
                  'Windy 全球实景摄像头',
                  style: TextStyle(
                    fontSize: 13.5,
                    fontWeight: FontWeight.w500,
                    color: colors.inkDeep,
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                  decoration: BoxDecoration(
                    color: wc.isReady ? colors.celadonWash : colors.mineralCanvas,
                    borderRadius: BorderRadius.circular(6),
                    border: Border.all(color: colors.hairline),
                  ),
                  child: Text(
                    statusLabel,
                    style: TextStyle(fontSize: 10.5, color: statusColor),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              wc.isReady
                  ? '内置 world_webcam 已就绪（Tier 3 按需调用，零 Prompt 开销），Psyber 可随时透过公开实景摄像头看看世界角落的此刻风景。'
                  : '填入 Windy Webcams API Key 后自动启用内置 world_webcam（Tier 3 按需检索，未配置时不占用任何提示词空间）。',
              style: TextStyle(fontSize: 11.5, color: colors.inkQuiet, height: 1.45),
            ),
            const SizedBox(height: 10),
            Align(
              alignment: Alignment.centerLeft,
              child: OutlinedButton.icon(
                key: const Key('world_webcam_configure_key_button'),
                onPressed: _busy ? null : () => unawaited(_openKeyDialog(context, wc.windyKeyConfigured)),
                icon: const Icon(PhosphorIconsLight.key, size: 15),
                label: Text(
                  wc.windyKeyConfigured ? '更换或清除 API Key' : '配置 Windy API Key',
                  style: const TextStyle(fontSize: 12),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Windy Webcams API Key 配置弹窗。
class _WindyKeyDialog extends StatefulWidget {
  const _WindyKeyDialog({required this.configured});

  final bool configured;

  @override
  State<_WindyKeyDialog> createState() => _WindyKeyDialogState();
}

class _WindyKeyDialogState extends State<_WindyKeyDialog> {
  final TextEditingController _keyCtrl = TextEditingController();
  bool _obscure = true;

  @override
  void dispose() {
    _keyCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return AlertDialog(
      backgroundColor: colors.letterSurface,
      title: Text(
        widget.configured ? '更换 Windy API Key' : '配置 Windy API Key',
        style: TextStyle(fontSize: 15, color: colors.inkDeep),
      ),
      content: SingleChildScrollView(
        child: SizedBox(
          width: 360,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '密钥仅保存于本机 0600 credentials.json，配置后 Psyber 可通过 world_webcam 查看世界各地的公开实景定时抓拍。',
                style: TextStyle(fontSize: 12, color: colors.inkQuiet, height: 1.45),
              ),
              const SizedBox(height: 12),
              TextField(
                key: const Key('world_webcam_windy_key_input'),
                controller: _keyCtrl,
                obscureText: _obscure,
                autofocus: true,
                textInputAction: TextInputAction.done,
                onSubmitted: (raw) {
                  final trimmed = raw.trim();
                  if (trimmed.isNotEmpty) {
                    Navigator.of(context).pop((action: 'save', key: trimmed));
                  }
                },
                style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5, color: colors.inkDeep),
                decoration: InputDecoration(
                  labelText: 'Windy API Key',
                  hintText: '在 api.windy.com 申请的 Webcams Key',
                  isDense: true,
                  suffixIcon: IconButton(
                    icon: Icon(
                      _obscure ? PhosphorIconsLight.eye : PhosphorIconsLight.eyeSlash,
                      size: 16,
                    ),
                    onPressed: () => setState(() => _obscure = !_obscure),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
      actions: [
        if (widget.configured)
          TextButton(
            key: const Key('world_webcam_clear_key_button'),
            onPressed: () => Navigator.of(context).pop((action: 'clear', key: '')),
            child: Text('清除密钥', style: TextStyle(color: colors.dangerInk)),
          ),
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('取消'),
        ),
        FilledButton(
          key: const Key('world_webcam_save_key_button'),
          onPressed: () => Navigator.of(context).pop((action: 'save', key: _keyCtrl.text.trim())),
          child: const Text('保存'),
        ),
      ],
    );
  }
}

/// 单台 MCP 服务器卡片项：支持总开关一键启停、重连、移除与展开微调子工具。
class _McpServerItemTile extends StatefulWidget {
  const _McpServerItemTile({
    required this.server,
    required this.serverTools,
    required this.busy,
    required this.onToggleServer,
    required this.onReconnect,
    required this.onDelete,
    required this.onToggleChildTool,
  });

  final McpServerView server;
  final List<ToolCatalogItemView> serverTools;
  final bool busy;
  final ValueChanged<bool> onToggleServer;
  final VoidCallback onReconnect;
  final VoidCallback onDelete;
  final void Function(ToolCatalogItemView tool, bool nextEnabled) onToggleChildTool;

  @override
  State<_McpServerItemTile> createState() => _McpServerItemTileState();
}

class _McpServerItemTileState extends State<_McpServerItemTile> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final server = widget.server;
    final childTools = widget.serverTools;
    final enabledChildCount = childTools.where((t) => t.enabled).length;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Flexible(
                        child: Text(
                          server.id,
                          style: PsyberTheme.monoStyle.copyWith(
                            fontSize: 13,
                            fontWeight: FontWeight.w600,
                            color: server.enabled ? colors.inkDeep : colors.inkQuiet,
                          ),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      const SizedBox(width: 6),
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                        decoration: BoxDecoration(
                          color: server.status == 'connected'
                              ? colors.celadonWash
                              : colors.mineralCanvas,
                          borderRadius: BorderRadius.circular(6),
                          border: Border.all(color: colors.hairline),
                        ),
                        child: Text(
                          server.status == 'connected'
                              ? '已连接 · ${server.toolCount} 工具'
                              : (server.status == 'disabled' || !server.enabled ? '已停用' : '降级'),
                          style: TextStyle(
                            fontSize: 10.5,
                            color: server.status == 'connected'
                                ? colors.statusSuccess
                                : colors.inkQuiet,
                          ),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 3),
                  Text(
                    '${server.transport} · ${server.trustLevel == 'auto' ? '自动放行' : '需审批'}'
                    '${server.lastError != null && server.enabled ? ' · ${server.lastError}' : ''}',
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ),
            ),
            const SizedBox(width: 6),
            Transform.scale(
              scale: 0.76,
              alignment: Alignment.centerRight,
              child: CupertinoSwitch(
                key: Key('mcp_toggle_${server.id}'),
                value: server.enabled,
                activeTrackColor: colors.accent,
                inactiveTrackColor: colors.hairline,
                thumbColor: server.enabled ? colors.onAccent : colors.letterSurface,
                onChanged: widget.busy ? null : widget.onToggleServer,
              ),
            ),
            IconButton(
              key: Key('mcp_reconnect_${server.id}'),
              icon: Icon(
                PhosphorIconsLight.arrowClockwise,
                size: 16,
                color: server.enabled ? colors.inkQuiet : colors.inkFaint,
              ),
              tooltip: server.enabled ? '重连' : '已停用',
              constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
              padding: EdgeInsets.zero,
              onPressed: (server.enabled && !widget.busy) ? widget.onReconnect : null,
            ),
            IconButton(
              key: Key('mcp_delete_${server.id}'),
              icon: Icon(
                PhosphorIconsLight.trash,
                size: 16,
                color: colors.dangerInk,
              ),
              tooltip: '移除',
              constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
              padding: EdgeInsets.zero,
              onPressed: widget.busy ? null : widget.onDelete,
            ),
          ],
        ),
        if (server.enabled && childTools.isNotEmpty) ...[
          const SizedBox(height: 6),
          InkWell(
            key: Key('mcp_tools_expand_${server.id}'),
            borderRadius: BorderRadius.circular(6),
            onTap: () => setState(() => _expanded = !_expanded),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 4, horizontal: 2),
              child: Row(
                children: [
                  Icon(
                    _expanded ? PhosphorIconsLight.caretDown : PhosphorIconsLight.caretRight,
                    size: 13,
                    color: colors.inkQuiet,
                  ),
                  const SizedBox(width: 4),
                  Text(
                    '子工具（已启用 $enabledChildCount / ${childTools.length}）',
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                ],
              ),
            ),
          ),
          if (_expanded) ...[
            const SizedBox(height: 4),
            Container(
              decoration: BoxDecoration(
                color: colors.mineralCanvas,
                borderRadius: BorderRadius.circular(8),
                border: Border.all(color: colors.hairline),
              ),
              child: Column(
                children: [
                  for (var i = 0; i < childTools.length; i++) ...[
                    if (i > 0) Divider(height: 1, color: colors.hairline),
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                      child: Row(
                        children: [
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  childTools[i].name.replaceFirst('mcp.${server.id}.', ''),
                                  style: PsyberTheme.monoStyle.copyWith(
                                    fontSize: 12,
                                    color: colors.inkDeep,
                                  ),
                                  overflow: TextOverflow.ellipsis,
                                ),
                                if (childTools[i].description.isNotEmpty) ...[
                                  const SizedBox(height: 2),
                                  Text(
                                    childTools[i].description,
                                    style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                                    maxLines: 2,
                                    overflow: TextOverflow.ellipsis,
                                  ),
                                ],
                              ],
                            ),
                          ),
                          const SizedBox(width: 8),
                          Transform.scale(
                            scale: 0.72,
                            alignment: Alignment.centerRight,
                            child: CupertinoSwitch(
                              key: Key('tool_switch_${childTools[i].name}'),
                              value: childTools[i].enabled,
                              activeTrackColor: colors.accent,
                              inactiveTrackColor: colors.hairline,
                              thumbColor: childTools[i].enabled
                                  ? colors.onAccent
                                  : colors.letterSurface,
                              onChanged: widget.busy ? null : (v) => widget.onToggleChildTool(childTools[i], v),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ],
      ],
    );
  }
}

/// 全量内置工具清单卡片：按分类默认折叠以缩短页面，核心元工具锁定常驻不可关闭，扩展工具可按需开关。
class _AllToolsCatalogCard extends StatefulWidget {
  const _AllToolsCatalogCard({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_AllToolsCatalogCard> createState() => _AllToolsCatalogCardState();
}

class _AllToolsCatalogCardState extends State<_AllToolsCatalogCard> {
  final Set<String> _expandedGroups = <String>{};
  bool _busy = false;

  Future<void> _toggleTool(ToolCatalogItemView tool, bool nextEnabled) async {
    if (tool.locked || _busy) return;
    setState(() => _busy = true);
    try {
      final disabled = Set<String>.from(widget.snap?.disabledTools ?? const <String>[]);
      if (nextEnabled) {
        disabled.remove(tool.name);
      } else {
        disabled.add(tool.name);
      }
      await widget.controller.patchSettings({'disabledTools': disabled.toList()});
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    // 外部 MCP 工具已收归独立的「MCP 扩展」栏各自服务器卡片下，避免此处重复冗长
    final tools = (widget.snap?.tools ?? const <ToolCatalogItemView>[])
        .where((t) => !t.name.startsWith('mcp.'))
        .toList(growable: false);
    if (tools.isEmpty) {
      return _SurfaceBox(
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Text('正在加载工具清单…', style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
        ),
      );
    }

    final enabledCount = tools.where((t) => t.enabled).length;
    final grouped = <String, List<ToolCatalogItemView>>{};
    for (final t in tools) {
      grouped.putIfAbsent(t.category, () => <ToolCatalogItemView>[]).add(t);
    }
    final allExpanded = grouped.keys.every(_expandedGroups.contains);

    return Column(
      key: const Key('all_tools_catalog'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.only(left: 4, bottom: 8),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  '已启用 $enabledCount / 共 ${tools.length} 项 · 核心常驻工具不可关闭',
                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                ),
              ),
              TextButton(
                key: const Key('tools_expand_all_toggle'),
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                  minimumSize: Size.zero,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                onPressed: () {
                  setState(() {
                    if (allExpanded) {
                      _expandedGroups.clear();
                    } else {
                      _expandedGroups.addAll(grouped.keys);
                    }
                  });
                },
                child: Text(
                  allExpanded ? '全部收起' : '全部展开',
                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                ),
              ),
            ],
          ),
        ),
        _SurfaceBox(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (var gIdx = 0; gIdx < grouped.length; gIdx++) ...[
                if (gIdx > 0) Divider(height: 1, color: colors.hairline),
                Builder(
                  builder: (context) {
                    final category = grouped.keys.elementAt(gIdx);
                    final items = grouped[category]!;
                    final catEnabled = items.where((t) => t.enabled).length;
                    final isExpanded = _expandedGroups.contains(category);
                    return Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        InkWell(
                          key: Key('tool_group_$category'),
                          onTap: () {
                            setState(() {
                              if (isExpanded) {
                                _expandedGroups.remove(category);
                              } else {
                                _expandedGroups.add(category);
                              }
                            });
                          },
                          child: Container(
                            color: isExpanded ? colors.mineralCanvas : Colors.transparent,
                            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                            child: Row(
                              children: [
                                Icon(
                                  isExpanded
                                      ? PhosphorIconsLight.caretDown
                                      : PhosphorIconsLight.caretRight,
                                  size: 14,
                                  color: colors.inkQuiet,
                                ),
                                const SizedBox(width: 8),
                                Expanded(
                                  child: Text(
                                    category,
                                    style: TextStyle(
                                      fontSize: 12.5,
                                      fontWeight: FontWeight.w500,
                                      color: colors.inkDeep,
                                    ),
                                  ),
                                ),
                                Text(
                                  '$catEnabled / ${items.length}',
                                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                                ),
                              ],
                            ),
                          ),
                        ),
                        if (isExpanded)
                          for (var i = 0; i < items.length; i++) ...[
                            Divider(height: 1, color: colors.hairline),
                            Builder(
                              builder: (context) {
                                final tool = items[i];
                                return Padding(
                                  padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
                                  child: Row(
                                    crossAxisAlignment: CrossAxisAlignment.center,
                                    children: [
                                      Expanded(
                                        child: Column(
                                          crossAxisAlignment: CrossAxisAlignment.start,
                                          children: [
                                            Row(
                                              children: [
                                                Flexible(
                                                  child: Text(
                                                    tool.name,
                                                    style: PsyberTheme.monoStyle.copyWith(
                                                      fontSize: 12.5,
                                                      fontWeight: FontWeight.w500,
                                                      color: colors.inkDeep,
                                                    ),
                                                    overflow: TextOverflow.ellipsis,
                                                  ),
                                                ),
                                                if (tool.security == 'confirm' ||
                                                    (tool.security == 'guarded' &&
                                                        (tool.name == 'bash' ||
                                                            tool.name.startsWith('fs_')))) ...[
                                                  const SizedBox(width: 6),
                                                  Container(
                                                    padding: const EdgeInsets.symmetric(
                                                      horizontal: 5,
                                                      vertical: 1,
                                                    ),
                                                    decoration: BoxDecoration(
                                                      color: colors.mineralCanvas,
                                                      borderRadius: BorderRadius.circular(5),
                                                      border: Border.all(color: colors.hairline),
                                                    ),
                                                    child: Text(
                                                      tool.security == 'confirm' ? '需审批' : '按需审批',
                                                      style: TextStyle(
                                                        fontSize: 10,
                                                        color: colors.inkQuiet,
                                                      ),
                                                    ),
                                                  ),
                                                ],
                                              ],
                                            ),
                                            if (tool.description.isNotEmpty) ...[
                                              const SizedBox(height: 2),
                                              Text(
                                                tool.description,
                                                style: TextStyle(
                                                  fontSize: 11.5,
                                                  color: colors.inkQuiet,
                                                ),
                                                maxLines: 2,
                                                overflow: TextOverflow.ellipsis,
                                              ),
                                            ],
                                          ],
                                        ),
                                      ),
                                      const SizedBox(width: 10),
                                      if (tool.locked)
                                        Container(
                                          key: Key('tool_locked_${tool.name}'),
                                          padding: const EdgeInsets.symmetric(
                                            horizontal: 8,
                                            vertical: 4,
                                          ),
                                          decoration: BoxDecoration(
                                            color: colors.mineralCanvas,
                                            borderRadius: BorderRadius.circular(7),
                                            border: Border.all(color: colors.hairline),
                                          ),
                                          child: Row(
                                            mainAxisSize: MainAxisSize.min,
                                            children: [
                                              Icon(
                                                PhosphorIconsLight.lockSimple,
                                                size: 12,
                                                color: colors.inkQuiet,
                                              ),
                                              const SizedBox(width: 4),
                                              Text(
                                                '核心常驻',
                                                style: TextStyle(
                                                  fontSize: 11,
                                                  color: colors.inkQuiet,
                                                ),
                                              ),
                                            ],
                                          ),
                                        )
                                      else
                                        Transform.scale(
                                          scale: 0.76,
                                          alignment: Alignment.centerRight,
                                          child: CupertinoSwitch(
                                            key: Key('tool_switch_${tool.name}'),
                                            value: tool.enabled,
                                            activeTrackColor: colors.accent,
                                            inactiveTrackColor: colors.hairline,
                                            thumbColor: tool.enabled
                                                ? colors.onAccent
                                                : colors.letterSurface,
                                            onChanged: _busy ? null : (v) => unawaited(_toggleTool(tool, v)),
                                          ),
                                        ),
                                    ],
                                  ),
                                );
                              },
                            ),
                          ],
                      ],
                    );
                  },
                ),
              ],
            ],
          ),
        ),
        const SizedBox(height: 8),
      ],
    );
  }
}
