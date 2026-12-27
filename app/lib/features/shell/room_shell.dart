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
import '../hub/living_space_pages.dart';
import '../settings/settings_panel.dart';
import '../space/space_hub_page.dart';

/// 空间优先主壳（RoomShell · Spec 12）：
/// - 承接 5 个平行一级生活空间：对话 / 书桌（含抽屉与星图）/ 书架 / 唱片机 / 影院；
/// - 桌面端（>= 920px）左侧固定静室侧边栏原地切换，`IndexedStack` 保活各空间状态；
/// - 移动端（< 920px）同构左滑抽屉切换各空间；
/// - 跨空间常驻：放映伴看/伴读浮条（ActivityBannerSlot）、全局快捷键（⌘, 设置 / ⌘\ 折栏 / ⇧⌘M 切唱片机）。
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

  RoomNavDestination _activeDestination = RoomNavDestination.chat;
  SpaceSubTab _activeSpaceSubTab = SpaceSubTab.desk;
  bool _showDesktopSidebar = true;
  bool _settingsDialogOpen = false;

  @override
  void initState() {
    super.initState();
    widget.controller.settingsNotifier.addListener(_onSettingsUpdated);
    widget.controller.navigateToSpaceRequestNotifier
        .addListener(_onNavigateToSpaceRequested);
    widget.controller.setActiveRoomSpace(_activeDestination.name);
  }

  @override
  void dispose() {
    widget.controller.settingsNotifier.removeListener(_onSettingsUpdated);
    widget.controller.navigateToSpaceRequestNotifier
        .removeListener(_onNavigateToSpaceRequested);
    _voiceToggleTrigger.dispose();
    super.dispose();
  }

  bool _isHubDestination(RoomNavDestination dest) =>
      dest == RoomNavDestination.bookshelf ||
      dest == RoomNavDestination.turntable ||
      dest == RoomNavDestination.cinema;

  void _onSettingsUpdated() {
    final settings = widget.controller.settingsNotifier.value;
    if (settings != null &&
        !settings.hubEnabled &&
        _isHubDestination(_activeDestination) &&
        mounted) {
      setState(() => _activeDestination = RoomNavDestination.chat);
      widget.controller.setActiveRoomSpace(RoomNavDestination.chat.name);
    }
  }

  void _onNavigateToSpaceRequested() {
    final req = widget.controller.navigateToSpaceRequestNotifier.value;
    if (req == null || !mounted) return;
    RoomNavDestination? target;
    for (final dest in RoomNavDestination.values) {
      if (dest.name == req.space) {
        target = dest;
        break;
      }
    }
    if (target == null) return;
    final settings = widget.controller.settingsNotifier.value;
    final showHubSpaces = settings == null || settings.hubEnabled;
    final resolved = (!showHubSpaces && _isHubDestination(target))
        ? RoomNavDestination.chat
        : target;
    _selectDestination(resolved);
  }

  RoomNavDestination _effectiveDestination(SettingsSnapshot? settings) {
    final showHubSpaces = settings == null || settings.hubEnabled;
    if (!showHubSpaces && _isHubDestination(_activeDestination)) {
      return RoomNavDestination.chat;
    }
    return _activeDestination;
  }

  bool get _isFullBleed =>
      _effectiveDestination(widget.controller.settingsNotifier.value) ==
          RoomNavDestination.desk &&
      _activeSpaceSubTab == SpaceSubTab.starmap;

  void _selectDestination(RoomNavDestination dest) {
    widget.controller.setActiveRoomSpace(dest.name);
    if (_activeDestination == dest) return;
    setState(() => _activeDestination = dest);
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
          onOpenBookshelf: () => _selectDestination(RoomNavDestination.bookshelf),
          onDiscussInChat: () => _selectDestination(RoomNavDestination.chat),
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
          final settings = widget.controller.settingsNotifier.value;
          if (settings == null || settings.hubEnabled) {
            _selectDestination(RoomNavDestination.turntable);
          }
        },
      },
      child: Focus(
        autofocus: true,
        child: ValueListenableBuilder<SettingsSnapshot?>(
          valueListenable: widget.controller.settingsNotifier,
          builder: (context, settings, _) {
            final activeDestination = _effectiveDestination(settings);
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
                    : RightActivityDrawer(
                        controller: widget.controller,
                        onOpenBookshelf: () => _selectDestination(
                          RoomNavDestination.bookshelf,
                        ),
                        onDiscussInChat: () => _selectDestination(
                          RoomNavDestination.chat,
                        ),
                      ),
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
                                // Spec 12 §4.1：独看记录模式不在顶部悬挂伴看横幅打扰主聊天
                                final bannerActivity =
                                    (activity != null && !activity.isSoloCinema) ? activity : null;
                                final hasTopActivityBanner = !isWide && bannerActivity != null;
                                Widget pages = IndexedStack(
                                  index: activeDestination.index,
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
                                      isVisible: activeDestination ==
                                          RoomNavDestination.desk,
                                      onSelectSubTab: (sub) =>
                                          setState(() => _activeSpaceSubTab = sub),
                                      imagePicker: widget.imagePicker,
                                      showTopSwitcher: !isWide,
                                      hasTopActivityBanner: hasTopActivityBanner,
                                      bottomInsetClearance: 0.0,
                                      onOpenMobileStatus: _openMobileLeftDrawer,
                                      onOpenRightActivity: _openRightActivity,
                                      isWide: isWide,
                                      desktopSidebarCollapsed: !_showDesktopSidebar,
                                      onToggleImmersive: () => setState(
                                        () => _showDesktopSidebar = !_showDesktopSidebar,
                                      ),
                                    ),
                                    BookshelfPage(
                                      controller: widget.controller,
                                      embedded: true,
                                      isWide: isWide,
                                      desktopSidebarCollapsed: !_showDesktopSidebar,
                                      hasTopActivityBanner: hasTopActivityBanner,
                                      bottomClearance: 0.0,
                                      imagePicker: widget.imagePicker,
                                      onDiscussInChat: () => _selectDestination(
                                        RoomNavDestination.chat,
                                      ),
                                      onOpenMobileStatus:
                                          isWide ? null : _openMobileLeftDrawer,
                                      onOpenRightActivity:
                                          isWide ? null : _openRightActivity,
                                    ),
                                    TurntablePage(
                                      controller: widget.controller,
                                      embedded: true,
                                      isWide: isWide,
                                      isVisible: activeDestination ==
                                          RoomNavDestination.turntable,
                                      desktopSidebarCollapsed: !_showDesktopSidebar,
                                      hasTopActivityBanner: hasTopActivityBanner,
                                      bottomClearance: 0.0,
                                      imagePicker: widget.imagePicker,
                                      onDiscussInChat: () => _selectDestination(
                                        RoomNavDestination.chat,
                                      ),
                                      onOpenMobileStatus:
                                          isWide ? null : _openMobileLeftDrawer,
                                      onOpenRightActivity:
                                          isWide ? null : _openRightActivity,
                                    ),
                                    CinemaPage(
                                      controller: widget.controller,
                                      embedded: true,
                                      isWide: isWide,
                                      desktopSidebarCollapsed: !_showDesktopSidebar,
                                      hasTopActivityBanner: hasTopActivityBanner,
                                      bottomClearance: 0.0,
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
                                    if (bannerActivity != null)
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
                                                final isReading = bannerActivity.slug == 'reading';
                                                final audioRewindEnabled =
                                                    bannerActivity.slug == 'cinema' &&
                                                    bannerActivity.metadata['audioRewindEnabled'] != false;
                                                final readingItemId =
                                                    (bannerActivity.metadata['itemId'] as String?)?.trim();
                                                final readingChapter =
                                                    (bannerActivity.metadata['chapterIndex'] as num?)?.toInt() ?? 1;
                                                final readingPara =
                                                    (bannerActivity.metadata['paraIndex'] as num?)?.toInt() ?? 0;
                                                final banner = ActivityBannerSlot(
                                                  session: bannerActivity,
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
                                                                  bookTitle: bannerActivity.title,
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
                                        tooltip: '最近活动',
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
