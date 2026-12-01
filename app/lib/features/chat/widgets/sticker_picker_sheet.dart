import 'dart:async';

import 'package:flutter/material.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../../core/models/models.dart';
import '../../../shared/theme.dart';

/// 真图贴纸选择弹窗：
/// 按 pack 分组筛选，4 列缩略图网格带 Bearer Token 拉取真实贴纸（无图/离线时回退文字卡）。
class StickerPickerDialog extends StatefulWidget {
  const StickerPickerDialog({
    super.key,
    required this.stickersFuture,
    required this.profile,
    required this.onSelect,
    this.onUploadSticker,
  });

  final Future<List<StickerView>> stickersFuture;
  final ConnectionProfile? profile;
  final void Function(StickerView sticker) onSelect;
  final VoidCallback? onUploadSticker;

  @override
  State<StickerPickerDialog> createState() => _StickerPickerDialogState();
}

class _StickerPickerDialogState extends State<StickerPickerDialog> {
  static const int _maxFrequentCount = 8;

  String _selectedPack = '全部';

  List<StickerView> _buildFrequentItems(List<StickerView> items) {
    final used = <(int, StickerView)>[];
    for (var i = 0; i < items.length; i++) {
      if (items[i].userUseCount > 0) {
        used.add((i, items[i]));
      }
    }
    if (used.isEmpty) return const <StickerView>[];
    used.sort((a, b) {
      final countCmp = b.$2.userUseCount.compareTo(a.$2.userUseCount);
      if (countCmp != 0) return countCmp;
      final lastCmp = (b.$2.userLastUsedAt ?? 0).compareTo(a.$2.userLastUsedAt ?? 0);
      if (lastCmp != 0) return lastCmp;
      return a.$1.compareTo(b.$1);
    });
    return used.take(_maxFrequentCount).map((e) => e.$2).toList(growable: false);
  }

  Widget _buildStickerTile(
    BuildContext context,
    StickerView sticker, {
    required Key tileKey,
  }) {
    final colors = context.colors;
    final hasImage = widget.profile != null && sticker.url.isNotEmpty;
    return InkWell(
      key: tileKey,
      borderRadius: BorderRadius.circular(12),
      onTap: () {
        Navigator.of(context).pop();
        widget.onSelect(sticker);
      },
      child: Container(
        padding: const EdgeInsets.all(6),
        decoration: BoxDecoration(
          color: colors.mineralCanvas,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: colors.hairline),
        ),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Expanded(
              child: hasImage
                  ? ClipRRect(
                      borderRadius: BorderRadius.circular(8),
                      child: Image.network(
                        widget.profile!.resolveMediaUrl(sticker.url),
                        headers: {
                          'Authorization': 'Bearer ${widget.profile!.token}',
                        },
                        fit: BoxFit.contain,
                        errorBuilder: (_, __, ___) => Icon(
                          PhosphorIconsLight.smiley,
                          size: 28,
                          color: colors.inkQuiet,
                        ),
                      ),
                    )
                  : Icon(
                      PhosphorIconsLight.smiley,
                      size: 28,
                      color: colors.inkQuiet,
                    ),
            ),
            const SizedBox(height: 4),
            Text(
              sticker.label,
              style: TextStyle(
                fontSize: 11,
                color: colors.inkQuiet,
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              textAlign: TextAlign.center,
            ),
          ],
        ),
      ),
    );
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
        constraints: const BoxConstraints(maxWidth: 440, maxHeight: 460),
        child: Padding(
          padding: const EdgeInsets.all(18),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Text(
                    '贴纸',
                    style: PsyberTheme.editorialSerif.copyWith(
                      fontSize: 17,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const Spacer(),
                  if (widget.onUploadSticker != null)
                    TextButton.icon(
                      key: const Key('sticker_picker_upload_button'),
                      onPressed: () {
                        Navigator.of(context).pop();
                        widget.onUploadSticker!();
                      },
                      style: TextButton.styleFrom(
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                      icon: const Icon(PhosphorIconsLight.plus, size: 14),
                      label: const Text('上传', style: TextStyle(fontSize: 12.5)),
                    ),
                  IconButton(
                    icon: const Icon(PhosphorIconsLight.x, size: 18),
                    onPressed: () => Navigator.of(context).pop(),
                  ),
                ],
              ),
              const SizedBox(height: 6),
              Flexible(
                child: FutureBuilder<List<StickerView>>(
                  future: widget.stickersFuture,
                  builder: (context, snapshot) {
                    if (snapshot.connectionState != ConnectionState.done) {
                      return const Center(
                        child: Padding(
                          padding: EdgeInsets.symmetric(vertical: 28),
                          child: CircularProgressIndicator(strokeWidth: 2),
                        ),
                      );
                    }
                    final items = snapshot.data ?? const <StickerView>[];
                    if (items.isEmpty) {
                      return Padding(
                        padding: const EdgeInsets.symmetric(vertical: 20),
                        child: Text(
                          '暂无可用贴纸，可将图片放入数据目录的 stickers/ 文件夹后重启同步。',
                          style: TextStyle(
                            fontSize: 13,
                            color: colors.inkQuiet,
                            height: 1.5,
                          ),
                        ),
                      );
                    }

                    final packs = <String>{'全部', ...items.map((e) => e.pack)};
                    final filtered = _selectedPack == '全部'
                        ? items
                        : items.where((e) => e.pack == _selectedPack).toList(growable: false);
                    final frequentItems = _selectedPack == '全部'
                        ? _buildFrequentItems(items)
                        : const <StickerView>[];

                    const gridDelegate = SliverGridDelegateWithFixedCrossAxisCount(
                      crossAxisCount: 4,
                      crossAxisSpacing: 8,
                      mainAxisSpacing: 8,
                      childAspectRatio: 0.86,
                    );

                    return Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        if (packs.length > 2) ...[
                          SingleChildScrollView(
                            scrollDirection: Axis.horizontal,
                            child: Row(
                              children: [
                                for (final pack in packs)
                                  Padding(
                                    padding: const EdgeInsets.only(right: 6),
                                    child: ChoiceChip(
                                      label: Text(
                                        pack,
                                        style: TextStyle(
                                          fontSize: 12,
                                          fontWeight: _selectedPack == pack
                                              ? FontWeight.w600
                                              : FontWeight.normal,
                                          color: _selectedPack == pack
                                              ? colors.inkDeep
                                              : colors.inkQuiet,
                                        ),
                                      ),
                                      selected: _selectedPack == pack,
                                      selectedColor: colors.accentSoft,
                                      backgroundColor: colors.mineralCanvas,
                                      side: BorderSide(
                                        color: _selectedPack == pack
                                            ? colors.accentBorder
                                            : colors.hairline,
                                      ),
                                      visualDensity: VisualDensity.compact,
                                      onSelected: (_) => setState(() => _selectedPack = pack),
                                    ),
                                  ),
                              ],
                            ),
                          ),
                          const SizedBox(height: 10),
                        ],
                        Flexible(
                          child: CustomScrollView(
                            shrinkWrap: true,
                            slivers: [
                              if (frequentItems.isNotEmpty) ...[
                                SliverToBoxAdapter(
                                  child: Padding(
                                    key: const Key('sticker_frequent_section'),
                                    padding: const EdgeInsets.only(bottom: 6),
                                    child: Text(
                                      '常用',
                                      style: TextStyle(
                                        fontSize: 11.5,
                                        fontWeight: FontWeight.w600,
                                        color: colors.inkQuiet,
                                      ),
                                    ),
                                  ),
                                ),
                                SliverGrid(
                                  delegate: SliverChildBuilderDelegate(
                                    (context, index) {
                                      final sticker = frequentItems[index];
                                      return _buildStickerTile(
                                        context,
                                        sticker,
                                        tileKey: Key('sticker_frequent_option_${sticker.id}'),
                                      );
                                    },
                                    childCount: frequentItems.length,
                                  ),
                                  gridDelegate: gridDelegate,
                                ),
                                SliverToBoxAdapter(
                                  child: Padding(
                                    padding: const EdgeInsets.only(top: 12, bottom: 6),
                                    child: Text(
                                      '全部贴纸',
                                      style: TextStyle(
                                        fontSize: 11.5,
                                        fontWeight: FontWeight.w600,
                                        color: colors.inkQuiet,
                                      ),
                                    ),
                                  ),
                                ),
                              ],
                              SliverGrid(
                                delegate: SliverChildBuilderDelegate(
                                  (context, index) {
                                    final sticker = filtered[index];
                                    return _buildStickerTile(
                                      context,
                                      sticker,
                                      tileKey: Key('sticker_option_${sticker.id}'),
                                    );
                                  },
                                  childCount: filtered.length,
                                ),
                                gridDelegate: gridDelegate,
                              ),
                            ],
                          ),
                        ),
                      ],
                    );
                  },
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
