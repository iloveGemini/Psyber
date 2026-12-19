import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/image_picker.dart';
import '../../core/media/system_audio_bridge.dart';
import '../../core/media/voice_bridge.dart';
import '../../core/models/models.dart';
import '../../core/state/app_controller.dart';
import '../../shared/glass_surface.dart';
import '../../shared/link_opener.dart';
import '../../shared/theme.dart';
import '../activities/activity_banner_slot.dart' show ActivityBannerSlot;
import '../activities/cinema_character_proposals.dart' show showCinemaProposalsDialog;
import '../chat/chat_page.dart';
import '../chat/widgets/app_drawers.dart';
import '../hub/book_reader_page.dart';
import '../hub/shelf_page.dart';
import '../music/music_drawer_sheet.dart';
import '../music/music_mini_capsule.dart';
import '../settings/settings_panel.dart';
import '../space/space_hub_page.dart';

/// 一级空间页签（对话 / 空间 / 架子）。
enum RoomTab {
  chat,
  space,
  shelf,
}

/// 空间优先主壳（RoomShell）：
/// - 承接 3 个平行一级空间：对话（Chat）/ 空间（书桌·抽屉·星图）/ 架子（Shelf）；
/// - 桌面端（>= 920px）左侧固定静室侧边栏原地切换；
/// - 移动端（< 920px）同构左侧滑出抽屉（左边缘右滑或左上角按钮呼出），释放底部完整阅读与输入高度；
/// - 跨空间常驻：放映伴看浮条（ActivityBannerSlot）、迷你唱片胶囊（MusicMiniCapsule）、全局快捷键（⌘, / ⌘\ / ⇧⌘M）。
class RoomShell extends StatefulWidget {
  const RoomShell({
    super.key,
    required this.controller,
    this.imagePicker,
    this.voiceBridge,
    this.systemAudioBridge,
  });

  final AppController controller;
  final ImageFilePicker? imagePicker;
  final VoiceBridge? voiceBridge;
  final SystemAudioBridge? systemAudioBridge;

  @override
  State<RoomShell> createState() => _RoomShellState();
}

class _RoomShellState extends State<RoomShell> {
  final _scaffoldKey = GlobalKey<ScaffoldState>();
  final _rightActivityAnchorKey = GlobalKey();
  final _voiceToggleTrigger = ValueNotifier<int>(0);

  RoomTab _activeTab = RoomTab.chat;
  SpaceSubTab _activeSpaceSubTab = SpaceSubTab.desk;
  int? _requestedDrawerTab;
  int _drawerTabRequestSeq = 0;
  bool _showDesktopSidebar = true;
  bool _settingsDialogOpen = false;

  @override
  void initState() {
    super.initState();
    widget.controller.settingsNotifier.addListener(_onSettingsUpdated);
  }

  @override
  void dispose() {
    widget.controller.settingsNotifier.removeListener(_onSettingsUpdated);
    _voiceToggleTrigger.dispose();
    super.dispose();
  }

  void _onSettingsUpdated() {
    final settings = widget.controller.settingsNotifier.value;
    if (settings != null && !settings.hubEnabled && _activeTab == RoomTab.shelf && mounted) {
      setState(() => _activeTab = RoomTab.chat);
    }
  }

  RoomTab _effectiveTab(SettingsSnapshot? settings) {
    final showShelf = settings == null || settings.hubEnabled;
    if (!showShelf && _activeTab == RoomTab.shelf) {
      return RoomTab.chat;
    }
    return _activeTab;
  }

  RoomNavDestination _destinationFor(RoomTab tab) => switch (tab) {
        RoomTab.chat => RoomNavDestination.chat,
        RoomTab.shelf => RoomNavDestination.shelf,
        RoomTab.space => switch (_activeSpaceSubTab) {
            SpaceSubTab.desk => RoomNavDestination.desk,
            SpaceSubTab.drawer => RoomNavDestination.drawer,
            SpaceSubTab.starmap => RoomNavDestination.starmap,
          },
      };

  bool get _isFullBleed =>
      _destinationFor(_effectiveTab(widget.controller.settingsNotifier.value)) ==
      RoomNavDestination.starmap;

  void _selectDestination(RoomNavDestination dest, {int? drawerInitialTab}) {
    setState(() {
      switch (dest) {
        case RoomNavDestination.chat:
          _activeTab = RoomTab.chat;
        case RoomNavDestination.desk:
          _activeTab = RoomTab.space;
          _activeSpaceSubTab = SpaceSubTab.desk;
        case RoomNavDestination.drawer:
          _activeTab = RoomTab.space;
          _activeSpaceSubTab = SpaceSubTab.drawer;
          if (drawerInitialTab != null) {
            _requestedDrawerTab = drawerInitialTab;
            _drawerTabRequestSeq += 1;
          }
        case RoomNavDestination.starmap:
          _activeTab = RoomTab.space;
          _activeSpaceSubTab = SpaceSubTab.starmap;
        case RoomNavDestination.shelf:
          _activeTab = RoomTab.shelf;
      }
    });
  }

  void _openSettings({SettingsSection? initialSection}) {
    final wide = MediaQuery.sizeOf(context).width >= PsyberTheme.desktopBreakpoint;
    if (wide) {
      if (_settingsDialogOpen) {
        Navigator.of(context, rootNavigator: true).maybePop();
        return;
      }
      _settingsDialogOpen = true;
      unawaited(
        showSettingsDialog(
          context,
          controller: widget.controller,
          imagePicker: widget.imagePicker,
          initialSection: initialSection ?? SettingsSection.modelUsage,
        ).whenComplete(() {
          _settingsDialogOpen = false;
        }),
      );
      return;
    }
    unawaited(
      Navigator.of(context).push<void>(
        MaterialPageRoute(
          builder: (_) => SettingsPage(
            controller: widget.controller,
            imagePicker: widget.imagePicker,
            initialSection: initialSection,
          ),
        ),
      ),
    );
  }

  void _openMobileLeftDrawer() {
    _scaffoldKey.currentState?.openDrawer();
  }

  void _openRightActivity() {
    final isWide = MediaQuery.sizeOf(context).width >= PsyberTheme.desktopBreakpoint;
    if (isWide) {
      unawaited(
        showActivityPopover(
          context,
          anchorKey: _rightActivityAnchorKey,
          controller: widget.controller,
        ),
      );
    } else {
      _scaffoldKey.currentState?.openEndDrawer();
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isWide = MediaQuery.sizeOf(context).width >= PsyberTheme.desktopBreakpoint;
    final isMacOs = !kIsWeb && defaultTargetPlatform == TargetPlatform.macOS;

    return CallbackShortcuts(
      bindings: <ShortcutActivator, VoidCallback>{
        SingleActivator(
          LogicalKeyboardKey.comma,
          meta: isMacOs,
          control: !isMacOs,
        ): _openSettings,
        SingleActivator(
          LogicalKeyboardKey.backslash,
          meta: isMacOs,
          control: !isMacOs,
        ): () {
          if (isWide) {
            setState(() => _showDesktopSidebar = !_showDesktopSidebar);
          }
        },
        SingleActivator(
          LogicalKeyboardKey.keyM,
          meta: isMacOs,
          control: !isMacOs,
          shift: true,
        ): () {
          if (_activeTab != RoomTab.chat) {
            setState(() => _activeTab = RoomTab.chat);
          }
          _voiceToggleTrigger.value += 1;
        },
      },
      child: Focus(
        autofocus: true,
        child: ValueListenableBuilder<SettingsSnapshot?>(
          valueListenable: widget.controller.settingsNotifier,
          builder: (context, settings, _) {
            final showShelf = settings == null || settings.hubEnabled;
            final effectiveTab = _effectiveTab(settings);
            final activeDestination = _destinationFor(effectiveTab);
            final keyboardOpen = MediaQuery.viewInsetsOf(context).bottom > 0;
            final showSolitudeBottomSwitcher =
                !isWide && effectiveTab != RoomTab.chat && !keyboardOpen;
            final mobileSolitudeBottomClearance = !isWide ? 76.0 : 0.0;
            return PsyberLinkScope(
              onOpenLink: (url) => unawaited(
                openPsyberLink(context, widget.controller, url),
              ),
              child: Scaffold(
              key: _scaffoldKey,
              drawerEdgeDragWidth: isWide ? 0 : 36,
              drawer: isWide
                  ? null
                  : LeftArchiveDrawer(
                      controller: widget.controller,
                      onOpenSettings: _openSettings,
                      onOpenModelSettings: () => _openSettings(
                        initialSection: SettingsSection.modelUsage,
                      ),
                      imagePicker: widget.imagePicker,
                      activeDestination: activeDestination,
                      onSelectDestination: _selectDestination,
                    ),
              endDrawer: isWide
                  ? null
                  : RightActivityDrawer(controller: widget.controller),
              body: Row(
                children: [
                  if (isWide && _showDesktopSidebar)
                    LeftArchiveSidebar(
                      controller: widget.controller,
                      onOpenSettings: _openSettings,
                      onOpenModelSettings: () => _openSettings(
                        initialSection: SettingsSection.modelUsage,
                      ),
                      onCollapse: () => setState(() => _showDesktopSidebar = false),
                      imagePicker: widget.imagePicker,
                      activeDestination: activeDestination,
                      onSelectDestination: _selectDestination,
                    ),
                  Expanded(
                    child: LayoutBuilder(
                      builder: (context, constraints) => Stack(
                        children: [
                          ValueListenableBuilder<ActivitySessionView?>(
                            valueListenable: widget.controller.activeActivityNotifier,
                            builder: (context, activity, _) {
                              final hasTopActivityBanner = !isWide && activity != null;
                              Widget pages = IndexedStack(
                                index: effectiveTab.index,
                                children: [
                                  ChatPage(
                                    controller: widget.controller,
                                    imagePicker: widget.imagePicker,
                                    voiceBridge: widget.voiceBridge,
                                    systemAudioBridge: widget.systemAudioBridge,
                                    embedded: true,
                                    hasTopActivityBanner: hasTopActivityBanner,
                                    onOpenMobileStatus: _openMobileLeftDrawer,
                                    onOpenRightActivity: _openRightActivity,
                                    onOpenSettingsSection: (section) =>
                                        _openSettings(initialSection: section),
                                    externalVoiceToggleTrigger: _voiceToggleTrigger,
                                  ),
                                  SpaceHubPage(
                                    controller: widget.controller,
                                    activeSubTab: _activeSpaceSubTab,
                                    onSelectSubTab: (sub) =>
                                        setState(() => _activeSpaceSubTab = sub),
                                    imagePicker: widget.imagePicker,
                                    showTopSwitcher: !isWide,
                                    hasTopActivityBanner: hasTopActivityBanner,
                                    bottomInsetClearance:
                                        mobileSolitudeBottomClearance,
                                    requestedDrawerTab: _requestedDrawerTab,
                                    drawerTabRequestSeq: _drawerTabRequestSeq,
                                    onOpenMobileStatus: _openMobileLeftDrawer,
                                    onOpenRightActivity: _openRightActivity,
                                    isWide: isWide,
                                    desktopSidebarCollapsed: !_showDesktopSidebar,
                                    onToggleImmersive: () => setState(
                                      () => _showDesktopSidebar = !_showDesktopSidebar,
                                    ),
                                  ),
                                  ShelfPage(
                                    controller: widget.controller,
                                    embedded: true,
                                    isWide: isWide,
                                    desktopSidebarCollapsed: !_showDesktopSidebar,
                                    hasTopActivityBanner: hasTopActivityBanner,
                                    bottomClearance:
                                        mobileSolitudeBottomClearance,
                                    imagePicker: widget.imagePicker,
                                    onDiscussInChat: () => _selectDestination(
                                      RoomNavDestination.chat,
                                    ),
                                    onOpenMobileStatus:
                                        isWide ? null : _openMobileLeftDrawer,
                                    onOpenRightActivity:
                                        isWide ? null : _openRightActivity,
                                  ),
                                ],
                              );
                              if (hasTopActivityBanner) {
                                pages = MediaQuery.removePadding(
                                  context: context,
                                  removeTop: true,
                                  child: pages,
                                );
                              }
                              return Column(
                                children: [
                                  if (activity != null)
                                    ValueListenableBuilder<List<CinemaCharacterProposal>>(
                                      valueListenable:
                                          widget.controller.cinemaProposalsNotifier,
                                      builder: (context, proposals, _) =>
                                          ValueListenableBuilder<bool>(
                                        valueListenable:
                                            widget.controller.cinemaOverlay.activeNotifier,
                                        builder: (context, overlayActive, _) =>
                                            ValueListenableBuilder<String>(
                                          valueListenable: widget
                                              .controller.cinemaOverlay.hotkeyLabelNotifier,
                                          builder: (context, hotkeyLabel, _) =>
                                              ValueListenableBuilder<bool>(
                                            valueListenable: widget
                                                .controller.capturingCinemaAudioNotifier,
                                            builder: (context, capturingAudio, _) {
                                              final isReading = activity.slug == 'reading';
                                              final audioRewindEnabled =
                                                  activity.slug == 'cinema' &&
                                                  activity.metadata['audioRewindEnabled'] != false;
                                              final readingItemId =
                                                  (activity.metadata['itemId'] as String?)?.trim();
                                              final readingChapter =
                                                  (activity.metadata['chapterIndex'] as num?)?.toInt() ?? 1;
                                              final readingPara =
                                                  (activity.metadata['paraIndex'] as num?)?.toInt() ?? 0;
                                              final banner = ActivityBannerSlot(
                                                session: activity,
                                                profile:
                                                    widget.controller.profileNotifier.value,
                                                onEndActivity: isReading
                                                    ? widget.controller.endReadingActivity
                                                    : widget.controller.endActiveCinema,
                                                onResumeReading: (isReading &&
                                                        readingItemId != null &&
                                                        readingItemId.isNotEmpty)
                                                    ? () {
                                                        unawaited(
                                                          Navigator.of(context).push<void>(
                                                            MaterialPageRoute<void>(
                                                              builder: (_) => BookReaderPage(
                                                                controller: widget.controller,
                                                                itemId: readingItemId,
                                                                bookTitle: activity.title,
                                                                initialChapter: readingChapter,
                                                                initialPara: readingPara,
                                                                onDiscussInChat: () =>
                                                                    _selectDestination(
                                                                  RoomNavDestination.chat,
                                                                ),
                                                              ),
                                                            ),
                                                          ),
                                                        );
                                                      }
                                                    : null,
                                                pendingProposalsCount: proposals.length,
                                                onOpenProposals: proposals.isEmpty
                                                    ? null
                                                    : () => unawaited(
                                                          showCinemaProposalsDialog(
                                                            context,
                                                            widget.controller,
                                                          ),
                                                        ),
                                                overlaySupported: widget
                                                    .controller.cinemaOverlay.isSupported,
                                                overlayActive: overlayActive,
                                                overlayHotkeyLabel: hotkeyLabel,
                                                onToggleOverlay: widget.controller
                                                        .cinemaOverlay.isSupported
                                                    ? () async {
                                                        await widget
                                                            .controller.cinemaOverlay
                                                            .toggle();
                                                      }
                                                    : null,
                                                audioRewindEnabled: audioRewindEnabled,
                                                capturingAudio: capturingAudio,
                                                onCaptureAudio: audioRewindEnabled
                                                    ? () async {
                                                        await widget.controller
                                                            .captureCinemaAudioToDraft();
                                                      }
                                                    : null,
                                              );
                                              if (isWide) return banner;
                                              return SafeArea(
                                                bottom: false,
                                                child: Padding(
                                                  padding: EdgeInsets.only(
                                                    top: isMacOs ? 24 : 0,
                                                  ),
                                                  child: banner,
                                                ),
                                              );
                                            },
                                          ),
                                        ),
                                      ),
                                    ),
                                  Expanded(child: pages),
                                ],
                              );
                            },
                          ),
                          if (isWide && !_showDesktopSidebar)
                            Positioned(
                              top: 10,
                              left: isMacOs ? 76 : 12,
                              child: _isFullBleed
                                  ? PsyberGlassSurface(
                                      borderRadius: BorderRadius.circular(18),
                                      tintColor:
                                          const Color(0xFF1D2633).withValues(alpha: 0.62),
                                      borderColor:
                                          const Color(0xFFE8E2D6).withValues(alpha: 0.16),
                                      showShadow: true,
                                      child: IconButton(
                                        key: const Key('left_drawer_button'),
                                        tooltip: '展开侧边栏 (⌘\\)',
                                        constraints: const BoxConstraints.tightFor(
                                          width: 34,
                                          height: 34,
                                        ),
                                        padding: EdgeInsets.zero,
                                        icon: const Icon(
                                          PhosphorIconsLight.sidebarSimple,
                                          size: 18,
                                          color: Color(0xFFE8E2D6),
                                        ),
                                        onPressed: () =>
                                            setState(() => _showDesktopSidebar = true),
                                      ),
                                    )
                                  : IconButton(
                                      key: const Key('left_drawer_button'),
                                      tooltip: '展开侧边栏 (⌘\\)',
                                      icon: Icon(
                                        PhosphorIconsLight.sidebarSimple,
                                        size: 19,
                                        color: colors.inkQuiet,
                                      ),
                                      onPressed: () =>
                                          setState(() => _showDesktopSidebar = true),
                                    ),
                            ),
                          if (isWide)
                            Positioned(
                              top: 10,
                              right: 12,
                              child: KeyedSubtree(
                                key: _rightActivityAnchorKey,
                                child: ValueListenableBuilder<ActivitySessionView?>(
                                  valueListenable:
                                      widget.controller.activeActivityNotifier,
                                  builder: (context, activity, _) {
                                    final btn = IconButton(
                                      key: const Key('right_drawer_button'),
                                      tooltip: '常用活动',
                                      constraints: _isFullBleed
                                          ? const BoxConstraints.tightFor(
                                              width: 34,
                                              height: 34,
                                            )
                                          : null,
                                      padding: _isFullBleed ? EdgeInsets.zero : null,
                                      icon: Stack(
                                        clipBehavior: Clip.none,
                                        children: [
                                          Icon(
                                            activity != null
                                                ? (activity.slug == 'reading'
                                                    ? PhosphorIconsLight.bookOpenText
                                                    : PhosphorIconsLight.filmStrip)
                                                : PhosphorIconsLight.squaresFour,
                                            size: _isFullBleed ? 18 : 19,
                                            color: _isFullBleed
                                                ? const Color(0xFFE8E2D6)
                                                : colors.inkQuiet,
                                          ),
                                          if (activity != null)
                                            Positioned(
                                              right: -2,
                                              top: -2,
                                              child: Container(
                                                width: 7,
                                                height: 7,
                                                decoration: BoxDecoration(
                                                  color: colors.statusSuccess,
                                                  shape: BoxShape.circle,
                                                ),
                                              ),
                                            ),
                                        ],
                                      ),
                                      onPressed: _openRightActivity,
                                    );
                                    if (!_isFullBleed) return btn;
                                    return PsyberGlassSurface(
                                      borderRadius: BorderRadius.circular(18),
                                      tintColor:
                                          const Color(0xFF1D2633).withValues(alpha: 0.62),
                                      borderColor:
                                          const Color(0xFFE8E2D6).withValues(alpha: 0.16),
                                      showShadow: true,
                                      child: btn,
                                    );
                                  },
                                ),
                              ),
                            ),
                          if (showSolitudeBottomSwitcher)
                            Positioned(
                              left: 16,
                              right: 16,
                              bottom: 0,
                              child: SafeArea(
                                top: false,
                                child: Padding(
                                  padding: const EdgeInsets.only(bottom: 12),
                                  child: Center(
                                    child: ListenableBuilder(
                                      listenable: Listenable.merge(<Listenable>[
                                        widget.controller.deskUnseenCountNotifier,
                                        widget.controller
                                            .pendingIncomingDrawerRequestCountNotifier,
                                        widget.controller.hubUnseenCountNotifier,
                                      ]),
                                      builder: (context, _) =>
                                          _SolitudeBottomSwitcher(
                                        activeDestination: activeDestination,
                                        showShelf: showShelf,
                                        deskUnseenCount: widget
                                            .controller.deskUnseenCountNotifier.value,
                                        pendingDrawerCount: widget
                                            .controller
                                            .pendingIncomingDrawerRequestCountNotifier
                                            .value,
                                        hubUnseenCount: widget
                                            .controller.hubUnseenCountNotifier.value,
                                        darkOverlay: _isFullBleed,
                                        onSelect: _selectDestination,
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          MusicMiniCapsule(
                            controller: widget.controller.musicController,
                            viewportSize: constraints.biggest,
                            onOpenDrawer: () => unawaited(
                              showMusicDrawerSheet(
                                context,
                                controller: widget.controller,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
            );
          },
        ),
      ),
    );
  }
}

/// 移动端「独处」态底部悬浮切换胶囊（书桌 / 抽屉 / 星图 / 架子），仅在非对话页且软键盘收起时显示。
class _SolitudeBottomSwitcher extends StatelessWidget {
  const _SolitudeBottomSwitcher({
    required this.activeDestination,
    required this.showShelf,
    required this.deskUnseenCount,
    required this.pendingDrawerCount,
    required this.hubUnseenCount,
    required this.darkOverlay,
    required this.onSelect,
  });

  final RoomNavDestination activeDestination;
  final bool showShelf;
  final int deskUnseenCount;
  final int pendingDrawerCount;
  final int hubUnseenCount;
  final bool darkOverlay;
  final ValueChanged<RoomNavDestination> onSelect;

  @override
  Widget build(BuildContext context) {
    final glassTint = darkOverlay
        ? const Color(0xFF1D2633).withValues(alpha: 0.72)
        : null;
    final glassBorder = darkOverlay
        ? const Color(0xFFE8E2D6).withValues(alpha: 0.16)
        : null;
    return PsyberGlassSurface(
      key: const Key('space_subtab_glass_capsule'),
      borderRadius: BorderRadius.circular(24),
      tintColor: glassTint,
      borderColor: glassBorder,
      padding: const EdgeInsets.all(4),
      showShadow: true,
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          _SolitudeNavPill(
            key: const Key('space_subtab_desk'),
            label: '书桌',
            badgeCount: deskUnseenCount,
            selected: activeDestination == RoomNavDestination.desk,
            darkOverlay: darkOverlay,
            onTap: () => onSelect(RoomNavDestination.desk),
          ),
          _SolitudeNavPill(
            key: const Key('space_subtab_drawer'),
            label: '抽屉',
            badgeCount: pendingDrawerCount,
            selected: activeDestination == RoomNavDestination.drawer,
            darkOverlay: darkOverlay,
            onTap: () => onSelect(RoomNavDestination.drawer),
          ),
          _SolitudeNavPill(
            key: const Key('space_subtab_starmap'),
            label: '星图',
            selected: activeDestination == RoomNavDestination.starmap,
            darkOverlay: darkOverlay,
            onTap: () => onSelect(RoomNavDestination.starmap),
          ),
          if (showShelf)
            _SolitudeNavPill(
              key: const Key('space_subtab_shelf'),
              label: '架子',
              badgeCount: hubUnseenCount,
              selected: activeDestination == RoomNavDestination.shelf,
              darkOverlay: darkOverlay,
              onTap: () => onSelect(RoomNavDestination.shelf),
            ),
        ],
      ),
    );
  }
}

class _SolitudeNavPill extends StatelessWidget {
  const _SolitudeNavPill({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
    this.badgeCount = 0,
    this.darkOverlay = false,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;
  final int badgeCount;
  final bool darkOverlay;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final selectedBg = darkOverlay
        ? const Color(0xFFE8E2D6).withValues(alpha: 0.18)
        : colors.accentSoft;
    final selectedFg = darkOverlay ? const Color(0xFFF3EFE6) : colors.inkDeep;
    final idleFg = darkOverlay
        ? const Color(0xFFC3BEB4).withValues(alpha: 0.82)
        : colors.inkQuiet;
    return Material(
      color: selected ? selectedBg : Colors.transparent,
      borderRadius: BorderRadius.circular(20),
      child: InkWell(
        borderRadius: BorderRadius.circular(20),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 15, vertical: 8),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                label,
                style: TextStyle(
                  fontSize: 13.5,
                  fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                  color: selected ? selectedFg : idleFg,
                ),
              ),
              if (badgeCount > 0) ...[
                const SizedBox(width: 4),
                Container(
                  width: 6,
                  height: 6,
                  decoration: BoxDecoration(
                    color: colors.thresholdAmber,
                    shape: BoxShape.circle,
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
