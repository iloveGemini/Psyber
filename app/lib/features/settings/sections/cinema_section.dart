part of '../settings_panel.dart';

class _CinemaConfigDialog extends StatefulWidget {
  const _CinemaConfigDialog({
    required this.controller,
    required this.initial,
  });

  final AppController controller;
  final CinemaSettings initial;

  @override
  State<_CinemaConfigDialog> createState() => _CinemaConfigDialogState();
}

class _CinemaConfigDialogState extends State<_CinemaConfigDialog> {
  late final TextEditingController _relayGridFramesCtrl;
  late final TextEditingController _relayThresholdCtrl;
  late final TextEditingController _proactiveCooldownCtrl;
  late bool _syncPauseResume;
  String? _errText;
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    _relayGridFramesCtrl = TextEditingController(text: '${widget.initial.relayGridFrames}');
    _relayThresholdCtrl = TextEditingController(text: '${widget.initial.relayThreshold}');
    _proactiveCooldownCtrl = TextEditingController(text: '${widget.initial.proactiveCooldownMin}');
    _syncPauseResume = widget.initial.syncPauseResume;
  }

  @override
  void dispose() {
    _relayGridFramesCtrl.dispose();
    _relayThresholdCtrl.dispose();
    _proactiveCooldownCtrl.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final relayGridFrames = int.tryParse(_relayGridFramesCtrl.text.trim());
    if (relayGridFrames == null || relayGridFrames < 4 || relayGridFrames > 18) {
      setState(() => _errText = '分镜节奏须为 4..18 之间的帧数整数');
      return;
    }
    final relayThreshold = int.tryParse(_relayThresholdCtrl.text.trim());
    if (relayThreshold == null || relayThreshold < 10 || relayThreshold > 95) {
      setState(() => _errText = '暂存水位须为 10..95 之间的整数');
      return;
    }
    final proactiveCooldownMin = int.tryParse(_proactiveCooldownCtrl.text.trim());
    if (proactiveCooldownMin == null || proactiveCooldownMin < 1 || proactiveCooldownMin > 60) {
      setState(() => _errText = '主动搭话冷却须为 1..60 之间的分钟整数');
      return;
    }
    setState(() {
      _saving = true;
      _errText = null;
    });
    try {
      final cinemaPatch = <String, dynamic>{
        'relayGridFrames': relayGridFrames,
        'relayThreshold': relayThreshold,
        'proactiveCooldownMin': proactiveCooldownMin,
        'syncPauseResume': _syncPauseResume,
      };
      await widget.controller.patchSettings({'cinema': cinemaPatch});
      await widget.controller.refreshCinemaBridgeStatus();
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
                '放映伴看参数微调',
                style: TextStyle(
                  fontSize: 16.5,
                  fontWeight: FontWeight.w600,
                  color: colors.inkDeep,
                ),
              ),
              const SizedBox(height: 6),
              Text(
                '调整静默暂存水位、主动搭话冷却与暂停同步行为。',
                style: TextStyle(fontSize: 12, color: colors.inkQuiet),
              ),
              const SizedBox(height: 12),
              TextField(
                key: const Key('cinema_relay_grid_frames_field'),
                controller: _relayGridFramesCtrl,
                keyboardType: TextInputType.number,
                style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                decoration: const InputDecoration(
                  labelText: '分镜节奏（攒满多少帧发一次，4..18）',
                  hintText: '12',
                ),
              ),
              const SizedBox(height: 10),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      key: const Key('cinema_relay_threshold_field'),
                      controller: _relayThresholdCtrl,
                      keyboardType: TextInputType.number,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                      decoration: const InputDecoration(
                        labelText: '台词兜底水位（条，10..95）',
                        hintText: '75',
                      ),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: TextField(
                      key: const Key('cinema_proactive_cooldown_field'),
                      controller: _proactiveCooldownCtrl,
                      keyboardType: TextInputType.number,
                      style: PsyberTheme.monoStyle.copyWith(fontSize: 13),
                      decoration: const InputDecoration(
                        labelText: '开口冷却（分钟，1..60）',
                        hintText: '2',
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              _QuietSwitchTile(
                contentPadding: EdgeInsets.zero,
                title: '开/关伴看时同步 /resume 与 /pause',
                value: _syncPauseResume,
                onChanged: (v) => setState(() => _syncPauseResume = v),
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
                    key: const Key('cinema_save_config_button'),
                    onPressed: _saving ? null : () => unawaited(_save()),
                    child: Text(_saving ? '保存中…' : '保存'),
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
