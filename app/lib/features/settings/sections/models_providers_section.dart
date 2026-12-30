part of '../settings_panel.dart';

String _formatTokenCount(int? tokens) {
  if (tokens == null || tokens <= 0) return '-';
  if (tokens >= 1000000) {
    final v = tokens / 1000000;
    return v == v.truncateToDouble() ? '${v.toInt()}M' : '${v.toStringAsFixed(1)}M';
  }
  if (tokens >= 1000) {
    final v = tokens / 1000;
    return v == v.truncateToDouble() ? '${v.toInt()}K' : '${v.toStringAsFixed(1)}K';
  }
  return '$tokens';
}

String _modalityLabel(String mod) => switch (mod) {
      'text' => '文本',
      'image' => '识图',
      'audio' => '音频',
      'video' => '视频',
      'pdf' => 'PDF',
      _ => mod,
    };

String _formatEpochTime(int? ms) {
  if (ms == null || ms <= 0) return '尚未同步';
  final dt = DateTime.fromMillisecondsSinceEpoch(ms).toLocal();
  String p2(int n) => n.toString().padLeft(2, '0');
  return '${dt.year}-${p2(dt.month)}-${p2(dt.day)} ${p2(dt.hour)}:${p2(dt.minute)}';
}

String _defaultBaseUrlForKind(String kind) => switch (kind) {
      'openai' => 'https://api.openai.com/v1',
      'openrouter' => 'https://openrouter.ai/api/v1',
      'anthropic' => 'https://api.anthropic.com',
      'google' => 'https://generativelanguage.googleapis.com/v1beta',
      _ => '',
    };

/// 模型服务商池：左侧服务商列表 + 右侧地址/密钥/连通测试/模型标签与元数据覆盖。
class _ModelProvidersSection extends StatefulWidget {
  const _ModelProvidersSection({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_ModelProvidersSection> createState() => _ModelProvidersSectionState();
}

class _ModelProvidersSectionState extends State<_ModelProvidersSection> {
  final _baseUrlCtrl = TextEditingController();
  final _apiKeyCtrl = TextEditingController();
  final _vertexProjectCtrl = TextEditingController();
  final _vertexLocationCtrl = TextEditingController();
  String? _selectedId;
  bool _obscureKey = true;
  bool _saving = false;
  bool _testing = false;
  bool _probing = false;
  bool _discovering = false;
  String? _feedback;
  bool _feedbackOk = true;
  Map<String, DiscoveredModelView> _discoveredById = const <String, DiscoveredModelView>{};

  @override
  void initState() {
    super.initState();
    _ensureSelection();
  }

  @override
  void didUpdateWidget(covariant _ModelProvidersSection oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.snap != widget.snap) {
      _ensureSelection(keepInput: true);
    }
  }

  void _ensureSelection({bool keepInput = false}) {
    final providers = widget.snap?.providers ?? const <String, ProviderSettingsView>{};
    if (providers.isEmpty) {
      _selectedId = null;
      return;
    }
    final prev = _selectedId;
    if (prev == null || !providers.containsKey(prev)) {
      final chatP = widget.snap?.chatSlot?.provider;
      _selectedId = (chatP != null && providers.containsKey(chatP)) ? chatP : providers.keys.first;
      _syncInputsFor(_selectedId!);
    } else if (!keepInput) {
      _syncInputsFor(prev);
    }
  }

  void _syncInputsFor(String id) {
    final p = widget.snap?.providers[id];
    final savedUrl = p?.baseUrl?.trim() ?? '';
    _baseUrlCtrl.text = savedUrl.isNotEmpty ? savedUrl : _defaultBaseUrlForKind(p?.kind ?? '');
    _vertexProjectCtrl.text = p?.vertexProject?.trim() ?? '';
    _vertexLocationCtrl.text = p?.vertexLocation?.trim() ?? '';
    _apiKeyCtrl.clear();
    _feedback = null;
    _discoveredById = const <String, DiscoveredModelView>{};
    unawaited(_refreshDiscoveredSilently(id));
  }

  @override
  void dispose() {
    _baseUrlCtrl.dispose();
    _apiKeyCtrl.dispose();
    _vertexProjectCtrl.dispose();
    _vertexLocationCtrl.dispose();
    super.dispose();
  }

  Future<void> _saveBaseUrl(ProviderSettingsView p) async {
    setState(() {
      _saving = true;
      _feedback = null;
    });
    try {
      final baseUrl = _baseUrlCtrl.text.trim();
      await widget.controller.patchSettings({
        'llm': {
          'providers': {
            p.id: {
              'kind': p.kind,
              'baseUrl': baseUrl,
              if (p.vertexProject != null && p.vertexProject!.isNotEmpty)
                'vertexProject': p.vertexProject,
              if (p.vertexLocation != null && p.vertexLocation!.isNotEmpty)
                'vertexLocation': p.vertexLocation,
              'authMode': p.authMode,
              'models': p.models,
              if (p.modelOverrides.isNotEmpty)
                'modelOverrides': {for (final e in p.modelOverrides.entries) e.key: e.value.toJson()},
            },
          },
        },
      });
      if (!mounted) return;
      setState(() {
        _saving = false;
        _discoveredById = const <String, DiscoveredModelView>{};
        _feedbackOk = true;
        _feedback = '服务地址已更新';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = '保存失败，请检查网络连接';
      });
    }
  }

  Future<void> _saveApiKey(ProviderSettingsView p) async {
    final key = _apiKeyCtrl.text.trim();
    if (key.isEmpty) {
      setState(() {
        _feedbackOk = false;
        _feedback = '请先输入新的 API 密钥';
      });
      return;
    }
    setState(() {
      _saving = true;
      _feedback = null;
    });
    try {
      await widget.controller.patchSettings({
        'credentials': {
          p.id: {'apiKey': key},
        },
      });
      if (!mounted) return;
      _apiKeyCtrl.clear();
      setState(() {
        _saving = false;
        _discoveredById = const <String, DiscoveredModelView>{};
        _feedbackOk = true;
        _feedback = 'API 密钥已更新并安全存储';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = '密钥更新失败';
      });
    }
  }

  Future<void> _testConnection(ProviderSettingsView p) async {
    final testModel = p.models.isNotEmpty
        ? p.models.first
        : (widget.snap?.chatSlot?.provider == p.id ? widget.snap!.chatSlot!.model : '');
    if (testModel.isEmpty) {
      setState(() {
        _feedbackOk = false;
        _feedback = '请先为该服务商添加至少一个模型再测连通';
      });
      return;
    }
    setState(() {
      _testing = true;
      _feedback = null;
    });
    try {
      final res = await widget.controller.testLlmModel(provider: p.id, model: testModel);
      if (!mounted || res == null) return;
      setState(() {
        _testing = false;
        _feedbackOk = res.ok;
        _feedback = res.ok ? '连通正常 · ${res.latencyMs} ms ($testModel)' : (res.error ?? '连通测试失败');
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _testing = false;
        _feedbackOk = false;
        _feedback = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _testing = false;
        _feedbackOk = false;
        _feedback = '连通测试失败';
      });
    }
  }

  Future<void> _probeCapabilities(ProviderSettingsView p, {String? targetModel}) async {
    final testModel = (targetModel != null && targetModel.trim().isNotEmpty)
        ? targetModel.trim()
        : (p.models.isNotEmpty
            ? p.models.first
            : (widget.snap?.chatSlot?.provider == p.id ? widget.snap!.chatSlot!.model : ''));
    if (testModel.isEmpty) {
      setState(() {
        _feedbackOk = false;
        _feedback = '请先为该服务商添加至少一个模型再探测能力';
      });
      return;
    }
    setState(() {
      _probing = true;
      _feedback = null;
    });
    try {
      final res = await widget.controller.testLlmModel(
        provider: p.id,
        model: testModel,
        probe: const <String>['text', 'image', 'audio', 'video'],
        force: true,
      );
      if (!mounted || res == null) return;
      final refreshed = await widget.controller
          .loadLlmModels(provider: p.id)
          .catchError((_) => const <DiscoveredModelView>[]);
      if (!mounted) return;
      final summaryBits = <String>[];
      for (final entry in const [('image', '图'), ('audio', '音'), ('video', '视')]) {
        final cap = res.capabilities[entry.$1];
        if (cap == null) continue;
        final label = _probeVerdictShortLabel(cap);
        summaryBits.add('${entry.$2}:$label');
      }
      final dropDetails = res.capabilities.entries
          .where((e) => e.value.verdict == 'silently_dropped' && (e.value.detail?.isNotEmpty ?? false))
          .map((e) => '${_modalityShortLabel(e.key)}：${e.value.detail}')
          .join('；');
      setState(() {
        _probing = false;
        if (refreshed.isNotEmpty) {
          _discoveredById = {for (final m in refreshed) m.id: m};
        }
        _feedbackOk = res.ok;
        if (!res.ok) {
          _feedback = res.error ?? '多模态能力探测失败';
        } else {
          final base = '能力探测完成 · ${res.latencyMs} ms ($testModel)${summaryBits.isNotEmpty ? ' · ${summaryBits.join(' / ')}' : ''}';
          _feedback = dropDetails.isNotEmpty ? '$base\n$dropDetails' : base;
        }
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _probing = false;
        _feedbackOk = false;
        _feedback = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _probing = false;
        _feedbackOk = false;
        _feedback = '多模态能力探测失败';
      });
    }
  }

  Future<void> _discoverModels(ProviderSettingsView p) async {
    setState(() {
      _discovering = true;
      _feedback = null;
    });
    try {
      final list = await widget.controller.loadLlmModels(provider: p.id);
      if (!mounted) return;
      setState(() {
        _discovering = false;
        _discoveredById = {for (final m in list) m.id: m};
        _feedbackOk = true;
        _feedback = '已获取 ${list.length} 个模型及其上下文/模态信息';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _discovering = false;
        _feedbackOk = false;
        _feedback = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _discovering = false;
        _feedbackOk = false;
        _feedback = '拉取模型列表失败';
      });
    }
  }

  Future<void> _saveVertexGcp(ProviderSettingsView p) async {
    setState(() {
      _saving = true;
      _feedback = null;
    });
    try {
      final project = _vertexProjectCtrl.text.trim();
      final location = _vertexLocationCtrl.text.trim();
      await widget.controller.patchSettings({
        'llm': {
          'providers': {
            p.id: {
              'kind': p.kind,
              if (p.baseUrl != null && p.baseUrl!.isNotEmpty) 'baseUrl': p.baseUrl,
              if (project.isNotEmpty) 'vertexProject': project,
              if (location.isNotEmpty) 'vertexLocation': location,
              'authMode': p.authMode,
              'models': p.models,
              if (p.modelOverrides.isNotEmpty)
                'modelOverrides': {for (final e in p.modelOverrides.entries) e.key: e.value.toJson()},
            },
          },
        },
      });
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = true;
        _feedback = 'GCP Vertex 参数已更新';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = '保存失败，请检查网络连接';
      });
    }
  }

  Future<void> _updateProviderModels(ProviderSettingsView p, List<String> nextModels) async {
    await widget.controller.patchSettings({
      'llm': {
        'providers': {
          p.id: {
            'kind': p.kind,
            if (p.baseUrl != null && p.baseUrl!.isNotEmpty) 'baseUrl': p.baseUrl,
            if (p.vertexProject != null && p.vertexProject!.isNotEmpty)
              'vertexProject': p.vertexProject,
            if (p.vertexLocation != null && p.vertexLocation!.isNotEmpty)
              'vertexLocation': p.vertexLocation,
            'authMode': p.authMode,
            'models': nextModels,
            if (p.modelOverrides.isNotEmpty)
              'modelOverrides': {for (final e in p.modelOverrides.entries) e.key: e.value.toJson()},
          },
        },
      },
    });
  }

  Future<void> _openAddModelDialog(ProviderSettingsView p) async {
    final added = await showDialog<String>(
      context: context,
      builder: (_) => _AddModelDialog(
        provider: p,
        controller: widget.controller,
        initialDiscovered: _discoveredById,
        onDiscovered: (map) {
          if (!mounted) return;
          setState(() => _discoveredById = map);
        },
      ),
    );
    if (added != null && added.isNotEmpty && !p.models.contains(added)) {
      await _updateProviderModels(p, [...p.models, added]);
    }
  }

  Future<void> _openModelOverrideDialog(ProviderSettingsView p, String modelId) async {
    final discovered = _discoveredById[modelId];
    final existing = p.modelOverrides[modelId];
    await showDialog<void>(
      context: context,
      builder: (_) => _ModelMetadataOverrideDialog(
        provider: p,
        modelId: modelId,
        discovered: discovered,
        existing: existing,
        controller: widget.controller,
        onProbed: () => unawaited(_refreshDiscoveredSilently(p.id)),
      ),
    );
  }

  Future<void> _refreshDiscoveredSilently(String providerId) async {
    try {
      final list = await widget.controller.loadLlmModels(provider: providerId);
      if (!mounted || _selectedId != providerId) return;
      setState(() {
        _discoveredById = {for (final m in list) m.id: m};
      });
    } catch (_) {
      // 刷新失败静默忽略，不影响主界面
    }
  }

  Future<void> _openAddProviderDialog() async {
    final existingIds = (widget.snap?.providers.keys ?? const Iterable<String>.empty()).toSet();
    final createdId = await showDialog<String>(
      context: context,
      builder: (_) => _AddProviderDialog(
        controller: widget.controller,
        existingProviderIds: existingIds,
      ),
    );
    if (createdId != null && mounted) {
      setState(() {
        _selectedId = createdId;
        _syncInputsFor(createdId);
      });
    }
  }

  Future<void> _startOAuthLogin(String kind, {String? providerId}) async {
    final authedId = await showDialog<String>(
      context: context,
      barrierDismissible: false,
      builder: (_) => OAuthLoginDialog(
        controller: widget.controller,
        kind: kind,
        providerId: providerId,
      ),
    );
    if (authedId != null && mounted) {
      setState(() {
        _selectedId = authedId;
        _syncInputsFor(authedId);
        _feedbackOk = true;
        _feedback = '官方账号授权成功，已安全保存凭证';
      });
    }
  }

  Future<void> _disconnectOAuth(ProviderSettingsView p) async {
    setState(() {
      _saving = true;
      _feedback = null;
    });
    try {
      await widget.controller.disconnectLlmOAuth(p.id);
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = true;
        _feedback = '已断开官方账号授权';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedbackOk = false;
        _feedback = '断开授权失败，请检查网络连接';
      });
    }
  }

  Future<void> _deleteProvider(ProviderSettingsView p) async {
    await widget.controller.patchSettings({
      'llm': {
        'deleteProviderIds': [p.id],
      },
    });
    if (mounted) {
      setState(() => _ensureSelection());
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final snap = widget.snap;
    final providers = snap?.providers ?? const <String, ProviderSettingsView>{};
    final selected = _selectedId != null ? providers[_selectedId] : null;
    final isChatProvider = selected != null && snap?.chatSlot?.provider == selected.id;

    Widget buildProviderList() {
      return _SurfaceBox(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            for (var i = 0; i < providers.length; i++) ...[
              if (i > 0) Divider(height: 1, color: colors.hairline),
              Builder(
                builder: (context) {
                  final p = providers.values.elementAt(i);
                  final active = p.id == _selectedId;
                  final configured = p.authStatus == 'configured';
                  final isDefault = snap?.chatSlot?.provider == p.id;
                  return InkWell(
                    key: Key('provider_item_${p.id}'),
                    onTap: () => setState(() {
                      _selectedId = p.id;
                      _syncInputsFor(p.id);
                    }),
                    child: Container(
                      color: active ? colors.accentSoft : Colors.transparent,
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      child: Row(
                        children: [
                          Expanded(
                            child: Text(
                              p.id,
                              style: TextStyle(
                                fontSize: 13,
                                fontWeight: active ? FontWeight.w600 : FontWeight.w400,
                                color: colors.inkDeep,
                              ),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          if (isDefault) ...[
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                              decoration: BoxDecoration(
                                color: colors.mineralCanvas,
                                borderRadius: BorderRadius.circular(5),
                                border: Border.all(color: colors.hairline),
                              ),
                              child: Text('主', style: TextStyle(fontSize: 10, color: colors.inkQuiet)),
                            ),
                            const SizedBox(width: 6),
                          ],
                          Container(
                            width: 7,
                            height: 7,
                            decoration: BoxDecoration(
                              shape: BoxShape.circle,
                              color: configured ? colors.statusSuccess : colors.hairlineWarm,
                            ),
                          ),
                        ],
                      ),
                    ),
                  );
                },
              ),
            ],
            if (providers.isNotEmpty) Divider(height: 1, color: colors.hairline),
            InkWell(
              key: const Key('add_provider_button'),
              onTap: () => unawaited(_openAddProviderDialog()),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                child: Row(
                  children: [
                    Icon(PhosphorIconsLight.plus, size: 14, color: colors.accent),
                    const SizedBox(width: 6),
                    Text('添加服务商', style: TextStyle(fontSize: 12.5, color: colors.accent)),
                  ],
                ),
              ),
            ),
          ],
        ),
      );
    }

    Widget buildDetail(ProviderSettingsView p) {
      final configured = p.authStatus == 'configured';
      final modelSet = <String>[
        ...p.models,
        if (snap?.chatSlot?.provider == p.id &&
            snap!.chatSlot!.model.isNotEmpty &&
            !p.models.contains(snap.chatSlot!.model))
          snap.chatSlot!.model,
      ];
      return _SurfaceBox(
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Text(p.id, style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: colors.inkDeep)),
                            const SizedBox(width: 6),
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                              decoration: BoxDecoration(
                                color: colors.mineralCanvas,
                                borderRadius: BorderRadius.circular(5),
                                border: Border.all(color: colors.hairline),
                              ),
                              child: Text(p.kind, style: PsyberTheme.monoStyle.copyWith(fontSize: 10.5, color: colors.inkQuiet)),
                            ),
                          ],
                        ),
                        const SizedBox(height: 3),
                        Row(
                          children: [
                            Container(
                              width: 6.5,
                              height: 6.5,
                              decoration: BoxDecoration(
                                shape: BoxShape.circle,
                                color: configured ? colors.statusSuccess : colors.thresholdAmber,
                              ),
                            ),
                            const SizedBox(width: 5),
                            Text(
                              p.authMode == 'oauth'
                                  ? (configured
                                      ? (p.kind == 'openai'
                                          ? '已通过官方账号授权（自动续期）'
                                          : '已通过官方账号授权')
                                      : '官方账号授权已断开')
                                  : (configured ? '密钥已配置' : '尚未配置密钥'),
                              style: TextStyle(fontSize: 11.5, color: configured ? colors.statusSuccess : colors.thresholdAmber),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                  if (!isChatProvider && providers.length > 1)
                    IconButton(
                      icon: Icon(PhosphorIconsLight.trash, size: 16, color: colors.dangerInk),
                      tooltip: '移除服务商',
                      onPressed: () => unawaited(_deleteProvider(p)),
                    ),
                ],
              ),
              const SizedBox(height: 12),
              Text(
                p.kind == 'google-vertex' ? '自定义端点（可选，留空走官方 Vertex）' : '服务地址',
                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: colors.inkDeep),
              ),
              const SizedBox(height: 6),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _baseUrlCtrl,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                      decoration: InputDecoration(
                        hintText: p.kind == 'google-vertex'
                            ? '留空默认走官方 Vertex AI v1'
                            : (_defaultBaseUrlForKind(p.kind).isNotEmpty
                                ? _defaultBaseUrlForKind(p.kind)
                                : 'https://api.example.com/v1'),
                        isDense: true,
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  OutlinedButton(
                    onPressed: _saving ? null : () => unawaited(_saveBaseUrl(p)),
                    child: const Text('更新', style: TextStyle(fontSize: 12)),
                  ),
                ],
              ),
              if (supportsOfficialOAuth(p.kind)) ...[
                const SizedBox(height: 12),
                Text('官方账号授权', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: colors.inkDeep)),
                const SizedBox(height: 6),
                Wrap(
                  spacing: 8,
                  runSpacing: 6,
                  children: [
                    OutlinedButton.icon(
                      key: Key('provider_oauth_login_${p.id}'),
                      onPressed: _saving
                          ? null
                          : () => unawaited(_startOAuthLogin(p.kind, providerId: p.id)),
                      icon: const Icon(PhosphorIconsLight.signIn, size: 14),
                      label: Text(
                        p.authMode == 'oauth' && configured
                            ? '重新授权'
                            : (p.kind == 'openai' ? '使用 ChatGPT 账号授权' : '使用 OpenRouter 账号授权'),
                        style: const TextStyle(fontSize: 12),
                      ),
                    ),
                    if (p.authMode == 'oauth' && configured)
                      TextButton(
                        key: Key('provider_oauth_disconnect_${p.id}'),
                        onPressed: _saving ? null : () => unawaited(_disconnectOAuth(p)),
                        child: Text('断开授权', style: TextStyle(fontSize: 12, color: colors.dangerInk)),
                      ),
                  ],
                ),
              ],
              const SizedBox(height: 12),
              Text(
                p.kind == 'google-vertex'
                    ? 'Vertex Express API Key'
                    : (p.authMode == 'oauth' ? 'API 密钥（可选，填入将切换为手动 Key）' : 'API 密钥'),
                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: colors.inkDeep),
              ),
              const SizedBox(height: 6),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _apiKeyCtrl,
                      obscureText: _obscureKey,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                      decoration: InputDecoration(
                        hintText: configured
                            ? '填入新的密钥才会覆盖'
                            : (p.kind == 'google-vertex'
                                ? '请输入 Vertex Express API Key'
                                : '请输入 API Key'),
                        isDense: true,
                        suffixIcon: IconButton(
                          icon: Icon(_obscureKey ? PhosphorIconsLight.eyeSlash : PhosphorIconsLight.eye, size: 16),
                          onPressed: () => setState(() => _obscureKey = !_obscureKey),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  OutlinedButton(
                    onPressed: _saving ? null : () => unawaited(_saveApiKey(p)),
                    child: const Text('更新', style: TextStyle(fontSize: 12)),
                  ),
                ],
              ),
              if (p.kind == 'google-vertex') ...[
                const SizedBox(height: 12),
                Text(
                  'GCP ADC 参数（可选，未填 Express Key 时走本机 gcloud 凭证）',
                  style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: colors.inkDeep),
                ),
                const SizedBox(height: 6),
                Row(
                  children: [
                    Expanded(
                      child: TextField(
                        key: Key('provider_vertex_project_${p.id}'),
                        controller: _vertexProjectCtrl,
                        style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                        decoration: const InputDecoration(
                          labelText: 'Project ID',
                          hintText: 'my-gcp-project',
                          isDense: true,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    SizedBox(
                      width: 128,
                      child: TextField(
                        key: Key('provider_vertex_location_${p.id}'),
                        controller: _vertexLocationCtrl,
                        style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                        decoration: const InputDecoration(
                          labelText: 'Location',
                          hintText: 'global',
                          isDense: true,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    OutlinedButton(
                      onPressed: _saving ? null : () => unawaited(_saveVertexGcp(p)),
                      child: const Text('更新', style: TextStyle(fontSize: 12)),
                    ),
                  ],
                ),
              ],
              const SizedBox(height: 6),
              Wrap(
                spacing: 8,
                runSpacing: 4,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  TextButton(
                    key: const Key('test_llm_button'),
                    style: TextButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    onPressed: (_testing || _probing) ? null : () => unawaited(_testConnection(p)),
                    child: Text(_testing ? '检测中…' : '检测连接', style: const TextStyle(fontSize: 12)),
                  ),
                  TextButton(
                    key: const Key('probe_provider_capabilities_button'),
                    style: TextButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    onPressed: (_testing || _probing) ? null : () => unawaited(_probeCapabilities(p)),
                    child: Text(_probing ? '探测中…' : '探测图/音能力', style: const TextStyle(fontSize: 12)),
                  ),
                ],
              ),
              if (_feedback != null) ...[
                const SizedBox(height: 4),
                Text(
                  _feedback!,
                  style: TextStyle(fontSize: 11.5, color: _feedbackOk ? colors.statusSuccess : colors.dangerInk),
                ),
              ],
              const SizedBox(height: 12),
              Row(
                children: [
                  Text('模型', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: colors.inkDeep)),
                  const Spacer(),
                  TextButton(
                    onPressed: _discovering ? null : () => unawaited(_discoverModels(p)),
                    style: TextButton.styleFrom(padding: const EdgeInsets.symmetric(horizontal: 6), minimumSize: Size.zero),
                    child: Text(_discovering ? '拉取中…' : '拉取能力信息', style: const TextStyle(fontSize: 11.5)),
                  ),
                  const SizedBox(width: 4),
                  OutlinedButton(
                    onPressed: () => unawaited(_openAddModelDialog(p)),
                    style: OutlinedButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    child: const Text('添加模型', style: TextStyle(fontSize: 11.5)),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              if (modelSet.isEmpty)
                Text('暂未登记模型，点击「添加模型」或「拉取能力信息」后即可在模型配置页分配。', style: TextStyle(fontSize: 12, color: colors.inkQuiet))
              else
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    for (final modelId in modelSet)
                      Builder(
                        builder: (context) {
                          final ov = p.modelOverrides[modelId];
                          final disc = _discoveredById[modelId];
                          final ctx = ov?.contextWindow ?? disc?.contextWindow;
                          final caps = disc?.resolvedCapabilities;
                          final mods = ov?.inputModalities ?? disc?.inputModalities ?? const <String>[];
                          final capBadges = <Widget>[];
                          if (caps != null) {
                            for (final mod in const ['image', 'audio', 'video']) {
                              final st = caps.modality(mod);
                              if (st.isSupported || (st.isProbed && st.isUnsupported)) {
                                capBadges.add(_CapabilityMiniBadge(modality: mod, state: st));
                              }
                            }
                          } else {
                            if (mods.contains('image')) {
                              capBadges.add(
                                const _CapabilityMiniBadge(
                                  modality: 'image',
                                  state: ModalityCapabilityView(status: 'supported', source: 'catalog'),
                                ),
                              );
                            }
                            if (mods.contains('audio')) {
                              capBadges.add(
                                const _CapabilityMiniBadge(
                                  modality: 'audio',
                                  state: ModalityCapabilityView(status: 'supported', source: 'catalog'),
                                ),
                              );
                            }
                            if (mods.contains('video')) {
                              capBadges.add(
                                const _CapabilityMiniBadge(
                                  modality: 'video',
                                  state: ModalityCapabilityView(status: 'supported', source: 'catalog'),
                                ),
                              );
                            }
                          }
                          final metaBits = <String>[
                            if (ctx != null) _formatTokenCount(ctx),
                            if (ov != null) '已覆写',
                          ];
                          return InkWell(
                            borderRadius: BorderRadius.circular(8),
                            onTap: () => unawaited(_openModelOverrideDialog(p, modelId)),
                            child: Container(
                              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
                              decoration: BoxDecoration(
                                color: colors.mineralCanvas,
                                borderRadius: BorderRadius.circular(8),
                                border: Border.all(color: ov != null ? colors.accentBorder : colors.hairline),
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Text(modelId, style: PsyberTheme.monoStyle.copyWith(fontSize: 11.5, color: colors.inkDeep)),
                                  if (metaBits.isNotEmpty) ...[
                                    const SizedBox(width: 5),
                                    Text(metaBits.join('·'), style: TextStyle(fontSize: 10, color: colors.inkQuiet)),
                                  ],
                                  if (capBadges.isNotEmpty) ...[
                                    const SizedBox(width: 5),
                                    ...capBadges.expand((w) => [w, const SizedBox(width: 3)]).take(capBadges.length * 2 - 1),
                                  ],
                                  if (p.models.contains(modelId)) ...[
                                    const SizedBox(width: 4),
                                    GestureDetector(
                                      onTap: () => unawaited(
                                        _updateProviderModels(p, p.models.where((m) => m != modelId).toList()),
                                      ),
                                      child: Icon(PhosphorIconsLight.x, size: 12, color: colors.inkFaint),
                                    ),
                                  ],
                                ],
                              ),
                            ),
                          );
                        },
                      ),
                  ],
                ),
              const SizedBox(height: 8),
              Text(
                '点击任意模型标签可手动覆盖上下文长度、最大输出或识图/音频/视频能力（优先级高于 models.dev 自动匹配）。',
                style: TextStyle(fontSize: 11, color: colors.inkFaint),
              ),
            ],
          ),
        ),
      );
    }

    return LayoutBuilder(
      builder: (context, constraints) {
        final wide = constraints.maxWidth >= 500;
        if (providers.isEmpty) {
          return ListView(
            padding: const EdgeInsets.all(20),
            children: [
              _SurfaceBox(
                child: Padding(
                  padding: const EdgeInsets.all(18),
                  child: Column(
                    children: [
                      Text('尚未添加模型服务商', style: TextStyle(fontSize: 14, fontWeight: FontWeight.w500, color: colors.inkDeep)),
                      const SizedBox(height: 6),
                      Text(
                        '支持官方合规账号一键授权，或手动填写任意兼容 API Key。',
                        style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                      ),
                      const SizedBox(height: 12),
                      Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        alignment: WrapAlignment.center,
                        children: [
                          FilledButton.icon(
                            key: const Key('oauth_quick_openai'),
                            onPressed: () => unawaited(_startOAuthLogin('openai')),
                            icon: const Icon(PhosphorIconsLight.signIn, size: 15),
                            label: const Text('使用 ChatGPT 账号登录'),
                          ),
                          OutlinedButton.icon(
                            key: const Key('oauth_quick_openrouter'),
                            onPressed: () => unawaited(_startOAuthLogin('openrouter')),
                            icon: const Icon(PhosphorIconsLight.key, size: 15),
                            label: const Text('使用 OpenRouter 账号登录'),
                          ),
                          OutlinedButton.icon(
                            key: const Key('add_provider_button'),
                            onPressed: () => unawaited(_openAddProviderDialog()),
                            icon: const Icon(PhosphorIconsLight.plus, size: 15),
                            label: const Text('手动添加服务商'),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
            ],
          );
        }
        if (wide) {
          return ListView(
            padding: const EdgeInsets.all(18),
            children: [
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SizedBox(width: 168, child: buildProviderList()),
                  const SizedBox(width: 12),
                  Expanded(child: selected != null ? buildDetail(selected) : const SizedBox.shrink()),
                ],
              ),
            ],
          );
        }
        return ListView(
          padding: const EdgeInsets.all(16),
          children: [
            buildProviderList(),
            const SizedBox(height: 12),
            if (selected != null) buildDetail(selected),
          ],
        );
      },
    );
  }
}

class _AddModelDialog extends StatefulWidget {
  const _AddModelDialog({
    required this.provider,
    required this.controller,
    required this.initialDiscovered,
    required this.onDiscovered,
  });

  final ProviderSettingsView provider;
  final AppController controller;
  final Map<String, DiscoveredModelView> initialDiscovered;
  final ValueChanged<Map<String, DiscoveredModelView>> onDiscovered;

  @override
  State<_AddModelDialog> createState() => _AddModelDialogState();
}

class _AddModelDialogState extends State<_AddModelDialog> {
  final _ctrl = TextEditingController();
  late Map<String, DiscoveredModelView> _discovered;
  bool _loading = false;
  String? _loadError;

  @override
  void initState() {
    super.initState();
    _discovered = Map<String, DiscoveredModelView>.from(widget.initialDiscovered);
    unawaited(_fetchModels());
  }

  Future<void> _fetchModels() async {
    setState(() {
      _loading = true;
      _loadError = null;
    });
    try {
      final list = await widget.controller.loadLlmModels(provider: widget.provider.id);
      if (!mounted) return;
      final map = {for (final m in list) m.id: m};
      setState(() {
        _discovered = map;
        _loading = false;
      });
      widget.onDiscovered(map);
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _loadError = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _loadError = '拉取模型列表失败，可直接手动输入模型 ID';
      });
    }
  }

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final p = widget.provider;
    final query = _ctrl.text.trim().toLowerCase();
    final filtered = _discovered.values
        .where((m) => !p.models.contains(m.id))
        .where(
          (m) =>
              query.isEmpty ||
              m.id.toLowerCase().contains(query) ||
              m.name.toLowerCase().contains(query),
        )
        .take(60)
        .toList(growable: false);

    return Dialog(
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 420),
        child: Padding(
          padding: const EdgeInsets.all(18),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      '添加模型到 ${p.id}',
                      style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: colors.inkDeep),
                    ),
                  ),
                  TextButton(
                    onPressed: _loading ? null : () => unawaited(_fetchModels()),
                    style: TextButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 6),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    child: Text(_loading ? '拉取中…' : '刷新列表', style: const TextStyle(fontSize: 11.5)),
                  ),
                ],
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _ctrl,
                autofocus: true,
                style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                decoration: const InputDecoration(
                  labelText: '模型 ID（支持输入关键词筛选下方列表）',
                  hintText: '例如 gemini-decision-1 / claude-sonnet-4-5',
                  isDense: true,
                ),
                onChanged: (_) => setState(() {}),
                onSubmitted: (v) => Navigator.of(context).pop(v.trim()),
              ),
              if (_loading && _discovered.isEmpty) ...[
                const SizedBox(height: 12),
                Row(
                  children: [
                    const SizedBox(
                      width: 13,
                      height: 13,
                      child: CircularProgressIndicator(strokeWidth: 1.8),
                    ),
                    const SizedBox(width: 8),
                    Text('正在拉取可用模型…', style: TextStyle(fontSize: 11.5, color: colors.inkQuiet)),
                  ],
                ),
              ] else if (_loadError != null && _discovered.isEmpty) ...[
                const SizedBox(height: 8),
                Text(_loadError!, style: TextStyle(fontSize: 11.5, color: colors.inkQuiet)),
              ] else if (_discovered.isNotEmpty) ...[
                const SizedBox(height: 10),
                Text(
                  '从已拉取列表点选（匹配 ${filtered.length} / ${_discovered.length}）：',
                  style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                ),
                const SizedBox(height: 6),
                ConstrainedBox(
                  constraints: const BoxConstraints(maxHeight: 180),
                  child: SingleChildScrollView(
                    child: Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: [
                        for (final m in filtered)
                          ActionChip(
                            label: Text(m.id, style: PsyberTheme.monoStyle.copyWith(fontSize: 11)),
                            onPressed: () => Navigator.of(context).pop(m.id),
                          ),
                      ],
                    ),
                  ),
                ),
              ],
              const SizedBox(height: 14),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: () => Navigator.of(context).pop(),
                    child: const Text('取消'),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    onPressed: () => Navigator.of(context).pop(_ctrl.text.trim()),
                    child: const Text('添加'),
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

class _ProviderPresetOption {
  const _ProviderPresetOption({
    required this.keyId,
    required this.kind,
    required this.defaultId,
    required this.title,
    required this.subtitle,
    required this.badge,
    required this.modelHint,
    this.isCustom = false,
  });

  final String keyId;
  final String kind;
  final String defaultId;
  final String title;
  final String subtitle;
  final String badge;
  final String modelHint;
  final bool isCustom;
}

const List<_ProviderPresetOption> _officialApiKeyProviderPresets = [
  _ProviderPresetOption(
    keyId: 'anthropic',
    kind: 'anthropic',
    defaultId: 'anthropic',
    title: 'Anthropic',
    subtitle: 'Claude 官方接口',
    badge: 'A\\',
    modelHint: '例如 claude-sonnet-4-5',
  ),
  _ProviderPresetOption(
    keyId: 'openai',
    kind: 'openai',
    defaultId: 'openai',
    title: 'OpenAI',
    subtitle: 'GPT / o 系列官方接口',
    badge: 'OA',
    modelHint: '例如 gpt-4o',
  ),
  _ProviderPresetOption(
    keyId: 'google',
    kind: 'google',
    defaultId: 'google',
    title: 'Google Gemini',
    subtitle: 'AI Studio · 含免费额度',
    badge: 'G',
    modelHint: '例如 gemini-2.5-flash',
  ),
  _ProviderPresetOption(
    keyId: 'google_vertex',
    kind: 'google-vertex',
    defaultId: 'vertex',
    title: 'Google Vertex AI',
    subtitle: 'Express Key / GCP ADC',
    badge: 'VX',
    modelHint: '例如 gemini-2.5-flash',
  ),
];

const _ProviderPresetOption _customCompatProviderPreset = _ProviderPresetOption(
  keyId: 'openai_compat',
  kind: 'openai-compat',
  defaultId: 'custom',
  title: 'OpenAI 兼容接口',
  subtitle: 'DeepSeek / 硅基流动 / OneAPI / 本地 Ollama 等',
  badge: '+',
  modelHint: '例如 deepseek-chat',
  isCustom: true,
);

class _AddProviderDialog extends StatefulWidget {
  const _AddProviderDialog({
    required this.controller,
    this.existingProviderIds = const <String>{},
  });

  final AppController controller;
  final Set<String> existingProviderIds;

  @override
  State<_AddProviderDialog> createState() => _AddProviderDialogState();
}

class _AddProviderDialogState extends State<_AddProviderDialog> {
  final _idCtrl = TextEditingController();
  final _baseUrlCtrl = TextEditingController();
  final _apiKeyCtrl = TextEditingController();
  final _modelCtrl = TextEditingController();
  final _vertexProjectCtrl = TextEditingController();
  final _vertexLocationCtrl = TextEditingController();

  _ProviderPresetOption? _selectedPreset;
  bool _obscureKey = true;
  bool _showAdvanced = false;
  bool _saving = false;
  String? _err;

  @override
  void dispose() {
    _idCtrl.dispose();
    _baseUrlCtrl.dispose();
    _apiKeyCtrl.dispose();
    _modelCtrl.dispose();
    _vertexProjectCtrl.dispose();
    _vertexLocationCtrl.dispose();
    super.dispose();
  }

  String _suggestUniqueId(String base) {
    if (!widget.existingProviderIds.contains(base)) return base;
    var index = 2;
    while (widget.existingProviderIds.contains('$base-$index')) {
      index += 1;
    }
    return '$base-$index';
  }

  void _selectPreset(_ProviderPresetOption preset) {
    setState(() {
      _selectedPreset = preset;
      _idCtrl.text = preset.isCustom ? '' : _suggestUniqueId(preset.defaultId);
      _baseUrlCtrl.text = _defaultBaseUrlForKind(preset.kind);
      _apiKeyCtrl.clear();
      _modelCtrl.clear();
      _vertexProjectCtrl.clear();
      _vertexLocationCtrl.clear();
      _showAdvanced = false;
      _obscureKey = true;
      _err = null;
    });
  }

  Future<void> _launchOAuth(String kind) async {
    if (_saving) return;
    final nav = Navigator.of(context);
    final authedId = await showDialog<String>(
      context: context,
      barrierDismissible: false,
      builder: (_) => OAuthLoginDialog(
        controller: widget.controller,
        kind: kind,
      ),
    );
    if (authedId != null && mounted) {
      nav.pop(authedId);
    }
  }

  Future<void> _save() async {
    final preset = _selectedPreset;
    if (preset == null) return;
    final id = _idCtrl.text.trim();
    if (id.isEmpty) {
      setState(() => _err = '请填写服务商标识 ID（如 deepseek / siliconflow / vertex）');
      return;
    }
    final baseUrl = _baseUrlCtrl.text.trim();
    if (preset.kind == 'openai-compat' && baseUrl.isEmpty) {
      setState(() => _err = '兼容接口请填写服务地址 Base URL');
      return;
    }
    setState(() {
      _saving = true;
      _err = null;
    });
    try {
      final initModel = _modelCtrl.text.trim();
      final key = _apiKeyCtrl.text.trim();
      final vertexProject = _vertexProjectCtrl.text.trim();
      final vertexLocation = _vertexLocationCtrl.text.trim();
      await widget.controller.patchSettings({
        'llm': {
          'providers': {
            id: {
              'kind': preset.kind,
              if (baseUrl.isNotEmpty) 'baseUrl': baseUrl,
              if (preset.kind == 'google-vertex' && vertexProject.isNotEmpty)
                'vertexProject': vertexProject,
              if (preset.kind == 'google-vertex' && vertexLocation.isNotEmpty)
                'vertexLocation': vertexLocation,
              'authMode': 'api_key',
              if (initModel.isNotEmpty) 'models': [initModel],
            },
          },
        },
        if (key.isNotEmpty)
          'credentials': {
            id: {'apiKey': key},
          },
      });
      if (mounted) Navigator.of(context).pop(id);
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _err = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _err = '添加失败，请检查网络连接';
      });
    }
  }

  Widget _buildPickerCard({
    required Key cardKey,
    required String title,
    required String subtitle,
    required Widget trailing,
    required VoidCallback onTap,
  }) {
    final colors = context.colors;
    return Material(
      color: colors.mineralCanvas,
      borderRadius: BorderRadius.circular(11),
      child: InkWell(
        key: cardKey,
        borderRadius: BorderRadius.circular(11),
        onTap: _saving ? null : onTap,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(11),
            border: Border.all(color: colors.hairline),
          ),
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      title,
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                        color: colors.inkDeep,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    const SizedBox(height: 2.5),
                    Text(
                      subtitle,
                      style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              trailing,
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildBadgeBox({required Widget child, bool accent = false}) {
    final colors = context.colors;
    return Container(
      width: 30,
      height: 30,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: accent ? colors.accentSoft : colors.letterSurface,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: accent ? colors.accentBorder : colors.hairline),
      ),
      child: child,
    );
  }

  Widget _buildTwoColPair({required Widget left, required Widget right, required bool twoCols}) {
    if (!twoCols) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          left,
          const SizedBox(height: 8),
          right,
        ],
      );
    }
    return Row(
      children: [
        Expanded(child: left),
        const SizedBox(width: 8),
        Expanded(child: right),
      ],
    );
  }

  Widget _buildStep1Picker(BuildContext context) {
    final colors = context.colors;
    return LayoutBuilder(
      builder: (context, constraints) {
        final twoCols = constraints.maxWidth >= 380;
        return Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    '添加模型服务商',
                    style: PsyberTheme.editorialSerif.copyWith(
                      fontSize: 16.5,
                      fontWeight: FontWeight.w500,
                      color: colors.inkDeep,
                    ),
                  ),
                ),
                IconButton(
                  icon: const Icon(PhosphorIconsLight.x, size: 17),
                  tooltip: '关闭',
                  padding: EdgeInsets.zero,
                  constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                  onPressed: () => Navigator.of(context).pop(),
                ),
              ],
            ),
            const SizedBox(height: 12),
            Text(
              '账号一键授权（OAuth）',
              style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: colors.inkQuiet),
            ),
            const SizedBox(height: 7),
            _buildTwoColPair(
              twoCols: twoCols,
              left: _buildPickerCard(
                cardKey: const Key('add_provider_oauth_openai'),
                title: 'ChatGPT 账号',
                subtitle: 'OpenAI 官方 OAuth · 自动续期',
                trailing: _buildBadgeBox(
                  accent: true,
                  child: Icon(PhosphorIconsLight.signIn, size: 15, color: colors.inkDeep),
                ),
                onTap: () => unawaited(_launchOAuth('openai')),
              ),
              right: _buildPickerCard(
                cardKey: const Key('add_provider_oauth_openrouter'),
                title: 'OpenRouter 账号',
                subtitle: '官方 OAuth PKCE · 免填 Key',
                trailing: _buildBadgeBox(
                  accent: true,
                  child: Icon(PhosphorIconsLight.key, size: 15, color: colors.inkDeep),
                ),
                onTap: () => unawaited(_launchOAuth('openrouter')),
              ),
            ),
            const SizedBox(height: 14),
            Text(
              '官方 API Key',
              style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: colors.inkQuiet),
            ),
            const SizedBox(height: 7),
            _buildTwoColPair(
              twoCols: twoCols,
              left: _buildOfficialPresetCard(_officialApiKeyProviderPresets[0]),
              right: _buildOfficialPresetCard(_officialApiKeyProviderPresets[1]),
            ),
            const SizedBox(height: 8),
            _buildTwoColPair(
              twoCols: twoCols,
              left: _buildOfficialPresetCard(_officialApiKeyProviderPresets[2]),
              right: _buildOfficialPresetCard(_officialApiKeyProviderPresets[3]),
            ),
            const SizedBox(height: 14),
            Text(
              '自定义接口',
              style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: colors.inkQuiet),
            ),
            const SizedBox(height: 7),
            _buildPickerCard(
              cardKey: Key('add_provider_preset_${_customCompatProviderPreset.keyId}'),
              title: _customCompatProviderPreset.title,
              subtitle: _customCompatProviderPreset.subtitle,
              trailing: _buildBadgeBox(
                child: Icon(PhosphorIconsLight.plus, size: 15, color: colors.inkQuiet),
              ),
              onTap: () => _selectPreset(_customCompatProviderPreset),
            ),
          ],
        );
      },
    );
  }

  Widget _buildOfficialPresetCard(_ProviderPresetOption preset) {
    final colors = context.colors;
    return _buildPickerCard(
      cardKey: Key('add_provider_preset_${preset.keyId}'),
      title: preset.title,
      subtitle: preset.subtitle,
      trailing: _buildBadgeBox(
        child: Text(
          preset.badge,
          style: PsyberTheme.monoStyle.copyWith(
            fontSize: 11,
            fontWeight: FontWeight.w600,
            color: colors.inkDeep,
          ),
        ),
      ),
      onTap: () => _selectPreset(preset),
    );
  }

  Widget _buildStep2Form(BuildContext context, _ProviderPresetOption preset) {
    final colors = context.colors;
    final isVertex = preset.kind == 'google-vertex';
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            IconButton(
              key: const Key('add_provider_back_button'),
              icon: const Icon(PhosphorIconsLight.caretLeft, size: 18),
              tooltip: '返回重选',
              padding: EdgeInsets.zero,
              constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
              onPressed: _saving
                  ? null
                  : () => setState(() {
                        _selectedPreset = null;
                        _err = null;
                      }),
            ),
            const SizedBox(width: 4),
            Expanded(
              child: Text(
                preset.title,
                style: PsyberTheme.editorialSerif.copyWith(
                  fontSize: 16,
                  fontWeight: FontWeight.w500,
                  color: colors.inkDeep,
                ),
                overflow: TextOverflow.ellipsis,
              ),
            ),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
              decoration: BoxDecoration(
                color: colors.mineralCanvas,
                borderRadius: BorderRadius.circular(5),
                border: Border.all(color: colors.hairline),
              ),
              child: Text(
                preset.kind,
                style: PsyberTheme.monoStyle.copyWith(fontSize: 10.5, color: colors.inkQuiet),
              ),
            ),
          ],
        ),
        const SizedBox(height: 12),
        if (preset.isCustom) ...[
          TextField(
            key: const Key('add_provider_id_field'),
            controller: _idCtrl,
            autofocus: true,
            style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
            decoration: const InputDecoration(
              labelText: '服务商标识 ID',
              hintText: '例如 deepseek / siliconflow / ollama',
              isDense: true,
            ),
          ),
          const SizedBox(height: 10),
          TextField(
            key: const Key('add_provider_base_url_field'),
            controller: _baseUrlCtrl,
            style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
            decoration: const InputDecoration(
              labelText: '服务地址 Base URL',
              hintText: 'https://api.example.com/v1',
              isDense: true,
            ),
          ),
          const SizedBox(height: 10),
          TextField(
            key: const Key('add_provider_api_key_field'),
            controller: _apiKeyCtrl,
            obscureText: _obscureKey,
            style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
            decoration: InputDecoration(
              labelText: 'API 密钥（可选，本地模型可留空）',
              isDense: true,
              suffixIcon: IconButton(
                icon: Icon(_obscureKey ? PhosphorIconsLight.eyeSlash : PhosphorIconsLight.eye, size: 16),
                onPressed: () => setState(() => _obscureKey = !_obscureKey),
              ),
            ),
          ),
          const SizedBox(height: 10),
          TextField(
            key: const Key('add_provider_model_field'),
            controller: _modelCtrl,
            style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
            decoration: InputDecoration(
              labelText: '初始模型 ID（可选）',
              hintText: preset.modelHint,
              isDense: true,
            ),
          ),
        ] else ...[
          TextField(
            key: const Key('add_provider_api_key_field'),
            controller: _apiKeyCtrl,
            autofocus: true,
            obscureText: _obscureKey,
            style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
            decoration: InputDecoration(
              labelText: isVertex ? 'Vertex Express API Key' : 'API 密钥',
              hintText: isVertex ? '填写 Express API Key（或展开高级改用本机 ADC）' : '稍后也可在详情页补充',
              isDense: true,
              suffixIcon: IconButton(
                icon: Icon(_obscureKey ? PhosphorIconsLight.eyeSlash : PhosphorIconsLight.eye, size: 16),
                onPressed: () => setState(() => _obscureKey = !_obscureKey),
              ),
            ),
          ),
          const SizedBox(height: 10),
          TextField(
            key: const Key('add_provider_model_field'),
            controller: _modelCtrl,
            style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
            decoration: InputDecoration(
              labelText: '初始模型 ID（可选）',
              hintText: preset.modelHint,
              isDense: true,
            ),
          ),
          const SizedBox(height: 10),
          InkWell(
            key: const Key('add_provider_advanced_toggle'),
            borderRadius: BorderRadius.circular(6),
            onTap: () => setState(() => _showAdvanced = !_showAdvanced),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Row(
                children: [
                  Icon(
                    _showAdvanced ? PhosphorIconsLight.caretDown : PhosphorIconsLight.caretRight,
                    size: 13,
                    color: colors.inkQuiet,
                  ),
                  const SizedBox(width: 5),
                  Text(
                    isVertex
                        ? '高级设置（自定义 ID / 改用 GCP ADC / 端点）'
                        : '高级设置（自定义 ID / 反代地址）',
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                ],
              ),
            ),
          ),
          if (_showAdvanced) ...[
            const SizedBox(height: 8),
            TextField(
              key: const Key('add_provider_id_field'),
              controller: _idCtrl,
              style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
              decoration: InputDecoration(
                labelText: '服务商标识 ID',
                hintText: preset.defaultId,
                isDense: true,
              ),
            ),
            if (isVertex) ...[
              const SizedBox(height: 10),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      key: const Key('add_provider_vertex_project_field'),
                      controller: _vertexProjectCtrl,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                      decoration: const InputDecoration(
                        labelText: 'GCP Project ID（ADC）',
                        hintText: 'my-gcp-project',
                        isDense: true,
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  SizedBox(
                    width: 132,
                    child: TextField(
                      key: const Key('add_provider_vertex_location_field'),
                      controller: _vertexLocationCtrl,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                      decoration: const InputDecoration(
                        labelText: 'Location',
                        hintText: 'global',
                        isDense: true,
                      ),
                    ),
                  ),
                ],
              ),
            ],
            const SizedBox(height: 10),
            TextField(
              key: const Key('add_provider_base_url_field'),
              controller: _baseUrlCtrl,
              style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
              decoration: InputDecoration(
                labelText: isVertex ? '自定义端点 Base URL（可选）' : '服务地址 Base URL',
                hintText: isVertex
                    ? '留空默认走官方 Vertex AI v1'
                    : _defaultBaseUrlForKind(preset.kind),
                isDense: true,
              ),
            ),
          ],
        ],
        if (_err != null) ...[
          const SizedBox(height: 8),
          Text(_err!, style: TextStyle(fontSize: 12, color: colors.dangerInk)),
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
              key: const Key('add_provider_save_button'),
              onPressed: _saving ? null : () => unawaited(_save()),
              child: Text(_saving ? '保存中…' : '添加'),
            ),
          ],
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final preset = _selectedPreset;
    return Dialog(
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: BoxConstraints(maxWidth: preset == null ? 500 : 440),
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(20),
          child: preset == null ? _buildStep1Picker(context) : _buildStep2Form(context, preset),
        ),
      ),
    );
  }
}

class _ModelMetadataOverrideDialog extends StatefulWidget {
  const _ModelMetadataOverrideDialog({
    required this.provider,
    required this.modelId,
    required this.controller,
    this.discovered,
    this.existing,
    this.onProbed,
  });

  final ProviderSettingsView provider;
  final String modelId;
  final DiscoveredModelView? discovered;
  final ModelMetadataOverrideView? existing;
  final AppController controller;
  final VoidCallback? onProbed;

  @override
  State<_ModelMetadataOverrideDialog> createState() => _ModelMetadataOverrideDialogState();
}

class _ModelMetadataOverrideDialogState extends State<_ModelMetadataOverrideDialog> {
  late final TextEditingController _ctxCtrl;
  late final TextEditingController _outCtrl;
  late Set<String> _inputMods;
  late bool _reasoning;
  late bool _toolCall;
  bool _saving = false;
  bool _probing = false;
  String? _probeError;
  Map<String, ProbeCapabilityResult> _liveProbe = const <String, ProbeCapabilityResult>{};

  @override
  void initState() {
    super.initState();
    final ov = widget.existing;
    final disc = widget.discovered;
    _ctxCtrl = TextEditingController(text: (ov?.contextWindow ?? disc?.contextWindow)?.toString() ?? '');
    _outCtrl = TextEditingController(text: (ov?.maxTokens ?? disc?.maxTokens)?.toString() ?? '');
    _inputMods = Set<String>.from(ov?.inputModalities ?? disc?.inputModalities ?? const ['text']);
    _reasoning = ov?.reasoning ?? disc?.reasoning ?? false;
    _toolCall = ov?.toolCall ?? disc?.toolCall ?? true;
  }

  @override
  void dispose() {
    _ctxCtrl.dispose();
    _outCtrl.dispose();
    super.dispose();
  }

  ModalityCapabilityView? _codeLimitFallbackForKind(String kind, String mod) {
    if ((kind == 'anthropic' || kind == 'openai') && (mod == 'audio' || mod == 'video')) {
      return const ModalityCapabilityView(
        status: 'unsupported',
        source: 'code_limit',
        reason: '当前协议路线暂不支持该模态',
      );
    }
    if ((kind == 'openai-compat' || kind == 'openrouter') && mod == 'video') {
      return const ModalityCapabilityView(
        status: 'unsupported',
        source: 'code_limit',
        reason: '当前协议路线暂不支持原生视频输入',
      );
    }
    return null;
  }

  ModalityCapabilityView _effectiveModalityState(String mod) {
    final live = _liveProbe[mod];
    if (live != null) return live.toModalityView();
    final caps = widget.discovered?.resolvedCapabilities;
    if (caps != null) return caps.modality(mod);
    final codeLimit = _codeLimitFallbackForKind(widget.provider.kind, mod);
    if (codeLimit != null) return codeLimit;
    final hasMod = _inputMods.contains(mod);
    return ModalityCapabilityView(
      status: hasMod ? 'supported' : 'unknown',
      source: widget.existing != null ? 'override' : 'catalog',
    );
  }

  Future<void> _runProbe(List<String> modalities) async {
    if (_probing) return;
    setState(() {
      _probing = true;
      _probeError = null;
    });
    try {
      final res = await widget.controller.testLlmModel(
        provider: widget.provider.id,
        model: widget.modelId,
        probe: modalities,
        force: true,
      );
      if (!mounted || res == null) return;
      setState(() {
        _probing = false;
        if (!res.ok) {
          _probeError = res.error ?? '多模态能力探测失败';
        }
        if (res.capabilities.isNotEmpty) {
          _liveProbe = <String, ProbeCapabilityResult>{
            ..._liveProbe,
            ...res.capabilities,
          };
        }
      });
      widget.onProbed?.call();
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _probing = false;
        _probeError = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _probing = false;
        _probeError = '多模态能力探测失败';
      });
    }
  }

  Future<void> _save({bool clear = false}) async {
    setState(() => _saving = true);
    final nextOverrides = Map<String, Map<String, dynamic>>.fromEntries(
      widget.provider.modelOverrides.entries.map((e) => MapEntry(e.key, e.value.toJson())),
    );
    if (clear) {
      nextOverrides.remove(widget.modelId);
    } else {
      final ctx = int.tryParse(_ctxCtrl.text.trim());
      final out = int.tryParse(_outCtrl.text.trim());
      final allowedMods = _inputMods
          .where(
            (mod) =>
                !((mod == 'image' || mod == 'audio' || mod == 'video') &&
                    _effectiveModalityState(mod).isCodeLimited),
          )
          .toList();
      nextOverrides[widget.modelId] = {
        if (ctx != null && ctx > 0) 'contextWindow': ctx,
        if (out != null && out > 0) 'maxTokens': out,
        'inputModalities': allowedMods.isEmpty ? ['text'] : allowedMods,
        'reasoning': _reasoning,
        'toolCall': _toolCall,
      };
    }
    try {
      await widget.controller.patchSettings({
        'llm': {
          'providers': {
            widget.provider.id: {
              'kind': widget.provider.kind,
              if (widget.provider.baseUrl != null && widget.provider.baseUrl!.isNotEmpty)
                'baseUrl': widget.provider.baseUrl,
              if (widget.provider.vertexProject != null && widget.provider.vertexProject!.isNotEmpty)
                'vertexProject': widget.provider.vertexProject,
              if (widget.provider.vertexLocation != null && widget.provider.vertexLocation!.isNotEmpty)
                'vertexLocation': widget.provider.vertexLocation,
              'authMode': widget.provider.authMode,
              'models': widget.provider.models,
              'modelOverrides': nextOverrides,
            },
          },
        },
      });
      if (mounted) Navigator.of(context).pop();
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Dialog(
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 420),
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text('模型能力配置', style: TextStyle(fontSize: 15.5, fontWeight: FontWeight.w600, color: colors.inkDeep)),
              const SizedBox(height: 3),
              Text(
                '${widget.provider.id} / ${widget.modelId}',
                style: PsyberTheme.monoStyle.copyWith(fontSize: 12, color: colors.inkQuiet),
              ),
              const SizedBox(height: 12),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _ctxCtrl,
                      keyboardType: TextInputType.number,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                      decoration: const InputDecoration(labelText: '上下文窗口 (tokens)', hintText: '128000', isDense: true),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: TextField(
                      controller: _outCtrl,
                      keyboardType: TextInputType.number,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                      decoration: const InputDecoration(labelText: '最大输出 (tokens)', hintText: '16384', isDense: true),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              Row(
                children: [
                  Text('多模态能力实测（探针）', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: colors.inkDeep)),
                  const Spacer(),
                  OutlinedButton(
                    key: const Key('probe_model_capabilities_button'),
                    onPressed: _probing
                        ? null
                        : () => unawaited(_runProbe(const <String>['text', 'image', 'audio', 'video'])),
                    style: OutlinedButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                      minimumSize: Size.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    child: Text(_probing ? '探测中…' : '探测多模态能力', style: const TextStyle(fontSize: 11.5)),
                  ),
                ],
              ),
              const SizedBox(height: 6),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  for (final mod in const ['image', 'audio', 'video'])
                    Builder(
                      builder: (context) {
                        final st = _effectiveModalityState(mod);
                        final canReprobe = !st.isCodeLimited && !_probing;
                        return InkWell(
                          key: Key('probe_modality_badge_$mod'),
                          borderRadius: BorderRadius.circular(8),
                          onTap: canReprobe ? () => unawaited(_runProbe(<String>[mod])) : null,
                          child: _CapabilityDetailPill(modality: mod, state: st),
                        );
                      },
                    ),
                ],
              ),
              for (final mod in const ['image', 'audio', 'video'])
                if (_effectiveModalityState(mod).reason?.isNotEmpty ?? false) ...[
                  const SizedBox(height: 4),
                  Text(
                    '${_modalityShortLabel(mod)}：${_effectiveModalityState(mod).reason}',
                    style: TextStyle(
                      fontSize: 11,
                      color: _effectiveModalityState(mod).verdict == 'silently_dropped'
                          ? colors.dangerInk
                          : colors.inkQuiet,
                    ),
                  ),
                ],
              if (_probeError != null) ...[
                const SizedBox(height: 4),
                Text(_probeError!, style: TextStyle(fontSize: 11.5, color: colors.dangerInk)),
              ],
              const SizedBox(height: 12),
              Text('输入模态手动覆写（一次保存全部勾选）', style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
              const SizedBox(height: 6),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  for (final mod in const ['text', 'image', 'audio', 'video', 'pdf'])
                    Builder(
                      builder: (context) {
                        final blockedByCode = (mod == 'image' || mod == 'audio' || mod == 'video') &&
                            _effectiveModalityState(mod).isCodeLimited;
                        return Tooltip(
                          message: blockedByCode
                              ? (_effectiveModalityState(mod).reason ?? '当前协议路线暂不支持该模态')
                              : _modalityLabel(mod),
                          child: FilterChip(
                            label: Text(
                              blockedByCode ? '${_modalityLabel(mod)}(协议不支持)' : _modalityLabel(mod),
                              style: const TextStyle(fontSize: 11.5),
                            ),
                            selected: !blockedByCode && _inputMods.contains(mod),
                            onSelected: blockedByCode
                                ? null
                                : (v) => setState(() {
                                      if (v) {
                                        _inputMods.add(mod);
                                      } else if (mod != 'text') {
                                        _inputMods.remove(mod);
                                      }
                                    }),
                          ),
                        );
                      },
                    ),
                ],
              ),
              const SizedBox(height: 8),
              _QuietSwitchTile(
                contentPadding: const EdgeInsets.symmetric(vertical: 4),
                title: '支持深度思考 / Reasoning',
                value: _reasoning,
                onChanged: (v) => setState(() => _reasoning = v),
              ),
              _QuietSwitchTile(
                contentPadding: const EdgeInsets.symmetric(vertical: 4),
                title: '支持工具调用 / Tool Call',
                value: _toolCall,
                onChanged: (v) => setState(() => _toolCall = v),
              ),
              const SizedBox(height: 12),
              Row(
                children: [
                  if (widget.existing != null)
                    TextButton(
                      onPressed: _saving ? null : () => unawaited(_save(clear: true)),
                      child: Text('恢复自动匹配', style: TextStyle(fontSize: 12, color: colors.dangerInk)),
                    ),
                  const Spacer(),
                  TextButton(onPressed: _saving ? null : () => Navigator.of(context).pop(), child: const Text('取消')),
                  const SizedBox(width: 8),
                  FilledButton(onPressed: _saving ? null : () => unawaited(_save()), child: const Text('保存覆盖')),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}
