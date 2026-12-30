part of '../settings_panel.dart';

/// 伴生余光感知设置与透明感知账本：用户划定采集上限与擦除权，系统绝不内置管家提醒规则。
class _PerceptionSection extends StatefulWidget {
  const _PerceptionSection({required this.controller, required this.snap});

  final AppController controller;
  final SettingsSnapshot? snap;

  @override
  State<_PerceptionSection> createState() => _PerceptionSectionState();
}

class _PerceptionSectionState extends State<_PerceptionSection> {
  final _cityCtrl = TextEditingController();
  bool _hydrated = false;
  bool _enabled = false;
  bool _deskEnabled = false;
  bool _deskLocalFallback = true;
  int _deskPollIntervalSec = 60;
  int _deskIdleThresholdMin = 5;
  int _deskStreakGraceMin = 10;
  bool _placeEnabled = false;
  bool _phoneEnabled = false;
  bool _weatherEnabled = false;
  int _weatherPollIntervalMin = 45;
  int _weatherTempSwingThresholdC = 6;
  bool _musicEnabled = false;
  bool _musicIncludeTrackInfo = true;
  bool _routineEnabled = false;
  bool _ambientEnabled = false;
  String _ambientRegion = 'CN';
  bool _ambientAutoSyncTimezone = false;
  bool _presenceEnabled = false;
  bool _housePresenceEnabled = false;
  bool _calendarBusyEnabled = false;
  bool _habitEnabled = false;
  int _habitWorkdayWindowDays = 21;
  int _habitOffdayWindowDays = 56;
  bool _logEnabled = true;
  Map<String, String> _deskAppCategories = <String, String>{};

  bool _saving = false;
  bool _savingAppCategory = false;
  String? _feedback;
  String? _error;

  static const List<(String, String)> _kDeskCategoryOptions = <(String, String)>[
    ('coding', '开发'),
    ('writing', '写作文档'),
    ('browser', '浏览'),
    ('chat', '聊天'),
    ('meeting', '会议'),
    ('media', '影音'),
    ('other', '保持其他'),
  ];

  static String _deskCategoryLabel(String category) {
    for (final opt in _kDeskCategoryOptions) {
      if (opt.$1 == category) return opt.$2;
    }
    return category;
  }

  PerceptionLedgerView? _ledger;
  bool _loadingLedger = false;
  int _ledgerRequestSeq = 0;
  String? _ledgerError;
  bool _clearing = false;
  bool _recomputingHabit = false;
  bool _shortcutHelpExpanded = false;
  String? _copiedHint;

  IosGeofenceState? _geofenceState;
  bool _geofenceBusy = false;
  String? _geofenceFeedback;
  String? _geofenceError;

  @override
  void initState() {
    super.initState();
    _syncFromSnap(widget.snap);
    unawaited(_loadLedger());
    if (widget.controller.perceptionReporter.supportsIosGeofence) {
      unawaited(_loadGeofenceState());
    }
  }

  Future<void> _loadGeofenceState() async {
    final st = await widget.controller.perceptionReporter.loadIosGeofenceState();
    if (!mounted || st == null) return;
    setState(() => _geofenceState = st);
  }

  Future<void> _markPlace(String value, String label) async {
    if (_geofenceBusy) return;
    setState(() {
      _geofenceBusy = true;
      _geofenceFeedback = null;
      _geofenceError = null;
    });
    final res = await widget.controller.perceptionReporter.markCurrentPlaceAsGeofence(
      value: value,
      label: label,
    );
    if (!mounted) return;
    setState(() {
      _geofenceBusy = false;
      if (res.state != null) _geofenceState = res.state;
      if (res.ok) {
        _geofenceFeedback = '已将当前位置在本地标记为「$label」（经纬度绝不上传）';
      } else {
        _geofenceError = res.error ?? '标记失败，请稍后重试';
      }
    });
    if (res.ok) {
      unawaited(_loadLedger());
    }
  }

  Future<void> _promptCustomGeofence() async {
    final labelCtrl = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('自定义语义地点'),
        content: TextField(
          key: const Key('perception_custom_geofence_field'),
          controller: labelCtrl,
          autofocus: true,
          decoration: const InputDecoration(
            labelText: '地点名称（如 健身房 / 父母家 / 书店）',
            isDense: true,
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            key: const Key('perception_custom_geofence_confirm'),
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('标记此处'),
          ),
        ],
      ),
    );
    final label = labelCtrl.text.trim();
    labelCtrl.dispose();
    if (ok == true && label.isNotEmpty && mounted) {
      await _markPlace(label, label);
    }
  }

  Future<void> _removeGeofence(String id) async {
    if (_geofenceBusy) return;
    setState(() {
      _geofenceBusy = true;
      _geofenceFeedback = null;
      _geofenceError = null;
    });
    final next = await widget.controller.perceptionReporter.removeIosGeofence(id);
    if (!mounted) return;
    setState(() {
      _geofenceBusy = false;
      if (next != null) _geofenceState = next;
      _geofenceFeedback = '已移除该本地地理围栏';
    });
  }

  @override
  void didUpdateWidget(covariant _PerceptionSection oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.snap?.perception != widget.snap?.perception) {
      _syncFromSnap(widget.snap);
    }
  }

  void _syncFromSnap(SettingsSnapshot? snap) {
    final p = snap?.perception;
    if (p == null) return;
    if (!_hydrated) {
      _cityCtrl.text = p.weatherCity;
      _hydrated = true;
    }
    _enabled = p.enabled;
    _deskEnabled = p.deskEnabled;
    _deskLocalFallback = p.deskLocalFallback;
    _deskPollIntervalSec = p.deskPollIntervalSec;
    _deskIdleThresholdMin = p.deskIdleThresholdMin;
    _deskStreakGraceMin = p.deskStreakGraceMin;
    _deskAppCategories = Map<String, String>.from(p.deskAppCategories);
    _placeEnabled = p.placeEnabled;
    _phoneEnabled = p.phoneEnabled;
    _weatherEnabled = p.weatherEnabled;
    _weatherPollIntervalMin = p.weatherPollIntervalMin;
    _weatherTempSwingThresholdC = p.weatherTempSwingThresholdC;
    _musicEnabled = p.musicEnabled;
    _musicIncludeTrackInfo = p.musicIncludeTrackInfo;
    _routineEnabled = p.routineEnabled;
    _ambientEnabled = p.ambientEnabled;
    _ambientRegion = p.ambientRegion;
    _ambientAutoSyncTimezone = p.ambientAutoSyncTimezone;
    _presenceEnabled = p.presenceEnabled;
    _housePresenceEnabled = p.housePresenceEnabled;
    _calendarBusyEnabled = p.calendarBusyEnabled;
    _habitEnabled = p.habitEnabled;
    _habitWorkdayWindowDays = p.habitWorkdayWindowDays;
    _habitOffdayWindowDays = p.habitOffdayWindowDays;
    _logEnabled = p.logEnabled;
  }

  @override
  void dispose() {
    _cityCtrl.dispose();
    super.dispose();
  }

  Future<void> _savePerception() async {
    setState(() {
      _saving = true;
      _feedback = null;
      _error = null;
    });
    try {
      await widget.controller.patchSettings({
        'perception': {
          'enabled': _enabled,
          'desk': {
            'enabled': _deskEnabled,
            'localFallback': _deskLocalFallback,
            'pollIntervalSec': _deskPollIntervalSec,
            'idleThresholdMin': _deskIdleThresholdMin,
            'streakGraceMin': _deskStreakGraceMin,
          },
          'place': {'enabled': _placeEnabled},
          'phone': {'enabled': _phoneEnabled},
          'weather': {
            'enabled': _weatherEnabled,
            'city': _cityCtrl.text.trim(),
            'pollIntervalMin': _weatherPollIntervalMin,
            'tempSwingThresholdC': _weatherTempSwingThresholdC,
          },
          'music': {
            'enabled': _musicEnabled,
            'includeTrackInfo': _musicIncludeTrackInfo,
          },
          'routine': {'enabled': _routineEnabled},
          'ambient': {
            'enabled': _ambientEnabled,
            'region': _ambientRegion,
            'autoSyncTimezone': _ambientAutoSyncTimezone,
          },
          'presence': {'enabled': _presenceEnabled},
          'housePresence': {'enabled': _housePresenceEnabled},
          'calendarBusy': {'enabled': _calendarBusyEnabled},
          'habit': {
            'enabled': _habitEnabled,
            'workdayWindowDays': _habitWorkdayWindowDays,
            'offdayWindowDays': _habitOffdayWindowDays,
          },
          'logEnabled': _logEnabled,
        },
      });
      if (!mounted) return;
      setState(() {
        _saving = false;
        _feedback = '感知采集上限已保存并即时生效';
      });
      unawaited(_loadLedger());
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
        _error = '保存感知配置失败，请检查网络连接';
      });
    }
  }

  List<UnclassifiedDeskAppView> _mergedUnclassifiedDeskApps(
    List<UnclassifiedDeskAppView> localItems,
  ) {
    final configuredLower = _deskAppCategories.keys
        .map((k) => k.trim().toLowerCase())
        .toSet();
    final merged = <String, UnclassifiedDeskAppView>{};
    void ingest(UnclassifiedDeskAppView item) {
      final key = item.appName.trim().toLowerCase();
      if (key.isEmpty || configuredLower.contains(key)) return;
      final prev = merged[key];
      if (prev == null) {
        merged[key] = item;
      } else {
        merged[key] = UnclassifiedDeskAppView(
          appName: prev.appName,
          count: item.count > prev.count ? item.count : prev.count,
          lastSeenAt: item.lastSeenAt > prev.lastSeenAt ? item.lastSeenAt : prev.lastSeenAt,
        );
      }
    }
    for (final item in _ledger?.unclassifiedDeskApps ?? const <UnclassifiedDeskAppView>[]) {
      ingest(item);
    }
    for (final item in localItems) {
      ingest(item);
    }
    final list = merged.values.toList()
      ..sort((a, b) => b.lastSeenAt.compareTo(a.lastSeenAt));
    return list.length > 20 ? list.sublist(0, 20) : list;
  }

  Future<void> _assignDeskAppCategory(String appName, String category) async {
    if (_savingAppCategory) return;
    final trimmed = appName.trim();
    if (trimmed.isEmpty) return;
    final next = Map<String, String>.from(_deskAppCategories)
      ..removeWhere((k, _) => k.trim().toLowerCase() == trimmed.toLowerCase());
    next[trimmed] = category;
    setState(() {
      _savingAppCategory = true;
      _feedback = null;
      _error = null;
    });
    try {
      await widget.controller.updateDeskAppCategories(next);
      if (!mounted) return;
      setState(() {
        _deskAppCategories = next;
        _savingAppCategory = false;
        _feedback = '已将「$trimmed」归类为「${_deskCategoryLabel(category)}」';
      });
      unawaited(_loadLedger());
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _savingAppCategory = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _savingAppCategory = false;
        _error = '保存应用分类失败，请检查网络连接';
      });
    }
  }

  Future<void> _removeDeskAppCategory(String appName) async {
    if (_savingAppCategory) return;
    final next = Map<String, String>.from(_deskAppCategories)..remove(appName);
    setState(() {
      _savingAppCategory = true;
      _feedback = null;
      _error = null;
    });
    try {
      await widget.controller.updateDeskAppCategories(next);
      if (!mounted) return;
      setState(() {
        _deskAppCategories = next;
        _savingAppCategory = false;
        _feedback = '已移除「$appName」的自定义分类';
      });
      unawaited(_loadLedger());
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _savingAppCategory = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _savingAppCategory = false;
        _error = '移除应用分类失败，请检查网络连接';
      });
    }
  }

  Future<void> _loadLedger() async {
    if (_loadingLedger) return;
    final reqSeq = ++_ledgerRequestSeq;
    setState(() {
      _loadingLedger = true;
      _ledgerError = null;
    });
    try {
      final res = await widget.controller.loadPerceptionLedger(limit: 30);
      if (!mounted || reqSeq != _ledgerRequestSeq) return;
      setState(() {
        _ledger = res;
        _loadingLedger = false;
      });
    } on ApiException catch (e) {
      if (!mounted || reqSeq != _ledgerRequestSeq) return;
      setState(() {
        _loadingLedger = false;
        _ledgerError = e.isEndpointUnavailable ? '当前服务端版本暂未开启透明感知账本' : e.message;
      });
    } catch (_) {
      if (!mounted || reqSeq != _ledgerRequestSeq) return;
      setState(() {
        _loadingLedger = false;
        _ledgerError = '暂时无法读取感知账本';
      });
    }
  }

  Future<void> _clearScope(String scope, String label) async {
    if (_clearing || _recomputingHabit) return;
    if (scope == 'all') {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: const Text('清空全部感知账本'),
          content: const Text('将彻底删除全部感知历史记录、当前余光快照及本地调试日志（perception.jsonl），此操作不可恢复。'),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(false),
              child: const Text('取消'),
            ),
            FilledButton(
              key: const Key('perception_clear_all_confirm'),
              onPressed: () => Navigator.of(ctx).pop(true),
              child: const Text('确认清空'),
            ),
          ],
        ),
      );
      if (confirmed != true || !mounted) return;
    }
    setState(() {
      _clearing = true;
      _feedback = null;
      _error = null;
    });
    try {
      final deleted = await widget.controller.clearPerceptionLedger(scope);
      if (!mounted) return;
      // 作废此前在途的账本 GET，防止旧快照覆盖刚清空的状态
      _ledgerRequestSeq += 1;
      setState(() {
        _loadingLedger = false;
        _clearing = false;
        _feedback = '已清空$label（移除 ${deleted ?? 0} 条记录）';
      });
      await _loadLedger();
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _clearing = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _clearing = false;
        _error = '擦除账本失败，请稍后重试';
      });
    }
  }

  Future<void> _recomputeHabit() async {
    if (_recomputingHabit || _clearing) return;
    setState(() {
      _recomputingHabit = true;
      _feedback = null;
      _error = null;
    });
    try {
      final nextProfile = await widget.controller.recomputeHabitProfile();
      if (!mounted) return;
      // 作废此前在途的账本 GET 并直接应用返回值，避免旧响应覆写或被 _loadingLedger 吞掉
      _ledgerRequestSeq += 1;
      setState(() {
        _loadingLedger = false;
        _recomputingHabit = false;
        if (_ledger != null && nextProfile != null) {
          _ledger = _ledger!.copyWith(habitProfile: nextProfile);
        }
        _feedback = '已重新纳入历史时间戳并计算作息与互动节律基线（保留当日触发冷却）';
      });
      if (_ledger == null || nextProfile == null) {
        await _loadLedger();
      }
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _recomputingHabit = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _recomputingHabit = false;
        _error = '重算失败，请稍后重试';
      });
    }
  }

  String _domainLabel(String domain) => switch (domain) {
        'desk' => '桌面',
        'place' => '位置',
        'phone' => '手机',
        'weather' => '天气',
        'music' => '音乐',
        'routine' => '节律',
        'ambient' => '环境',
        'presence' => '在场',
        'calendar_busy' => '忙闲',
        'habit' => '习惯',
        _ => domain,
      };

  String _habitConfidenceLabel(String confidence) => switch (confidence) {
        'high' => '高置信',
        'medium' => '中置信',
        'low' => '波动较大',
        _ => '样本不足',
      };

  int _stepHabitWindowDays(int current, int delta, int min, int max) {
    if (delta > 0) {
      final next = ((current ~/ 7) + 1) * 7;
      return next.clamp(min, max);
    }
    final next = ((current - 1) ~/ 7) * 7;
    return next.clamp(min, max);
  }

  Widget _buildHabitBucketRow(BuildContext context, String title, HabitBucketStatsView stats) {
    final colors = context.colors;
    final startText = stats.activeStart?.text ?? '—';
    final endText = stats.activeEnd?.text ?? '—';
    final peaksText = stats.peakChatWindows.isEmpty
        ? '暂无显著高频段'
        : stats.peakChatWindows.map((w) => w.label).join('、');
    const tabular = [FontFeature.tabularFigures()];
    return Container(
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Wrap(
            spacing: 8,
            runSpacing: 2,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Text(
                title,
                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: colors.inkDeep),
              ),
              Text(
                '近 ${stats.windowDays} 天有效样本 ${stats.sampleDays} 天 · ${_habitConfidenceLabel(stats.confidence)}',
                style: TextStyle(fontSize: 11, color: colors.inkQuiet, fontFeatures: tabular),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            stats.confidence == 'insufficient'
                ? '需至少 ${stats.minSampleDays} 天有效活跃样本后再建立基线。'
                : '常规开始：$startText · 常规收尾：$endText · 高频互动：$peaksText',
            style: TextStyle(fontSize: 11.5, color: colors.inkDeep, fontFeatures: tabular),
          ),
        ],
      ),
    );
  }

  List<(String, String)> _buildSnapshotLines(PerceptionLedgerView ledger) {
    final lines = <(String, String)>[];
    final snap = ledger.snapshot;
    final desk = snap['desk'];
    if (desk is Map) {
      final inCall = desk['inCall'] == true;
      final state = desk['state'] as String? ?? '';
      final streakMin = (desk['activeStreakMin'] as num?)?.toInt() ?? 0;
      final domCat = desk['dominantCategory'] as String? ?? '';
      final idleSec = (desk['idleSec'] as num?)?.toInt() ?? 0;
      final text = inCall
          ? '正在通话/会议中'
          : switch (state) {
              'locked' => '已锁屏',
              'idle' => '空闲约 ${(idleSec / 60).floor().clamp(1, 999)} 分钟',
              _ => streakMin >= 5 ? '连续活跃约 $streakMin 分钟（$domCat）' : '活跃中（$domCat）',
            };
      lines.add(('桌面', text));
    }
    final place = snap['place'];
    if (place is Map) {
      final label = place['label'] as String? ?? place['value'] as String? ?? '';
      if (label.isNotEmpty) lines.add(('位置', label));
    }
    final phone = snap['phone'];
    if (phone is Map) {
      final focus = phone['focus'] as String? ?? 'off';
      final label = phone['label'] as String? ?? focus;
      lines.add(('手机', focus == 'off' ? '未开启专注' : label));
    }
    final music = snap['music'];
    if (music is Map) {
      final state = music['state'] as String? ?? 'stopped';
      final title = music['title'] as String?;
      final artist = music['artist'] as String?;
      if (state == 'playing') {
        final track = (title != null && title.isNotEmpty)
            ? (artist != null && artist.isNotEmpty ? '《$title》- $artist' : '《$title》')
            : '正在听音乐';
        lines.add(('音乐', track));
      }
    }
    final routine = snap['routine'];
    if (routine is Map) {
      final sleep = routine['sleepSummary'];
      if (sleep is Map && (sleep['label'] as String? ?? '').isNotEmpty) {
        lines.add(('节律', sleep['label'] as String));
      } else if (routine['wokeUpAt'] is num) {
        lines.add(('节律', '已记录起床信号'));
      }
    }
    final cal = snap['calendarBusy'];
    if (cal is Map) {
      if (cal['inBusy'] == true) {
        lines.add(('忙闲', '忙碌中'));
      } else if (cal['windows'] is List && (cal['windows'] as List).isNotEmpty) {
        lines.add(('忙闲', '已同步 ${(cal['windows'] as List).length} 段脱敏忙闲'));
      }
    }
    final ambient = snap['ambient'];
    if (ambient is Map) {
      final clientTz = ambient['clientTimezone'] as String? ?? '';
      if (clientTz.isNotEmpty) lines.add(('时区', clientTz));
    }
    final presence = snap['presence'];
    if (presence is Map) {
      final platform = presence['platform'] as String? ?? '';
      final state = presence['state'] as String? ?? '';
      if (platform.isNotEmpty) {
        lines.add(('当前端', '$platform · ${state == 'active' ? '活跃' : '后台'}'));
      }
    }
    final weather = snap['weather'];
    if (weather is Map) {
      final loc = weather['locationLabel'] as String? ?? '当地';
      final cond = weather['conditionLabel'] as String? ?? '';
      final temp = weather['temperatureC'];
      final aqi = weather['usAqi'];
      final aqiSuffix = (aqi is num && aqi >= 150) ? ' · AQI ${aqi.toInt()}' : '';
      lines.add(('天气', '$loc $cond ${temp ?? ''}°C$aqiSuffix'.trim()));
    }
    return lines;
  }

  Widget _buildStepperRow({
    required String label,
    required String valueText,
    required VoidCallback? onDec,
    required VoidCallback? onInc,
  }) {
    final colors = context.colors;
    return Row(
      children: [
        Expanded(
          child: Text(label, style: TextStyle(fontSize: 12, color: colors.inkQuiet)),
        ),
        IconButton(
          icon: Icon(Icons.remove_circle_outline_rounded, size: 17, color: colors.inkQuiet),
          constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
          padding: EdgeInsets.zero,
          onPressed: onDec,
        ),
        SizedBox(
          width: 48,
          child: Text(
            valueText,
            textAlign: TextAlign.center,
            style: PsyberTheme.monoStyle.copyWith(fontSize: 12, color: colors.inkDeep),
          ),
        ),
        IconButton(
          icon: Icon(Icons.add_circle_outline_rounded, size: 17, color: colors.inkQuiet),
          constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
          padding: EdgeInsets.zero,
          onPressed: onInc,
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final residentLabel = widget.controller.identityNotifier.value.displayResidentName;
    final ledger = _ledger;
    final baseUrl = widget.controller.profileNotifier.value?.baseUrl ?? 'http://127.0.0.1:3721';
    final cleanBase = baseUrl.endsWith('/') ? baseUrl.substring(0, baseUrl.length - 1) : baseUrl;
    final reportEndpoint = '$cleanBase/api/v1/perception/report';

    return ListView(
      key: const Key('perception_settings_section'),
      padding: const EdgeInsets.all(20),
      children: [
        const _SectionLabel('同屋在场感（仅限 Psyber 屋内 · 独立可选）'),
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: _QuietSwitchTile(
              key: const Key('perception_house_presence_switch'),
              contentPadding: const EdgeInsets.symmetric(vertical: 4),
              title: '开启同屋可见（书架 / 唱片机 / 书桌）',
              subtitle:
                  '可选，不监控其他应用。开启后 $residentLabel 可感知书架、唱片机与书桌动态，关闭即刻清空。',
              value: _housePresenceEnabled,
              onChanged: (v) {
                setState(() => _housePresenceEnabled = v);
                unawaited(_savePerception());
              },
            ),
          ),
        ),
        const SizedBox(height: 18),
        const _SectionLabel('感知采集上限（默认全部关闭）'),
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                _QuietSwitchTile(
                  key: const Key('perception_enabled_switch'),
                  contentPadding: const EdgeInsets.symmetric(vertical: 4),
                  title: '启用伴生余光感知',
                  subtitle: '仅你显式开启的维度会被采集；系统绝不内置管家式催促规则，何时开口由 $residentLabel 自己决定',
                  value: _enabled,
                  onChanged: (v) {
                    setState(() => _enabled = v);
                    unawaited(_savePerception());
                  },
                ),
                if (_enabled) ...[
                  Divider(height: 16, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_desk_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '桌面忙闲与通话占用',
                    subtitle: '桌面客户端本地采样空闲、锁屏、通话占用与粗分类，绝不读取窗口标题、网址或按键',
                    value: _deskEnabled,
                    onChanged: (v) {
                      setState(() => _deskEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  if (_deskEnabled) ...[
                    Padding(
                      padding: const EdgeInsets.fromLTRB(8, 4, 4, 8),
                      child: Column(
                        children: [
                          ValueListenableBuilder<bool>(
                            valueListenable: widget.controller.clientDeskSendAppNameNotifier,
                            builder: (context, sendAppName, _) => _QuietSwitchTile(
                              key: const Key('perception_desk_local_redact_switch'),
                              contentPadding: const EdgeInsets.symmetric(vertical: 2),
                              title: '客户端就地脱敏（不发送具体 App 名）',
                              subtitle: '开启后仅把前台应用在本地归类为 7 种粗分类再发给服务端',
                              value: !sendAppName,
                              onChanged: (redact) {
                                widget.controller.setClientDeskSendAppName(!redact);
                              },
                            ),
                          ),
                          _QuietSwitchTile(
                            key: const Key('perception_desk_local_fallback_switch'),
                            contentPadding: const EdgeInsets.symmetric(vertical: 2),
                            title: '无客户端上报时由服务端本机兜底',
                            subtitle: '同机部署关窗不断感知；服务端部署在远程 Linux 时可关闭',
                            value: _deskLocalFallback,
                            onChanged: (v) {
                              setState(() => _deskLocalFallback = v);
                              unawaited(_savePerception());
                            },
                          ),
                          _buildStepperRow(
                            label: '空闲判定阈值',
                            valueText: '${_deskIdleThresholdMin}m',
                            onDec: _saving || _deskIdleThresholdMin <= 1
                                ? null
                                : () {
                                    setState(() => _deskIdleThresholdMin -= 1);
                                    unawaited(_savePerception());
                                  },
                            onInc: _saving || _deskIdleThresholdMin >= 60
                                ? null
                                : () {
                                    setState(() => _deskIdleThresholdMin += 1);
                                    unawaited(_savePerception());
                                  },
                          ),
                          _buildStepperRow(
                            label: '连续活跃容错间隔（倒水不断链）',
                            valueText: '${_deskStreakGraceMin}m',
                            onDec: _saving || _deskStreakGraceMin <= 1
                                ? null
                                : () {
                                    setState(() => _deskStreakGraceMin -= 1);
                                    unawaited(_savePerception());
                                  },
                            onInc: _saving || _deskStreakGraceMin >= 60
                                ? null
                                : () {
                                    setState(() => _deskStreakGraceMin += 1);
                                    unawaited(_savePerception());
                                  },
                          ),
                          _buildStepperRow(
                            label: '本机采样间隔',
                            valueText: '${_deskPollIntervalSec}s',
                            onDec: _saving || _deskPollIntervalSec <= 15
                                ? null
                                : () {
                                    setState(() => _deskPollIntervalSec = (_deskPollIntervalSec - 15).clamp(15, 600));
                                    unawaited(_savePerception());
                                  },
                            onInc: _saving || _deskPollIntervalSec >= 600
                                ? null
                                : () {
                                    setState(() => _deskPollIntervalSec = (_deskPollIntervalSec + 15).clamp(15, 600));
                                    unawaited(_savePerception());
                                  },
                          ),
                          const SizedBox(height: 8),
                          ValueListenableBuilder<List<UnclassifiedDeskAppView>>(
                            valueListenable: widget.controller.localUnclassifiedDeskAppsNotifier,
                            builder: (context, localUnclassified, _) {
                              final unclassified = _mergedUnclassifiedDeskApps(localUnclassified);
                              final customEntries = _deskAppCategories.entries.toList()
                                ..sort((a, b) => a.key.toLowerCase().compareTo(b.key.toLowerCase()));
                              return Column(
                                crossAxisAlignment: CrossAxisAlignment.stretch,
                                children: [
                                  if (unclassified.isNotEmpty)
                                    Container(
                                      key: const Key('perception_unclassified_apps_card'),
                                      margin: const EdgeInsets.only(bottom: 8),
                                      padding: const EdgeInsets.all(10),
                                      decoration: BoxDecoration(
                                        color: colors.mineralCanvas,
                                        borderRadius: BorderRadius.circular(10),
                                        border: Border.all(color: colors.hairline),
                                      ),
                                      child: Column(
                                        crossAxisAlignment: CrossAxisAlignment.stretch,
                                        children: [
                                          Text(
                                            '探测到未分类的桌面应用（点选归类）',
                                            style: TextStyle(
                                              fontSize: 12.5,
                                              fontWeight: FontWeight.w600,
                                              color: colors.inkDeep,
                                            ),
                                          ),
                                          const SizedBox(height: 3),
                                          Text(
                                            '归类后即时生效；选「保持其他」可不再提醒。',
                                            style: TextStyle(
                                              fontSize: 11.5,
                                              color: colors.inkQuiet,
                                            ),
                                          ),
                                          const SizedBox(height: 8),
                                          ...unclassified.map((item) => Padding(
                                                padding: const EdgeInsets.only(bottom: 8),
                                                child: Column(
                                                  crossAxisAlignment: CrossAxisAlignment.start,
                                                  children: [
                                                    Row(
                                                      children: [
                                                        Flexible(
                                                          child: Text(
                                                            item.appName,
                                                            overflow: TextOverflow.ellipsis,
                                                            style: TextStyle(
                                                              fontSize: 12.5,
                                                              fontWeight: FontWeight.w600,
                                                              color: colors.inkDeep,
                                                            ),
                                                          ),
                                                        ),
                                                        const SizedBox(width: 6),
                                                        Text(
                                                          '命中 ${item.count} 次',
                                                          style: TextStyle(
                                                            fontSize: 11,
                                                            color: colors.inkFaint,
                                                          ),
                                                        ),
                                                      ],
                                                    ),
                                                    const SizedBox(height: 5),
                                                    Wrap(
                                                      spacing: 5,
                                                      runSpacing: 5,
                                                      children: _kDeskCategoryOptions.map((opt) {
                                                        return InkWell(
                                                          borderRadius: BorderRadius.circular(6),
                                                          onTap: _savingAppCategory
                                                              ? null
                                                              : () => unawaited(
                                                                    _assignDeskAppCategory(
                                                                      item.appName,
                                                                      opt.$1,
                                                                    ),
                                                                  ),
                                                          child: Container(
                                                            padding: const EdgeInsets.symmetric(
                                                              horizontal: 8,
                                                              vertical: 3.5,
                                                            ),
                                                            decoration: BoxDecoration(
                                                              color: colors.letterSurface,
                                                              borderRadius: BorderRadius.circular(6),
                                                              border: Border.all(color: colors.hairline),
                                                            ),
                                                            child: Text(
                                                              opt.$2,
                                                              style: TextStyle(
                                                                fontSize: 11.5,
                                                                color: opt.$1 == 'other'
                                                                    ? colors.inkQuiet
                                                                    : colors.inkDeep,
                                                              ),
                                                            ),
                                                          ),
                                                        );
                                                      }).toList(growable: false),
                                                    ),
                                                  ],
                                                ),
                                              )),
                                        ],
                                      ),
                                    )
                                  else if (customEntries.isEmpty)
                                    Padding(
                                      padding: const EdgeInsets.only(bottom: 4),
                                      child: Text(
                                        '未命中内置分类的常用桌面应用会自动出现在这里，供你一键归类。',
                                        style: TextStyle(
                                          fontSize: 11.5,
                                          color: colors.inkFaint,
                                        ),
                                      ),
                                    ),
                                  if (customEntries.isNotEmpty)
                                    Container(
                                      key: const Key('perception_custom_app_categories_card'),
                                      padding: const EdgeInsets.all(10),
                                      decoration: BoxDecoration(
                                        color: colors.mineralCanvas,
                                        borderRadius: BorderRadius.circular(10),
                                        border: Border.all(color: colors.hairline),
                                      ),
                                      child: Column(
                                        crossAxisAlignment: CrossAxisAlignment.stretch,
                                        children: [
                                          Text(
                                            '已自定义应用分类（${customEntries.length}）',
                                            style: TextStyle(
                                              fontSize: 12.5,
                                              fontWeight: FontWeight.w600,
                                              color: colors.inkDeep,
                                            ),
                                          ),
                                          const SizedBox(height: 6),
                                          Wrap(
                                            spacing: 6,
                                            runSpacing: 6,
                                            children: customEntries.map((entry) {
                                              return Container(
                                                padding: const EdgeInsets.fromLTRB(8, 3, 4, 3),
                                                decoration: BoxDecoration(
                                                  color: colors.letterSurface,
                                                  borderRadius: BorderRadius.circular(7),
                                                  border: Border.all(color: colors.hairline),
                                                ),
                                                child: Row(
                                                  mainAxisSize: MainAxisSize.min,
                                                  children: [
                                                    Text(
                                                      entry.key,
                                                      style: TextStyle(
                                                        fontSize: 12,
                                                        fontWeight: FontWeight.w500,
                                                        color: colors.inkDeep,
                                                      ),
                                                    ),
                                                    const SizedBox(width: 4),
                                                    PopupMenuButton<String>(
                                                      tooltip: '修改分类',
                                                      enabled: !_savingAppCategory,
                                                      onSelected: (cat) => unawaited(
                                                        _assignDeskAppCategory(entry.key, cat),
                                                      ),
                                                      itemBuilder: (_) => _kDeskCategoryOptions
                                                          .map(
                                                            (opt) => PopupMenuItem<String>(
                                                              value: opt.$1,
                                                              child: Text(opt.$2),
                                                            ),
                                                          )
                                                          .toList(growable: false),
                                                      child: Container(
                                                        padding: const EdgeInsets.symmetric(
                                                          horizontal: 5,
                                                          vertical: 1,
                                                        ),
                                                        decoration: BoxDecoration(
                                                          color: colors.mineralCanvas,
                                                          borderRadius: BorderRadius.circular(4),
                                                        ),
                                                        child: Text(
                                                          _deskCategoryLabel(entry.value),
                                                          style: TextStyle(
                                                            fontSize: 11,
                                                            color: colors.inkQuiet,
                                                          ),
                                                        ),
                                                      ),
                                                    ),
                                                    const SizedBox(width: 2),
                                                    InkWell(
                                                      borderRadius: BorderRadius.circular(10),
                                                      onTap: _savingAppCategory
                                                          ? null
                                                          : () => unawaited(
                                                                _removeDeskAppCategory(entry.key),
                                                              ),
                                                      child: Padding(
                                                        padding: const EdgeInsets.all(2),
                                                        child: Icon(
                                                          Icons.close_rounded,
                                                          size: 13,
                                                          color: colors.inkFaint,
                                                        ),
                                                      ),
                                                    ),
                                                  ],
                                                ),
                                              );
                                            }).toList(growable: false),
                                          ),
                                        ],
                                      ),
                                    ),
                                ],
                              );
                            },
                          ),
                        ],
                      ),
                    ),
                  ],
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_place_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '语义地点（iOS 内置地理围栏 / 快捷指令）',
                    subtitle: '仅收 home / work / out 等语义标签，坐标仅留手机本地，服务端硬拦截 GPS 经纬度',
                    value: _placeEnabled,
                    onChanged: (v) {
                      setState(() => _placeEnabled = v);
                      unawaited(_savePerception());
                      if (v && widget.controller.perceptionReporter.supportsIosGeofence) {
                        unawaited(_loadGeofenceState());
                      }
                    },
                  ),
                  if (_placeEnabled && widget.controller.perceptionReporter.supportsIosGeofence) ...[
                    Container(
                      key: const Key('ios_geofence_card'),
                      margin: const EdgeInsets.fromLTRB(6, 4, 4, 8),
                      padding: const EdgeInsets.all(10),
                      decoration: BoxDecoration(
                        color: colors.mineralCanvas,
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: colors.hairline),
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          Text(
                            '手机本地地理围栏（无需配置定位快捷指令）',
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w500,
                              color: colors.inkDeep,
                            ),
                          ),
                          const SizedBox(height: 6),
                          Wrap(
                            spacing: 6,
                            runSpacing: 6,
                            children: [
                              OutlinedButton(
                                key: const Key('ios_geofence_mark_home'),
                                onPressed: _geofenceBusy ? null : () => unawaited(_markPlace('home', '在家')),
                                style: OutlinedButton.styleFrom(
                                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                                  minimumSize: Size.zero,
                                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                ),
                                child: const Text('把此处设为「家」', style: TextStyle(fontSize: 11.5)),
                              ),
                              OutlinedButton(
                                key: const Key('ios_geofence_mark_work'),
                                onPressed: _geofenceBusy ? null : () => unawaited(_markPlace('work', '公司')),
                                style: OutlinedButton.styleFrom(
                                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                                  minimumSize: Size.zero,
                                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                ),
                                child: const Text('把此处设为「公司」', style: TextStyle(fontSize: 11.5)),
                              ),
                              OutlinedButton(
                                key: const Key('ios_geofence_mark_custom'),
                                onPressed: _geofenceBusy ? null : () => unawaited(_promptCustomGeofence()),
                                style: OutlinedButton.styleFrom(
                                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                                  minimumSize: Size.zero,
                                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                ),
                                child: const Text('自定义地点', style: TextStyle(fontSize: 11.5)),
                              ),
                            ],
                          ),
                          if (_geofenceState != null && _geofenceState!.geofences.isNotEmpty) ...[
                            const SizedBox(height: 8),
                            Wrap(
                              spacing: 6,
                              runSpacing: 6,
                              children: [
                                for (final fence in _geofenceState!.geofences)
                                  InputChip(
                                    key: Key('ios_geofence_chip_${fence.value}'),
                                    label: Text(
                                      '${fence.label} · 半径 ${fence.radiusMeters}m',
                                      style: TextStyle(fontSize: 11.5, color: colors.inkDeep),
                                    ),
                                    onDeleted: _geofenceBusy
                                        ? null
                                        : () => unawaited(_removeGeofence(fence.id)),
                                    materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                    visualDensity: VisualDensity.compact,
                                  ),
                              ],
                            ),
                          ],
                          if (_geofenceState?.authorization == 'whenInUse') ...[
                            const SizedBox(height: 6),
                            Text(
                              '当前定位权限为「使用 App 期间」。如需关闭 App 后仍自动感应到家/离家，请在 iPhone 设置中改为「始终」。',
                              style: TextStyle(fontSize: 11, color: colors.inkQuiet, height: 1.4),
                            ),
                          ],
                          if (_geofenceError != null) ...[
                            const SizedBox(height: 6),
                            Text(_geofenceError!, style: TextStyle(fontSize: 11.5, color: colors.dangerInk)),
                          ],
                          if (_geofenceFeedback != null) ...[
                            const SizedBox(height: 6),
                            Text(
                              _geofenceFeedback!,
                              style: TextStyle(fontSize: 11.5, color: colors.statusSuccess),
                            ),
                          ],
                        ],
                      ),
                    ),
                  ],
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_phone_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '手机专注态（iOS 快捷指令动作）',
                    subtitle: '接收工作 / 驾驶 / 睡眠等专注模式开启与结束边沿',
                    value: _phoneEnabled,
                    onChanged: (v) {
                      setState(() => _phoneEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_weather_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '天气与剧变边沿',
                    subtitle: '免 Key Open-Meteo，仅在突降阵雨、雷暴或 24h 剧烈温差时触发变化事件',
                    value: _weatherEnabled,
                    onChanged: (v) {
                      setState(() => _weatherEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  if (_weatherEnabled) ...[
                    const SizedBox(height: 6),
                    Row(
                      children: [
                        Expanded(
                          child: TextField(
                            key: const Key('perception_weather_city_field'),
                            controller: _cityCtrl,
                            style: PsyberTheme.monoStyle.copyWith(fontSize: 12.5),
                            decoration: const InputDecoration(
                              labelText: '城市名（如 Shanghai / 上海）',
                              isDense: true,
                            ),
                            onSubmitted: (_) => unawaited(_savePerception()),
                          ),
                        ),
                        const SizedBox(width: 8),
                        FilledButton(
                          key: const Key('perception_weather_save_btn'),
                          onPressed: _saving ? null : () => unawaited(_savePerception()),
                          style: FilledButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                          ),
                          child: const Text('保存', style: TextStyle(fontSize: 12.5)),
                        ),
                      ],
                    ),
                    Padding(
                      padding: const EdgeInsets.fromLTRB(8, 6, 4, 4),
                      child: Column(
                        children: [
                          _buildStepperRow(
                            label: '24h 剧烈温差阈值',
                            valueText: '$_weatherTempSwingThresholdC℃',
                            onDec: _saving || _weatherTempSwingThresholdC <= 3
                                ? null
                                : () {
                                    setState(() => _weatherTempSwingThresholdC -= 1);
                                    unawaited(_savePerception());
                                  },
                            onInc: _saving || _weatherTempSwingThresholdC >= 15
                                ? null
                                : () {
                                    setState(() => _weatherTempSwingThresholdC += 1);
                                    unawaited(_savePerception());
                                  },
                          ),
                          _buildStepperRow(
                            label: '天气轮询间隔',
                            valueText: '${_weatherPollIntervalMin}m',
                            onDec: _saving || _weatherPollIntervalMin <= 15
                                ? null
                                : () {
                                    setState(() => _weatherPollIntervalMin = (_weatherPollIntervalMin - 15).clamp(15, 360));
                                    unawaited(_savePerception());
                                  },
                            onInc: _saving || _weatherPollIntervalMin >= 360
                                ? null
                                : () {
                                    setState(() => _weatherPollIntervalMin = (_weatherPollIntervalMin + 15).clamp(15, 360));
                                    unawaited(_savePerception());
                                  },
                          ),
                        ],
                      ),
                    ),
                  ],
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_music_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '音乐两态（正在听 / 停了）',
                    subtitle: '桌面端余光读取 Apple Music / Spotify 播放状态（暂停满 2 分钟才报停，绝不刷屏）',
                    value: _musicEnabled,
                    onChanged: (v) {
                      setState(() => _musicEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  if (_musicEnabled)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(8, 0, 4, 6),
                      child: _QuietSwitchTile(
                        key: const Key('perception_music_track_info_switch'),
                        contentPadding: const EdgeInsets.symmetric(vertical: 2),
                        title: '附带歌名与歌手',
                        subtitle: '关闭后仅保留“正在听音乐 / 停了”，不上传具体曲目名',
                        value: _musicIncludeTrackInfo,
                        onChanged: (v) {
                          setState(() => _musicIncludeTrackInfo = v);
                          unawaited(_savePerception());
                        },
                      ),
                    ),
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_routine_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '生活节律边沿（起床 / 睡前 / 低电）',
                    subtitle: '接收早晨闹钟停起床、深夜插电准备休息、低电量预警与昨晚睡眠粗档位',
                    value: _routineEnabled,
                    onChanged: (v) {
                      setState(() => _routineEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_ambient_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '零隐私环境增强（时区 / 调休 / AQI 与日落）',
                    subtitle: '不采集隐私内容：识别法定节假日与调休补班、按手机实际地理位置识别所在时区（坐标不离机）、补齐天气 AQI 与日落',
                    value: _ambientEnabled,
                    onChanged: (v) {
                      setState(() => _ambientEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  if (_ambientEnabled)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(8, 2, 4, 6),
                      child: Column(
                        children: [
                          _QuietSwitchTile(
                            key: const Key('perception_ambient_sync_tz_switch'),
                            contentPadding: const EdgeInsets.symmetric(vertical: 2),
                            title: '跨时区自动同步睡眠窗',
                            subtitle: '出差旅行到达新时区时按手机定位自动更新服务端时区（不读系统手动时区设置），防止半夜误醒',
                            value: _ambientAutoSyncTimezone,
                            onChanged: (v) {
                              setState(() => _ambientAutoSyncTimezone = v);
                              unawaited(_savePerception());
                            },
                          ),
                          _QuietSwitchTile(
                            key: const Key('perception_ambient_cn_holiday_switch'),
                            contentPadding: const EdgeInsets.symmetric(vertical: 2),
                            title: '启用中国法定节假日与调休识别',
                            subtitle: '周六调休补班或长假期间自动标注，避免周末/工作日错位',
                            value: _ambientRegion == 'CN',
                            onChanged: (v) {
                              setState(() => _ambientRegion = v ? 'CN' : 'NONE');
                              unawaited(_savePerception());
                            },
                          ),
                        ],
                      ),
                    ),
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_presence_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '多端在场感',
                    subtitle: '记录当前活跃的是手机还是电脑（仅更新快照，不写入账本历史）',
                    value: _presenceEnabled,
                    onChanged: (v) {
                      setState(() => _presenceEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_calendar_busy_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '脱敏日程忙闲时段',
                    subtitle: '仅接收纯忙闲时间块，服务端硬拦截任何标题、地点或参会人等日程明细',
                    value: _calendarBusyEnabled,
                    onChanged: (v) {
                      setState(() => _calendarBusyEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_habit_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '本地作息与互动节律基线（0-token 统计）',
                    subtitle: '仅统计互动与桌面时间戳（绝不读正文），分工作日/休息日推算常规活跃与高频时段；关闭时不计算、不落盘',
                    value: _habitEnabled,
                    onChanged: (v) {
                      setState(() => _habitEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                  if (_habitEnabled)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(8, 2, 4, 6),
                      child: Column(
                        children: [
                          _buildStepperRow(
                            label: '工作日回溯窗口',
                            valueText: '${_habitWorkdayWindowDays}天',
                            onDec: _saving || _habitWorkdayWindowDays <= 14
                                ? null
                                : () {
                                    setState(
                                      () => _habitWorkdayWindowDays = _stepHabitWindowDays(
                                        _habitWorkdayWindowDays,
                                        -7,
                                        14,
                                        45,
                                      ),
                                    );
                                    unawaited(_savePerception());
                                  },
                            onInc: _saving || _habitWorkdayWindowDays >= 45
                                ? null
                                : () {
                                    setState(
                                      () => _habitWorkdayWindowDays = _stepHabitWindowDays(
                                        _habitWorkdayWindowDays,
                                        7,
                                        14,
                                        45,
                                      ),
                                    );
                                    unawaited(_savePerception());
                                  },
                          ),
                          _buildStepperRow(
                            label: '休息日回溯窗口',
                            valueText: '${_habitOffdayWindowDays}天',
                            onDec: _saving || _habitOffdayWindowDays <= 28
                                ? null
                                : () {
                                    setState(
                                      () => _habitOffdayWindowDays = _stepHabitWindowDays(
                                        _habitOffdayWindowDays,
                                        -7,
                                        28,
                                        90,
                                      ),
                                    );
                                    unawaited(_savePerception());
                                  },
                            onInc: _saving || _habitOffdayWindowDays >= 90
                                ? null
                                : () {
                                    setState(
                                      () => _habitOffdayWindowDays = _stepHabitWindowDays(
                                        _habitOffdayWindowDays,
                                        7,
                                        28,
                                        90,
                                      ),
                                    );
                                    unawaited(_savePerception());
                                  },
                          ),
                        ],
                      ),
                    ),
                  Divider(height: 12, color: colors.hairline),
                  _QuietSwitchTile(
                    key: const Key('perception_log_switch'),
                    contentPadding: const EdgeInsets.symmetric(vertical: 4),
                    title: '记录本地调试日志',
                    subtitle: '写入 <dataDir>/logs/perception.jsonl，便于排查采样边沿与触发器护栏',
                    value: _logEnabled,
                    onChanged: (v) {
                      setState(() => _logEnabled = v);
                      unawaited(_savePerception());
                    },
                  ),
                ],
                if (_error != null) ...[
                  const SizedBox(height: 8),
                  Text(_error!, style: TextStyle(fontSize: 12, color: colors.dangerInk)),
                ],
                if (_feedback != null) ...[
                  const SizedBox(height: 8),
                  Text(_feedback!, style: TextStyle(fontSize: 12, color: colors.statusSuccess)),
                ],
              ],
            ),
          ),
        ),
        const SizedBox(height: 18),
        const _SectionLabel('透明感知账本与擦除权'),
        _SurfaceBox(
          child: Padding(
            key: const Key('perception_ledger_card'),
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        ledger == null
                            ? '此刻 $residentLabel 看得到什么'
                            : '此刻 $residentLabel 看得到什么 · 已设条件触发器 ${ledger.triggerCount} 条',
                        style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: colors.inkDeep),
                      ),
                    ),
                    IconButton(
                      key: const Key('perception_ledger_refresh_btn'),
                      tooltip: '刷新账本',
                      icon: Icon(PhosphorIconsLight.arrowClockwise, size: 16, color: colors.inkQuiet),
                      constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
                      padding: EdgeInsets.zero,
                      onPressed: _loadingLedger ? null : () => unawaited(_loadLedger()),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                if (_loadingLedger && ledger == null)
                  const Padding(
                    padding: EdgeInsets.symmetric(vertical: 16),
                    child: Center(child: SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))),
                  )
                else if (_ledgerError != null)
                  Text(_ledgerError!, style: TextStyle(fontSize: 12, color: colors.inkQuiet))
                else if (ledger != null) ...[
                  Builder(
                    builder: (context) {
                      final lines = _buildSnapshotLines(ledger);
                      if (lines.isEmpty) {
                        return Text(
                          '当前没有任何余光快照（关闭或尚未收到新状态）。',
                          style: TextStyle(fontSize: 12, color: colors.inkQuiet),
                        );
                      }
                      return Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        children: [
                          for (final item in lines)
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                              decoration: BoxDecoration(
                                color: colors.mineralCanvas,
                                borderRadius: BorderRadius.circular(8),
                                border: Border.all(color: colors.hairline),
                              ),
                              child: Text(
                                '${item.$1}：${item.$2}',
                                style: TextStyle(fontSize: 12, color: colors.inkDeep),
                              ),
                            ),
                        ],
                      );
                    },
                  ),
                  const SizedBox(height: 12),
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    children: [
                      OutlinedButton(
                        key: const Key('perception_clear_desk'),
                        onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('desk', '桌面记录')),
                        style: OutlinedButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        child: Text('清桌面 (${ledger.countOf('desk')})', style: const TextStyle(fontSize: 11.5)),
                      ),
                      OutlinedButton(
                        key: const Key('perception_clear_mobile'),
                        onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('mobile', '位置/手机/节律记录')),
                        style: OutlinedButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        child: Text(
                          '清移动 (${ledger.countOf('place') + ledger.countOf('phone') + ledger.countOf('routine')})',
                          style: const TextStyle(fontSize: 11.5),
                        ),
                      ),
                      if (ledger.countOf('music') > 0)
                        OutlinedButton(
                          key: const Key('perception_clear_music'),
                          onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('music', '音乐记录')),
                          style: OutlinedButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          child: Text('清音乐 (${ledger.countOf('music')})', style: const TextStyle(fontSize: 11.5)),
                        ),
                      if (ledger.countOf('calendar_busy') > 0)
                        OutlinedButton(
                          key: const Key('perception_clear_calendar'),
                          onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('calendar_busy', '日程忙闲记录')),
                          style: OutlinedButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          child: Text('清忙闲 (${ledger.countOf('calendar_busy')})', style: const TextStyle(fontSize: 11.5)),
                        ),
                      if (ledger.countOf('ambient') > 0)
                        OutlinedButton(
                          key: const Key('perception_clear_ambient'),
                          onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('ambient', '环境记录')),
                          style: OutlinedButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          child: Text('清环境 (${ledger.countOf('ambient')})', style: const TextStyle(fontSize: 11.5)),
                        ),
                      OutlinedButton(
                        key: const Key('perception_clear_weather'),
                        onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('weather', '天气记录')),
                        style: OutlinedButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        child: Text('清天气 (${ledger.countOf('weather')})', style: const TextStyle(fontSize: 11.5)),
                      ),
                      if (ledger.habitProfile != null || ledger.countOf('habit') > 0)
                        OutlinedButton(
                          key: const Key('perception_clear_habit'),
                          onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('habit', '作息与互动节律基线')),
                          style: OutlinedButton.styleFrom(
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          child: Text('清习惯 (${ledger.countOf('habit')})', style: const TextStyle(fontSize: 11.5)),
                        ),
                      OutlinedButton(
                        key: const Key('perception_clear_all'),
                        onPressed: _clearing || _recomputingHabit ? null : () => unawaited(_clearScope('all', '全部账本与日志')),
                        style: OutlinedButton.styleFrom(
                          foregroundColor: colors.dangerInk,
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        child: Text('全部清空 (${ledger.totalCount})', style: const TextStyle(fontSize: 11.5)),
                      ),
                    ],
                  ),
                  if (ledger.habitProfile != null) ...[
                    const SizedBox(height: 12),
                    Container(
                      key: const Key('perception_habit_profile_card'),
                      padding: const EdgeInsets.all(12),
                      decoration: BoxDecoration(
                        color: colors.mineralCanvas,
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: colors.hairline),
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          Wrap(
                            alignment: WrapAlignment.spaceBetween,
                            crossAxisAlignment: WrapCrossAlignment.center,
                            spacing: 8,
                            runSpacing: 4,
                            children: [
                              Text(
                                '作息与互动节律（统计推算）',
                                style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: colors.inkDeep),
                              ),
                              Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Tooltip(
                                    message: '清除此前删除水位，重新纳入历史纯时间戳计算（保留当日触发冷却）',
                                    child: TextButton(
                                      key: const Key('perception_habit_card_recompute_btn'),
                                      onPressed: _clearing || _recomputingHabit
                                          ? null
                                          : () => unawaited(_recomputeHabit()),
                                      style: TextButton.styleFrom(
                                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                                        minimumSize: Size.zero,
                                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                      ),
                                      child: Text(
                                        _recomputingHabit ? '重算中…' : '重算',
                                        style: const TextStyle(fontSize: 11.5),
                                      ),
                                    ),
                                  ),
                                  TextButton(
                                    key: const Key('perception_habit_card_clear_btn'),
                                    onPressed: _clearing || _recomputingHabit
                                        ? null
                                        : () => unawaited(_clearScope('habit', '作息与互动节律基线')),
                                    style: TextButton.styleFrom(
                                      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                                      minimumSize: Size.zero,
                                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                    ),
                                    child: const Text('一键清除', style: TextStyle(fontSize: 11.5)),
                                  ),
                                ],
                              ),
                            ],
                          ),
                          const SizedBox(height: 3),
                          Text(
                            '依据：${ledger.habitProfile!.dataBasis == 'desk_and_chat' ? '桌面活跃 + 对话时间戳' : '仅对话时间戳'}（纯本地 0-token 统计，绝不读取正文）',
                            style: TextStyle(fontSize: 11, color: colors.inkQuiet),
                          ),
                          const SizedBox(height: 8),
                          _buildHabitBucketRow(context, '工作日', ledger.habitProfile!.workday),
                          const SizedBox(height: 6),
                          _buildHabitBucketRow(context, '休息日', ledger.habitProfile!.offday),
                        ],
                      ),
                    ),
                  ],
                  if (ledger.recentEvents.isNotEmpty) ...[
                    const SizedBox(height: 12),
                    Divider(height: 1, color: colors.hairline),
                    const SizedBox(height: 8),
                    for (final ev in ledger.recentEvents.take(15))
                      Padding(
                        padding: const EdgeInsets.only(bottom: 6),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                              decoration: BoxDecoration(
                                color: colors.mineralCanvas,
                                borderRadius: BorderRadius.circular(5),
                              ),
                              child: Text(
                                _domainLabel(ev.domain),
                                style: TextStyle(fontSize: 10.5, color: colors.inkQuiet),
                              ),
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                ev.summary,
                                style: TextStyle(fontSize: 12, color: colors.inkDeep),
                              ),
                            ),
                            const SizedBox(width: 8),
                            Text(
                              _formatEpochTime(ev.createdAt),
                              style: PsyberTheme.monoStyle.copyWith(fontSize: 10.5, color: colors.inkFaint),
                            ),
                          ],
                        ),
                      ),
                  ],
                ],
              ],
            ),
          ),
        ),
        const SizedBox(height: 14),
        _SurfaceBox(
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                InkWell(
                  onTap: () => setState(() => _shortcutHelpExpanded = !_shortcutHelpExpanded),
                  child: Row(
                    children: [
                      Icon(
                        _shortcutHelpExpanded ? PhosphorIconsLight.caretDown : PhosphorIconsLight.caretRight,
                        size: 14,
                        color: colors.inkQuiet,
                      ),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          'iPhone 快捷指令接入（原生动作 10 秒配完 / HTTP 备用）',
                          style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w500, color: colors.inkDeep),
                        ),
                      ),
                    ],
                  ),
                ),
                if (_shortcutHelpExpanded) ...[
                  const SizedBox(height: 8),
                  Text(
                    '推荐（iOS 16+）：打开快捷指令 → 自动化 → 选「专注模式开/关」「闹钟停止」或「充电器连接」→ 搜 Psyber 选择「向 Psyber 汇报状态」→ 下拉选状态即可，自动复用已配对连接，无需手填 URL 或 Token。',
                    style: TextStyle(fontSize: 11.5, color: colors.inkDeep, height: 1.45),
                  ),
                  const SizedBox(height: 6),
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          'HTTP 备用：POST $reportEndpoint',
                          style: PsyberTheme.monoStyle.copyWith(fontSize: 11.5, color: colors.inkQuiet),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      IconButton(
                        icon: Icon(PhosphorIconsLight.copy, size: 15, color: colors.inkQuiet),
                        tooltip: '复制端点地址',
                        constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                        padding: EdgeInsets.zero,
                        onPressed: () async {
                          await Clipboard.setData(ClipboardData(text: reportEndpoint));
                          if (mounted) setState(() => _copiedHint = '已复制上报端点 URL');
                        },
                      ),
                    ],
                  ),
                  Text(
                    '手动 HTTP 时加头 Authorization: Bearer <设备Token>，JSON 如 {"sensor":"phone","value":"work"} 或 {"sensor":"routine","value":"woke_up"}。完整图文步骤见 docs/howto/perception-shortcuts.md。',
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet, height: 1.45),
                  ),
                  if (_copiedHint != null) ...[
                    const SizedBox(height: 4),
                    Text(_copiedHint!, style: TextStyle(fontSize: 11.5, color: colors.statusSuccess)),
                  ],
                ],
              ],
            ),
          ),
        ),
      ],
    );
  }
}
