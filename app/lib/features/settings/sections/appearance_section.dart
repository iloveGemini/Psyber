part of '../settings_panel.dart';

/// 快捷外观主题卡片（复用于侧边栏 Popover 与移动端底部 Sheet）。
class AppearanceQuickCard extends StatelessWidget {
  const AppearanceQuickCard({
    super.key,
    required this.controller,
    required this.onClose,
  });

  final AppController controller;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Icon(PhosphorIconsLight.palette, size: 16, color: colors.inkDeep),
            const SizedBox(width: 7),
            Text(
              '外观主题',
              style: PsyberTheme.editorialSerif.copyWith(
                fontSize: 15,
                fontWeight: FontWeight.w500,
                color: colors.inkDeep,
              ),
            ),
            const Spacer(),
            IconButton(
              icon: const Icon(PhosphorIconsLight.x, size: 15),
              tooltip: '关闭',
              padding: EdgeInsets.zero,
              constraints: const BoxConstraints(minWidth: 24, minHeight: 24),
              onPressed: onClose,
            ),
          ],
        ),
        const SizedBox(height: 10),
        ThemePaletteSelector(controller: controller, framed: false),
      ],
    );
  }
}

/// 可复用的暖纸日夜双态外观选择器（跟随系统 / 暖纸白 / 曜夜暖黑）。
class ThemePaletteSelector extends StatelessWidget {
  const ThemePaletteSelector({
    super.key,
    required this.controller,
    this.framed = true,
  });

  final AppController controller;
  final bool framed;

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<ThemeMode>(
      valueListenable: controller.themeModeNotifier,
      builder: (context, currentMode, _) {
        final body = Row(
          children: [
            Expanded(
              child: _ThemeChip(
                key: const Key('theme_mode_system'),
                label: '跟随系统',
                icon: PhosphorIconsLight.circleHalf,
                selected: currentMode == ThemeMode.system,
                onTap: () => controller.setThemeMode(ThemeMode.system),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: _ThemeChip(
                key: const Key('theme_mode_light'),
                label: '暖纸白',
                icon: PhosphorIconsLight.sun,
                selected: currentMode == ThemeMode.light,
                onTap: () => controller.setThemeMode(ThemeMode.light),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: _ThemeChip(
                key: const Key('theme_mode_dark'),
                label: '曜夜暖黑',
                icon: PhosphorIconsLight.moon,
                selected: currentMode == ThemeMode.dark,
                onTap: () => controller.setThemeMode(ThemeMode.dark),
              ),
            ),
          ],
        );
        if (!framed) return body;
        return _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.all(12),
            child: body,
          ),
        );
      },
    );
  }
}

class _StickerUploadDialog extends StatefulWidget {
  const _StickerUploadDialog({
    required this.controller,
    this.imagePicker,
  });

  final AppController controller;
  final ImageFilePicker? imagePicker;

  @override
  State<_StickerUploadDialog> createState() => _StickerUploadDialogState();
}

class _StickerUploadDialogState extends State<_StickerUploadDialog> {
  final _idCtrl = TextEditingController();
  final _labelCtrl = TextEditingController();
  final _packCtrl = TextEditingController(text: 'default');
  PickedImage? _pickedImage;
  String? _errText;
  bool _uploading = false;

  @override
  void dispose() {
    _idCtrl.dispose();
    _labelCtrl.dispose();
    _packCtrl.dispose();
    super.dispose();
  }

  Future<void> _pickImage() async {
    final picker = widget.imagePicker ?? defaultPlatformImagePicker;
    final res = await picker();
    if (res != null && mounted) {
      setState(() => _pickedImage = res);
    }
  }

  Future<void> _upload() async {
    final id = _idCtrl.text.trim();
    final label = _labelCtrl.text.trim();
    if (_pickedImage == null || id.isEmpty || label.isEmpty) {
      setState(() => _errText = '请选择图片并填写 ID 与语义说明');
      return;
    }
    setState(() {
      _uploading = true;
      _errText = null;
    });
    try {
      await widget.controller.uploadSticker(
        bytes: _pickedImage!.bytes,
        filename: _pickedImage!.filename,
        mimeType: _pickedImage!.mimeType,
        id: id,
        label: label,
        pack: _packCtrl.text.trim().isEmpty ? 'default' : _packCtrl.text.trim(),
      );
      if (mounted) Navigator.of(context).pop();
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _uploading = false;
        _errText = e.isEndpointUnavailable
            ? '当前服务端暂未开启在线上传贴纸，可将图片放入服务端 stickers/ 目录。'
            : e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _uploading = false;
        _errText = '上传失败，请稍后重试';
      });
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
              const Text(
                '上传表情贴纸',
                style: TextStyle(fontSize: 16.5, fontWeight: FontWeight.w500),
              ),
              const SizedBox(height: 6),
              Text(
                '支持 PNG / WebP / GIF（≤ 2 MB），也可将图片直接放入服务端 stickers/ 目录。',
                style: TextStyle(fontSize: 12.5, color: colors.inkQuiet, height: 1.45),
              ),
              const SizedBox(height: 14),
              OutlinedButton.icon(
                onPressed: _uploading ? null : () => unawaited(_pickImage()),
                icon: const Icon(PhosphorIconsLight.image, size: 17),
                label: Text(_pickedImage == null ? '选择贴纸图片' : _pickedImage!.filename),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: _idCtrl,
                style: PsyberTheme.monoStyle.copyWith(fontSize: 13.5),
                decoration: const InputDecoration(
                  labelText: '贴纸 ID',
                  hintText: '例如 cat-nod（小写字母/数字/-）',
                ),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: _labelCtrl,
                decoration: const InputDecoration(
                  labelText: '贴纸语义说明（≤ 20 字）',
                  hintText: '例如 轻轻点头',
                ),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: _packCtrl,
                decoration: const InputDecoration(labelText: '分组名（可选）'),
              ),
              if (_errText != null) ...[
                const SizedBox(height: 10),
                Text(
                  _errText!,
                  style: TextStyle(color: colors.dangerInk, fontSize: 12.5),
                ),
              ],
              const SizedBox(height: 16),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: _uploading ? null : () => Navigator.of(context).pop(),
                    child: const Text('取消'),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    onPressed: _uploading ? null : () => unawaited(_upload()),
                    child: const Text('上传'),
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

/// 用户自定义提示词卡片：编辑个人沟通偏好，并展示最近最多 5 个真实发送过的历史版本。
class _UserPromptCard extends StatefulWidget {
  const _UserPromptCard({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_UserPromptCard> createState() => _UserPromptCardState();
}

class _UserPromptCardState extends State<_UserPromptCard> {
  final _ctrl = TextEditingController();
  String _lastSyncedText = '';
  bool _hydrated = false;
  bool _saving = false;
  bool _historyExpanded = false;
  String? _feedback;
  String? _error;

  @override
  void initState() {
    super.initState();
    _syncFromSnap(widget.snap);
  }

  @override
  void didUpdateWidget(covariant _UserPromptCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.snap?.userPrompt != widget.snap?.userPrompt) {
      _syncFromSnap(widget.snap);
    }
  }

  void _syncFromSnap(SettingsSnapshot? snap) {
    if (snap == null) return;
    final serverText = snap.userPrompt;
    if (!_hydrated || _ctrl.text == _lastSyncedText) {
      _ctrl.text = serverText;
      _lastSyncedText = serverText;
      _hydrated = true;
    }
  }

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  String _formatDay(int? ms) {
    if (ms == null || ms <= 0) return '-';
    final dt = DateTime.fromMillisecondsSinceEpoch(ms).toLocal();
    String p2(int n) => n.toString().padLeft(2, '0');
    return '${dt.year}-${p2(dt.month)}-${p2(dt.day)}';
  }

  Future<void> _savePrompt(String nextValue, {required bool cleared}) async {
    if (_saving) return;
    final trimmed = nextValue.trim();
    if (cleared && (widget.snap?.userPrompt ?? '').trim().isEmpty) {
      _ctrl.clear();
      setState(() {
        _feedback = null;
        _error = null;
      });
      return;
    }
    setState(() {
      _saving = true;
      _feedback = null;
      _error = null;
    });
    try {
      final updated = await widget.controller.patchSettings({'userPrompt': trimmed});
      if (!mounted) return;
      final synced = updated?.userPrompt ?? trimmed;
      _lastSyncedText = synced;
      _ctrl.text = cleared ? '' : synced;
      setState(() {
        _saving = false;
        _feedback = cleared
            ? '已清空，下一轮对话起不再生效'
            : '已保存，下一轮对话起生效并计入版本记录';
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
        _error = '保存失败，请检查网络连接';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final snap = widget.snap;
    final history = snap?.userPromptHistory ?? const <UserPromptHistoryItem>[];
    final latest = history.isNotEmpty ? history.first : null;
    final savedText = (snap?.userPrompt ?? '').trim();
    final draftText = _ctrl.text.trim();
    final hasUnsavedChanges = draftText != savedText;
    final pendingNextTurn = latest == null
        ? savedText.isNotEmpty
        : savedText != latest.content.trim();

    final statusParts = <String>[];
    if (latest != null) {
      statusParts.add('最近生效 v${latest.version} · ${_formatDay(latest.lastSentAt)}');
    }
    if (hasUnsavedChanges) {
      statusParts.add('有未保存修改');
    } else if (pendingNextTurn) {
      statusParts.add('已保存，下轮发送后记为新版本');
    } else if (latest == null) {
      statusParts.add('保存后下一轮生效，留空则不注入；不覆盖安全底线');
    }

    return _SurfaceBox(
      child: Padding(
        key: const Key('user_prompt_card'),
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              statusParts.join(' · '),
              style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
            ),
            const SizedBox(height: 8),
            TextField(
              key: const Key('user_prompt_field'),
              controller: _ctrl,
              minLines: 4,
              maxLines: 7,
              maxLength: 8000,
              onChanged: (_) => setState(() {
                _feedback = null;
                _error = null;
              }),
              style: TextStyle(fontSize: 13, color: colors.inkDeep, height: 1.45),
              decoration: const InputDecoration(
                hintText: '写下你希望的相处方式或偏好（如语气、称呼、回复节奏等）…',
                alignLabelWithHint: true,
              ),
            ),
            const SizedBox(height: 6),
            Row(
              children: [
                OutlinedButton(
                  key: const Key('user_prompt_clear_button'),
                  onPressed: _saving || (draftText.isEmpty && savedText.isEmpty)
                      ? null
                      : () => unawaited(_savePrompt('', cleared: true)),
                  child: const Text('清空', style: TextStyle(fontSize: 12)),
                ),
                const Spacer(),
                FilledButton(
                  key: const Key('user_prompt_save_button'),
                  onPressed: _saving || !hasUnsavedChanges
                      ? null
                      : () => unawaited(_savePrompt(_ctrl.text, cleared: false)),
                  child: Text(
                    _saving ? '保存中…' : '保存并生效',
                    style: const TextStyle(fontSize: 12),
                  ),
                ),
              ],
            ),
            if (_error != null) ...[
              const SizedBox(height: 8),
              Text(_error!, style: TextStyle(fontSize: 12, color: colors.dangerInk)),
            ],
            if (_feedback != null) ...[
              const SizedBox(height: 8),
              Text(_feedback!, style: TextStyle(fontSize: 12, color: colors.statusSuccess)),
            ],
            if (history.isNotEmpty) ...[
              const SizedBox(height: 12),
              Divider(height: 1, color: colors.hairline),
              const SizedBox(height: 8),
              InkWell(
                key: const Key('user_prompt_history_toggle'),
                borderRadius: BorderRadius.circular(6),
                onTap: () => setState(() => _historyExpanded = !_historyExpanded),
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 3),
                  child: Row(
                    children: [
                      Icon(
                        _historyExpanded
                            ? PhosphorIconsLight.caretDown
                            : PhosphorIconsLight.caretRight,
                        size: 13,
                        color: colors.inkQuiet,
                      ),
                      const SizedBox(width: 5),
                      Text(
                        '最近生效过的版本（${history.length} / 5）',
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w500,
                          color: colors.inkDeep,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
              if (_historyExpanded) ...[
                const SizedBox(height: 8),
                for (var i = 0; i < history.length; i++) ...[
                  if (i > 0) const SizedBox(height: 8),
                  Container(
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: colors.mineralCanvas,
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(color: colors.hairline),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Text(
                              'v${history[i].version}',
                              style: PsyberTheme.monoStyle.copyWith(
                                fontSize: 11.5,
                                fontWeight: FontWeight.w600,
                                color: colors.inkDeep,
                              ),
                            ),
                            const SizedBox(width: 8),
                            Text(
                              _formatDay(history[i].firstSentAt) ==
                                      _formatDay(history[i].lastSentAt)
                                  ? _formatDay(history[i].firstSentAt)
                                  : '${_formatDay(history[i].firstSentAt)} ~ ${_formatDay(history[i].lastSentAt)}',
                              style: PsyberTheme.monoStyle.copyWith(
                                fontSize: 11,
                                color: colors.inkQuiet,
                              ),
                            ),
                            const Spacer(),
                            Text(
                              '${history[i].sentTurns} 轮',
                              style: TextStyle(fontSize: 11, color: colors.inkFaint),
                            ),
                          ],
                        ),
                        const SizedBox(height: 5),
                        Text(
                          history[i].content.trim().isEmpty
                              ? '（已清空自定义提示词）'
                              : history[i].content.trim(),
                          maxLines: 4,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12,
                            height: 1.4,
                            color: history[i].content.trim().isEmpty
                                ? colors.inkFaint
                                : colors.inkQuiet,
                            fontStyle: history[i].content.trim().isEmpty
                                ? FontStyle.italic
                                : FontStyle.normal,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ],
            ],
          ],
        ),
      ),
    );
  }
}
