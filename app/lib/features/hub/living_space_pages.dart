import 'package:flutter/material.dart';

import '../../core/media/image_picker.dart';
import '../../core/state/app_controller.dart';
import '../music/turntable_player_page.dart';
import 'book_file_picker.dart';
import 'shelf_page.dart';

/// Spec 12 §3.1 · 「书架」一级生活空间：
/// - 已导入正文电子书点击直进阅读器续读；
/// - 纸质书/手账点击进详情页，电子书亦保留右侧手账入口与阅读器内入口。
class BookshelfPage extends StatelessWidget {
  const BookshelfPage({
    super.key,
    required this.controller,
    this.embedded = false,
    this.isWide = false,
    this.desktopSidebarCollapsed = false,
    this.bottomClearance = 0,
    this.onOpenMobileStatus,
    this.onOpenRightActivity,
    this.hasTopActivityBanner = false,
    this.imagePicker,
    this.bookFilePicker,
    this.bookFilesPicker,
    this.onDiscussInChat,
  });

  final AppController controller;
  final bool embedded;
  final bool isWide;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;
  final VoidCallback? onOpenMobileStatus;
  final VoidCallback? onOpenRightActivity;
  final bool hasTopActivityBanner;
  final ImageFilePicker? imagePicker;
  final BookFilePicker? bookFilePicker;
  final BookFilesPicker? bookFilesPicker;
  final VoidCallback? onDiscussInChat;

  @override
  Widget build(BuildContext context) {
    return ShelfPage(
      key: const Key('bookshelf_space_page'),
      controller: controller,
      fixedKind: 'book',
      spaceTitle: '书架',
      embedded: embedded,
      isWide: isWide,
      desktopSidebarCollapsed: desktopSidebarCollapsed,
      bottomClearance: bottomClearance,
      onOpenMobileStatus: onOpenMobileStatus,
      onOpenRightActivity: onOpenRightActivity,
      hasTopActivityBanner: hasTopActivityBanner,
      imagePicker: imagePicker,
      bookFilePicker: bookFilePicker,
      bookFilesPicker: bookFilesPicker,
      onDiscussInChat: onDiscussInChat,
    );
  }
}

/// Spec 13 · 「唱片机」一体化播放器一级空间：
/// 直接挂载 [TurntablePlayerPage]（我的网易云 / 发现与漫游 / 搜索 + 底部常驻播控栏 + 沉浸播放页）。
class TurntablePage extends StatelessWidget {
  const TurntablePage({
    super.key,
    required this.controller,
    this.embedded = false,
    this.isWide = false,
    this.isVisible = true,
    this.desktopSidebarCollapsed = false,
    this.bottomClearance = 0,
    this.onOpenMobileStatus,
    this.onOpenRightActivity,
    this.hasTopActivityBanner = false,
    this.imagePicker,
    this.onDiscussInChat,
  });

  final AppController controller;
  final bool embedded;
  final bool isWide;
  final bool isVisible;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;
  final VoidCallback? onOpenMobileStatus;
  final VoidCallback? onOpenRightActivity;
  final bool hasTopActivityBanner;
  final ImageFilePicker? imagePicker;
  final VoidCallback? onDiscussInChat;

  @override
  Widget build(BuildContext context) {
    return TurntablePlayerPage(
      controller: controller,
      embedded: embedded,
      isWide: isWide,
      isVisible: isVisible,
      desktopSidebarCollapsed: desktopSidebarCollapsed,
      bottomClearance: bottomClearance,
      onOpenMobileStatus: onOpenMobileStatus,
      onOpenRightActivity: onOpenRightActivity,
      hasTopActivityBanner: hasTopActivityBanner,
      imagePicker: imagePicker,
      onDiscussInChat: onDiscussInChat,
    );
  }
}

/// Spec 12 §3.3 · 「影院」一级生活空间：
/// - Phase 1 承接片单、双人进度、在看 `+1 集` 快捷记进度与分集剧情详情；
/// - Phase 3 将新增顶部「独看记录 / 一起看」双模式控制台与 `watchSource` 一键拉起视频 App。
class CinemaPage extends StatelessWidget {
  const CinemaPage({
    super.key,
    required this.controller,
    this.embedded = false,
    this.isWide = false,
    this.desktopSidebarCollapsed = false,
    this.bottomClearance = 0,
    this.onOpenMobileStatus,
    this.onOpenRightActivity,
    this.hasTopActivityBanner = false,
    this.imagePicker,
    this.onDiscussInChat,
  });

  final AppController controller;
  final bool embedded;
  final bool isWide;
  final bool desktopSidebarCollapsed;
  final double bottomClearance;
  final VoidCallback? onOpenMobileStatus;
  final VoidCallback? onOpenRightActivity;
  final bool hasTopActivityBanner;
  final ImageFilePicker? imagePicker;
  final VoidCallback? onDiscussInChat;

  @override
  Widget build(BuildContext context) {
    return ShelfPage(
      key: const Key('cinema_space_page'),
      controller: controller,
      fixedKind: 'screen',
      spaceTitle: '影院',
      embedded: embedded,
      isWide: isWide,
      desktopSidebarCollapsed: desktopSidebarCollapsed,
      bottomClearance: bottomClearance,
      onOpenMobileStatus: onOpenMobileStatus,
      onOpenRightActivity: onOpenRightActivity,
      hasTopActivityBanner: hasTopActivityBanner,
      imagePicker: imagePicker,
      onDiscussInChat: onDiscussInChat,
    );
  }
}
