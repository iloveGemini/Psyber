import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/media/desktop_media.dart';
import '../../core/media/file_preview_bridge.dart';
import '../../core/media/voice_bridge.dart';
import '../../core/models/models.dart';
import '../../core/state/app_controller.dart';
import '../../shared/media_actions.dart';
import '../../shared/rich_message_text.dart';
import '../../shared/theme.dart';
import '../hub/book_reader_page.dart';

/// 书桌多类型文件预览分类。
enum DeskFilePreviewKind {
  markdown,
  rasterImage,
  svg,
  html,
  table,
  pdf,
  audio,
  video,
  code,
  plainText,
  epub,
  binary,
}

@immutable
class DeskFileDescriptor {
  const DeskFileDescriptor({
    required this.kind,
    required this.extension,
    required this.badgeLabel,
    required this.mimeType,
    required this.icon,
    required this.needsTextLoad,
    this.isJson = false,
    this.tableDelimiter = ',',
    this.codeLanguage = '',
  });

  final DeskFilePreviewKind kind;
  final String extension;
  final String badgeLabel;
  final String mimeType;
  final IconData icon;
  final bool needsTextLoad;
  final bool isJson;
  final String tableDelimiter;
  final String codeLanguage;

  bool get isRasterImage => kind == DeskFilePreviewKind.rasterImage;
  bool get isWebLike =>
      kind == DeskFilePreviewKind.html || kind == DeskFilePreviewKind.svg;
}

const Map<String, String> _codeExtToLanguage = <String, String>{
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.xml': 'xml',
  '.ts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.jsx': 'jsx',
  '.mjs': 'js',
  '.cjs': 'js',
  '.py': 'python',
  '.dart': 'dart',
  '.swift': 'swift',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.kt': 'kotlin',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.sql': 'sql',
  '.sh': 'sh',
  '.bash': 'sh',
  '.zsh': 'sh',
  '.vue': 'vue',
};

const Set<String> _rasterImageExts = <String>{
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
};

const Set<String> _audioExts = <String>{
  '.mp3',
  '.m4a',
  '.wav',
  '.aac',
  '.ogg',
  '.flac',
};

const Set<String> _videoExts = <String>{
  '.mp4',
  '.m4v',
  '.mov',
  '.webm',
};

const Set<String> _executableDeskExts = <String>{
  '.sh',
  '.bash',
  '.zsh',
  '.command',
  '.tool',
  '.app',
  '.bat',
  '.cmd',
  '.ps1',
  '.pkg',
  '.mpkg',
  '.dmg',
  '.exe',
  '.vbs',
  '.scr',
  '.jar',
  '.terminal',
  '.webloc',
  '.inetloc',
  '.applescript',
  '.scpt',
  '.workflow',
  '.html',
  '.htm',
  '.xhtml',
  '.shtml',
  '.mhtml',
  '.svg',
  '.svgz',
  '.xml',
};

/// 跨进程/跨平台稳定的 64 位 FNV-1a 哈希（十六进制 16 位），与原生端 `psyberStableCacheHash` 一致。
String stableDeskCacheHash(String raw) {
  final mask64 = BigInt.parse('ffffffffffffffff', radix: 16);
  final prime = BigInt.parse('100000001b3', radix: 16);
  var hash = BigInt.parse('cbf29ce484222325', radix: 16);
  for (final byte in utf8.encode(raw)) {
    hash = ((hash ^ BigInt.from(byte)) * prime) & mask64;
  }
  return hash.toRadixString(16).padLeft(16, '0');
}

bool _isExecutableDeskExt(String ext) =>
    _executableDeskExts.contains(ext.trim().toLowerCase());

/// 是否允许在底栏直接展示「系统打开」：
/// HTML / SVG 必须优先留在离线 CSP 沙盒中预览，可执行脚本亦不直开以防误触发。
bool shouldAllowDeskSystemOpen(DeskFileDescriptor desc) {
  if (desc.kind == DeskFilePreviewKind.binary ||
      desc.kind == DeskFilePreviewKind.epub ||
      desc.kind == DeskFilePreviewKind.html ||
      desc.kind == DeskFilePreviewKind.svg) {
    return false;
  }
  return !_isExecutableDeskExt(desc.extension);
}

const Set<String> _plainTextExts = <String>{
  '.txt',
  '.log',
  '.ini',
  '.conf',
  '.env',
};

String _extractLowerExt(String path) {
  final clean = path.trim();
  final slash = math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  final base = slash >= 0 ? clean.substring(slash + 1) : clean;
  final dot = base.lastIndexOf('.');
  if (dot <= 0 || dot == base.length - 1) return '';
  return base.substring(dot).toLowerCase();
}

String deskFileBaseName(String relPath) {
  final clean = relPath.trim();
  final slash = math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  return slash >= 0 ? clean.substring(slash + 1) : clean;
}

String formatDeskFileSize(int bytes) {
  if (bytes <= 0) return '0 B';
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) {
    return '${(bytes / 1024).toStringAsFixed(1)} KB';
  }
  return '${(bytes / (1024 * 1024)).toStringAsFixed(2)} MB';
}

/// 统一根据文件路径与可选 MIME 识别书桌文件展示分类与图标。
DeskFileDescriptor classifyDeskFile(String relPath, {String? mimeType}) {
  final ext = _extractLowerExt(relPath);
  final mime = (mimeType ?? '').trim().toLowerCase();

  if (ext == '.md' || ext == '.markdown' || mime == 'text/markdown') {
    return const DeskFileDescriptor(
      kind: DeskFilePreviewKind.markdown,
      extension: '.md',
      badgeLabel: 'MD',
      mimeType: 'text/markdown',
      icon: PhosphorIconsLight.fileText,
      needsTextLoad: true,
    );
  }
  if (ext == '.svg' || mime == 'image/svg+xml') {
    return const DeskFileDescriptor(
      kind: DeskFilePreviewKind.svg,
      extension: '.svg',
      badgeLabel: 'SVG',
      mimeType: 'image/svg+xml',
      icon: PhosphorIconsLight.bezierCurve,
      needsTextLoad: true,
      codeLanguage: 'xml',
    );
  }
  if (_rasterImageExts.contains(ext) ||
      (mime.startsWith('image/') && mime != 'image/svg+xml')) {
    return DeskFileDescriptor(
      kind: DeskFilePreviewKind.rasterImage,
      extension: ext,
      badgeLabel: ext.isNotEmpty ? ext.substring(1).toUpperCase() : '图片',
      mimeType: mime.isNotEmpty ? mime : 'image/png',
      icon: PhosphorIconsLight.image,
      needsTextLoad: false,
    );
  }
  if (ext == '.html' || ext == '.htm' || mime == 'text/html') {
    return DeskFileDescriptor(
      kind: DeskFilePreviewKind.html,
      extension: ext.isEmpty ? '.html' : ext,
      badgeLabel: 'HTML',
      mimeType: 'text/html',
      icon: PhosphorIconsLight.globeSimple,
      needsTextLoad: true,
      codeLanguage: 'html',
    );
  }
  if (ext == '.csv' ||
      ext == '.tsv' ||
      mime == 'text/csv' ||
      mime == 'text/tab-separated-values') {
    final isTsv = ext == '.tsv' || mime == 'text/tab-separated-values';
    return DeskFileDescriptor(
      kind: DeskFilePreviewKind.table,
      extension: isTsv ? '.tsv' : '.csv',
      badgeLabel: isTsv ? 'TSV' : 'CSV',
      mimeType: isTsv ? 'text/tab-separated-values' : 'text/csv',
      icon: PhosphorIconsLight.table,
      needsTextLoad: true,
      tableDelimiter: isTsv ? '\t' : ',',
    );
  }
  if (ext == '.pdf' || mime == 'application/pdf') {
    return const DeskFileDescriptor(
      kind: DeskFilePreviewKind.pdf,
      extension: '.pdf',
      badgeLabel: 'PDF',
      mimeType: 'application/pdf',
      icon: PhosphorIconsLight.filePdf,
      needsTextLoad: false,
    );
  }
  if (ext == '.epub' || mime == 'application/epub+zip') {
    return const DeskFileDescriptor(
      kind: DeskFilePreviewKind.epub,
      extension: '.epub',
      badgeLabel: 'EPUB',
      mimeType: 'application/epub+zip',
      icon: PhosphorIconsLight.bookOpen,
      needsTextLoad: false,
    );
  }
  if (_audioExts.contains(ext) || mime.startsWith('audio/')) {
    return DeskFileDescriptor(
      kind: DeskFilePreviewKind.audio,
      extension: ext,
      badgeLabel: '音频',
      mimeType: mime.isNotEmpty ? mime : 'audio/mpeg',
      icon: PhosphorIconsLight.waveform,
      needsTextLoad: false,
    );
  }
  if (_videoExts.contains(ext) || mime.startsWith('video/')) {
    return DeskFileDescriptor(
      kind: DeskFilePreviewKind.video,
      extension: ext,
      badgeLabel: '视频',
      mimeType: mime.isNotEmpty ? mime : 'video/mp4',
      icon: PhosphorIconsLight.filmStrip,
      needsTextLoad: false,
    );
  }
  final codeLang = _codeExtToLanguage[ext];
  if (codeLang != null || mime == 'application/json') {
    final lang = codeLang ?? 'json';
    return DeskFileDescriptor(
      kind: DeskFilePreviewKind.code,
      extension: ext,
      badgeLabel: lang.toUpperCase(),
      mimeType: mime.isNotEmpty ? mime : 'text/plain',
      icon: lang == 'json' ? PhosphorIconsLight.bracketsCurly : PhosphorIconsLight.code,
      needsTextLoad: true,
      isJson: lang == 'json',
      codeLanguage: lang,
    );
  }
  if (_plainTextExts.contains(ext) || mime.startsWith('text/')) {
    return DeskFileDescriptor(
      kind: DeskFilePreviewKind.plainText,
      extension: ext,
      badgeLabel: ext.isNotEmpty ? ext.substring(1).toUpperCase() : 'TXT',
      mimeType: mime.isNotEmpty ? mime : 'text/plain',
      icon: PhosphorIconsLight.fileText,
      needsTextLoad: true,
    );
  }
  final label = ext.isNotEmpty ? ext.substring(1).toUpperCase() : '文件';
  final icon = switch (ext) {
    '.zip' || '.gz' || '.tar' => PhosphorIconsLight.fileArchive,
    '.doc' || '.docx' => PhosphorIconsLight.fileDoc,
    '.xls' || '.xlsx' => PhosphorIconsLight.fileXls,
    '.ppt' || '.pptx' => PhosphorIconsLight.filePpt,
    _ => PhosphorIconsLight.file,
  };
  return DeskFileDescriptor(
    kind: DeskFilePreviewKind.binary,
    extension: ext,
    badgeLabel: label,
    mimeType: mime.isNotEmpty ? mime : 'application/octet-stream',
    icon: icon,
    needsTextLoad: false,
  );
}

/// 标准 RFC-4180 CSV / TSV 解析器（支持引号包裹、双引号转义与单元格内换行）。
@immutable
class ParsedDelimitedTable {
  const ParsedDelimitedTable({
    required this.headers,
    required this.rows,
  });

  final List<String> headers;
  final List<List<String>> rows;

  int get columnCount => headers.length;
  int get rowCount => rows.length;
}

ParsedDelimitedTable parseDelimitedTable(
  String raw, {
  String delimiter = ',',
}) {
  var text = raw;
  if (text.startsWith('\uFEFF')) {
    text = text.substring(1);
  }
  text = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  if (text.trim().isEmpty) {
    return const ParsedDelimitedTable(headers: <String>[], rows: <List<String>>[]);
  }

  final sep = delimiter.isEmpty ? ',' : delimiter[0];
  final parsedRows = <List<String>>[];
  var currentRow = <String>[];
  final cell = StringBuffer();
  var inQuotes = false;

  for (var i = 0; i < text.length; i++) {
    final ch = text[i];
    if (inQuotes) {
      if (ch == '"') {
        if (i + 1 < text.length && text[i + 1] == '"') {
          cell.write('"');
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell.write(ch);
      }
    } else {
      if (ch == '"' && cell.isEmpty) {
        inQuotes = true;
      } else if (ch == sep) {
        currentRow.add(cell.toString());
        cell.clear();
      } else if (ch == '\n') {
        currentRow.add(cell.toString());
        cell.clear();
        if (currentRow.any((c) => c.trim().isNotEmpty)) {
          parsedRows.add(currentRow);
        }
        currentRow = <String>[];
      } else {
        cell.write(ch);
      }
    }
  }
  currentRow.add(cell.toString());
  if (currentRow.any((c) => c.trim().isNotEmpty)) {
    parsedRows.add(currentRow);
  }

  if (parsedRows.isEmpty) {
    return const ParsedDelimitedTable(headers: <String>[], rows: <List<String>>[]);
  }

  final maxCols = parsedRows.fold<int>(0, (m, r) => math.max(m, r.length));
  List<String> normalizeRow(List<String> r) {
    if (r.length == maxCols) return r;
    return <String>[
      ...r,
      for (var k = r.length; k < maxCols; k++) '',
    ];
  }

  final headers = normalizeRow(parsedRows.first);
  final dataRows = parsedRows.length > 1
      ? parsedRows.sublist(1).map(normalizeRow).toList(growable: false)
      : const <List<String>>[];

  return ParsedDelimitedTable(headers: headers, rows: dataRows);
}

/// 书桌多类型原文件统一预览组件（既用于宽屏右侧详情栏，也用于移动端底部弹层）。
class DeskFilePreviewSheet extends StatefulWidget {
  const DeskFilePreviewSheet({
    super.key,
    required this.controller,
    required this.relPath,
    this.mimeType,
    this.size = 0,
    this.textPreview,
    this.isBinary = false,
    this.tooLargeForPreview = false,
    required this.onDeleted,
    this.onImageLoaded,
    this.inline = false,
    this.onClose,
  });

  final AppController controller;
  final String relPath;
  final String? mimeType;
  final int size;
  final String? textPreview;
  final bool isBinary;
  final bool tooLargeForPreview;
  final VoidCallback onDeleted;
  final VoidCallback? onImageLoaded;
  final bool inline;
  final VoidCallback? onClose;

  @override
  State<DeskFilePreviewSheet> createState() => _DeskFilePreviewSheetState();
}

class _DeskFilePreviewSheetState extends State<DeskFilePreviewSheet> {
  bool _deleting = false;
  bool _savingLocal = false;
  bool _importingEpub = false;
  bool _openingQuickLook = false;
  bool _notifiedImageLoaded = false;

  @override
  void didUpdateWidget(covariant DeskFilePreviewSheet oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.relPath != widget.relPath) {
      _notifiedImageLoaded = false;
    }
  }

  void _handleImageLoaded() {
    if (_notifiedImageLoaded) return;
    _notifiedImageLoaded = true;
    widget.onImageLoaded?.call();
  }

  DeskFileDescriptor get _descriptor {
    final base = classifyDeskFile(widget.relPath, mimeType: widget.mimeType);
    if (widget.isBinary && base.needsTextLoad) {
      return DeskFileDescriptor(
        kind: DeskFilePreviewKind.binary,
        extension: base.extension,
        badgeLabel: base.badgeLabel,
        mimeType: base.mimeType,
        icon: PhosphorIconsLight.file,
        needsTextLoad: false,
      );
    }
    return base;
  }

  void _closeView() {
    if (widget.inline) {
      widget.onClose?.call();
      return;
    }
    Navigator.of(context).pop();
  }

  Future<void> _delete() async {
    if (_deleting) return;
    setState(() => _deleting = true);
    try {
      await widget.controller.deleteDeskFile(widget.relPath);
      widget.onDeleted();
      if (mounted) _closeView();
    } catch (e) {
      if (!mounted) return;
      setState(() => _deleting = false);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('删除失败：$e')),
      );
    }
  }

  Future<void> _saveToLocal() async {
    if (_savingLocal) return;
    final profile = widget.controller.profileNotifier.value;
    final rawUrl = widget.controller.deskRawUrl(widget.relPath, includeToken: false);
    if (profile == null || rawUrl == null) return;
    setState(() => _savingLocal = true);
    try {
      final desc = _descriptor;
      final saveKind = switch (desc.kind) {
        DeskFilePreviewKind.rasterImage => 'image',
        DeskFilePreviewKind.audio => 'voice',
        DeskFilePreviewKind.video => 'video',
        _ => 'file',
      };
      final res = await DesktopMediaBridge.saveMedia(
        url: rawUrl,
        token: profile.token,
        kind: saveKind,
        filename: deskFileBaseName(widget.relPath),
        mimeType: desc.mimeType,
        mode: saveKind == 'file' ? 'share' : 'auto',
      );
      if (!mounted) return;
      if (res.ok) {
        // iOS 走系统分享面板（destination == 'share'）时，弹起即返回 ok，不提前弹「已保存」误导用户
        if (res.destination == 'share') return;
        final savedPath = res.savedPath;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              res.filename != null ? '已保存 ${res.filename}' : '已保存到本地',
            ),
            action: (savedPath != null && DesktopMediaBridge.supportsRevealInFinder)
                ? SnackBarAction(
                    label: '在访达显示',
                    onPressed: () =>
                        unawaited(DesktopMediaBridge.revealInFinder(savedPath)),
                  )
                : null,
          ),
        );
      } else {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(res.error ?? '保存失败')),
        );
      }
    } finally {
      if (mounted) setState(() => _savingLocal = false);
    }
  }

  Future<void> _openQuickLook({required bool preferQuickLook}) async {
    if (_openingQuickLook) return;
    final profile = widget.controller.profileNotifier.value;
    final rawUrl = widget.controller.deskRawUrl(widget.relPath, includeToken: false);
    if (profile == null || rawUrl == null) return;
    setState(() => _openingQuickLook = true);
    try {
      final ok = await FilePreviewBridge.openQuickLookOrSystem(
        url: rawUrl,
        token: profile.token,
        filename: deskFileBaseName(widget.relPath),
        mimeType: _descriptor.mimeType,
        preferQuickLook: preferQuickLook,
      );
      if (!mounted) return;
      if (!ok) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('当前环境暂不支持系统预览')),
        );
      }
    } finally {
      if (mounted) setState(() => _openingQuickLook = false);
    }
  }

  Future<void> _importEpubToShelf() async {
    if (_importingEpub) return;
    final messenger = ScaffoldMessenger.of(context);
    final rootNavigator = Navigator.of(context, rootNavigator: true);
    setState(() => _importingEpub = true);
    try {
      final bytes = await widget.controller.loadDeskRawBytes(widget.relPath);
      if (bytes == null || bytes.isEmpty) {
        throw Exception('未能读取电子书内容');
      }
      final filename = deskFileBaseName(widget.relPath);
      final imported = await widget.controller.importHubBook(
        bytes: bytes,
        filename: filename,
      );
      if (imported != null) {
        final book = imported.item;
        messenger.showSnackBar(
          SnackBar(
            content: Text('已将《${book.title}》收到书架'),
            action: SnackBarAction(
              label: '去阅读',
              onPressed: () {
                if (!rootNavigator.mounted) return;
                unawaited(
                  rootNavigator.push<void>(
                    MaterialPageRoute<void>(
                      builder: (_) => BookReaderPage(
                        controller: widget.controller,
                        itemId: book.id,
                        bookTitle: book.title,
                      ),
                    ),
                  ),
                );
              },
            ),
          ),
        );
      }
    } catch (e) {
      messenger.showSnackBar(
        SnackBar(content: Text('导入书架失败：$e')),
      );
    } finally {
      if (mounted) setState(() => _importingEpub = false);
    }
  }

  Widget _buildBody(BuildContext context) {
    final desc = _descriptor;
    final rawUrlHeaderAuth =
        widget.controller.deskRawUrl(widget.relPath, includeToken: false);
    final profile = widget.controller.profileNotifier.value;
    final token = profile?.token ?? '';
    final filename = deskFileBaseName(widget.relPath);

    switch (desc.kind) {
      case DeskFilePreviewKind.rasterImage:
        return _RasterImagePreviewBody(
          rawUrl: rawUrlHeaderAuth,
          profile: profile,
          filename: filename,
          mimeType: desc.mimeType,
          onImageLoaded: widget.onImageLoaded == null ? null : _handleImageLoaded,
        );
      case DeskFilePreviewKind.table:
        return _DelimitedTablePreviewBody(
          rawText: widget.textPreview ?? '',
          delimiter: desc.tableDelimiter,
        );
      case DeskFilePreviewKind.html:
      case DeskFilePreviewKind.svg:
        return _WebSandboxPreviewBody(
          title: filename,
          kind: desc.kind == DeskFilePreviewKind.svg ? 'svg' : 'html',
          codeLanguage: desc.codeLanguage,
          sourceText: widget.textPreview ?? '',
        );
      case DeskFilePreviewKind.pdf:
        return _PdfPreviewBody(
          title: filename,
          rawUrl: rawUrlHeaderAuth,
          token: token,
          cacheKey: widget.relPath,
          size: widget.size,
          onOpenQuickLook: FilePreviewBridge.supportsQuickLook
              ? () => unawaited(_openQuickLook(preferQuickLook: true))
              : null,
          onSaveLocal: DesktopMediaBridge.supportsSaveMedia
              ? () => unawaited(_saveToLocal())
              : null,
        );
      case DeskFilePreviewKind.audio:
        return _AudioPreviewBody(
          relPath: widget.relPath,
          filename: filename,
          extension: desc.extension,
          mimeType: desc.mimeType,
          rawUrl: rawUrlHeaderAuth,
          token: token,
          size: widget.size,
          onSaveLocal: DesktopMediaBridge.supportsSaveMedia
              ? () => unawaited(_saveToLocal())
              : null,
        );
      case DeskFilePreviewKind.video:
        return _VideoPreviewBody(
          relPath: widget.relPath,
          filename: filename,
          rawUrl: rawUrlHeaderAuth,
          token: token,
          mimeType: desc.mimeType,
          size: widget.size,
          onSaveLocal: DesktopMediaBridge.supportsSaveMedia
              ? () => unawaited(_saveToLocal())
              : null,
        );
      case DeskFilePreviewKind.markdown:
        final colors = context.colors;
        return Container(
          padding: const EdgeInsets.all(16),
          decoration: BoxDecoration(
            color: colors.letterSurface,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: colors.hairline),
          ),
          child: SelectionArea(
            child: RichMessageText(
              text: widget.textPreview ?? '',
              mediaProfile: profile,
              baseStyle: PsyberTheme.editorialSerif.copyWith(
                fontSize: 15,
                height: 1.7,
                color: colors.inkDeep,
              ),
            ),
          ),
        );
      case DeskFilePreviewKind.code:
      case DeskFilePreviewKind.plainText:
        return _CodeAndJsonPreviewBody(
          sourceText: widget.textPreview ?? '',
          language: desc.codeLanguage,
          isJson: desc.isJson,
        );
      case DeskFilePreviewKind.epub:
      case DeskFilePreviewKind.binary:
        return _BinaryFileInfoBody(
          descriptor: desc,
          filename: filename,
          size: widget.size,
          tooLargeForPreview: widget.tooLargeForPreview,
          importingEpub: _importingEpub,
          openingQuickLook: _openingQuickLook,
          savingLocal: _savingLocal,
          onImportEpub: desc.kind == DeskFilePreviewKind.epub
              ? () => unawaited(_importEpubToShelf())
              : null,
          onQuickLook: (FilePreviewBridge.supportsQuickLook &&
                  !_isExecutableDeskExt(desc.extension))
              ? () => unawaited(_openQuickLook(preferQuickLook: true))
              : null,
          onOpenWithSystem: (FilePreviewBridge.supportsOpenWithSystem &&
                  !_isExecutableDeskExt(desc.extension))
              ? () => unawaited(_openQuickLook(preferQuickLook: false))
              : null,
          onSaveLocal: DesktopMediaBridge.supportsSaveMedia
              ? () => unawaited(_saveToLocal())
              : null,
        );
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final desc = _descriptor;
    final maxWidth = desc.kind == DeskFilePreviewKind.table ? 860.0 : 720.0;

    final inner = SingleChildScrollView(
      padding: widget.inline
          ? const EdgeInsets.fromLTRB(28, 14, 48, 32)
          : EdgeInsets.zero,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Icon(desc.icon, size: 17, color: colors.accent),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  widget.relPath,
                  style: PsyberTheme.editorialSerif.copyWith(
                    fontSize: widget.inline ? 17 : 15.5,
                    fontWeight: FontWeight.w600,
                    color: colors.inkDeep,
                  ),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              const SizedBox(width: 8),
              Container(
                key: const Key('desk_preview_type_badge'),
                padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                decoration: BoxDecoration(
                  color: colors.celadonWash,
                  borderRadius: BorderRadius.circular(8),
                  border: Border.all(color: colors.hairline),
                ),
                child: Text(
                  desc.badgeLabel,
                  style: TextStyle(
                    fontSize: 10.5,
                    fontWeight: FontWeight.w600,
                    color: colors.inkQuiet,
                  ),
                ),
              ),
              if (widget.size > 0) ...[
                const SizedBox(width: 6),
                Text(
                  formatDeskFileSize(widget.size),
                  style: TextStyle(
                    fontSize: 11,
                    fontFeatures: PsyberTheme.tabularFigures,
                    color: colors.inkFaint,
                  ),
                ),
              ],
              IconButton(
                tooltip: '关闭',
                onPressed: _closeView,
                icon: Icon(PhosphorIconsLight.x, size: 18, color: colors.inkQuiet),
              ),
            ],
          ),
          const SizedBox(height: 10),
          _buildBody(context),
          const SizedBox(height: 14),
          Wrap(
            alignment: WrapAlignment.spaceBetween,
            crossAxisAlignment: WrapCrossAlignment.center,
            spacing: 8,
            runSpacing: 6,
            children: [
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  if (DesktopMediaBridge.supportsSaveMedia &&
                      desc.kind != DeskFilePreviewKind.binary &&
                      desc.kind != DeskFilePreviewKind.epub &&
                      desc.kind != DeskFilePreviewKind.pdf &&
                      desc.kind != DeskFilePreviewKind.audio &&
                      desc.kind != DeskFilePreviewKind.video)
                    TextButton.icon(
                      onPressed: _savingLocal ? null : () => unawaited(_saveToLocal()),
                      icon: Icon(
                        PhosphorIconsLight.downloadSimple,
                        size: 15,
                        color: colors.inkQuiet,
                      ),
                      label: Text(
                        _savingLocal ? '保存中…' : '保存',
                        style: TextStyle(color: colors.inkQuiet),
                      ),
                    ),
                  if (FilePreviewBridge.supportsOpenWithSystem &&
                      shouldAllowDeskSystemOpen(desc))
                    TextButton.icon(
                      onPressed: _openingQuickLook
                          ? null
                          : () => unawaited(_openQuickLook(preferQuickLook: false)),
                      icon: Icon(
                        PhosphorIconsLight.arrowSquareOut,
                        size: 15,
                        color: colors.inkQuiet,
                      ),
                      label: Text(
                        '系统打开',
                        style: TextStyle(color: colors.inkQuiet),
                      ),
                    ),
                ],
              ),
              TextButton.icon(
                onPressed: _deleting ? null : _delete,
                icon: Icon(PhosphorIconsLight.trash, size: 15, color: colors.dangerInk),
                label: Text('移到废纸篓', style: TextStyle(color: colors.dangerInk)),
              ),
            ],
          ),
        ],
      ),
    );

    if (widget.inline) {
      return Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: BoxConstraints(maxWidth: maxWidth),
          child: inner,
        ),
      );
    }

    return Container(
      margin: const EdgeInsets.only(top: 64),
      padding: const EdgeInsets.fromLTRB(18, 16, 18, 22),
      decoration: BoxDecoration(
        color: colors.mineralCanvas,
        borderRadius: const BorderRadius.vertical(top: Radius.circular(20)),
        border: Border.all(color: colors.hairlineWarm),
      ),
      child: inner,
    );
  }
}

// ==================== 1. 栅格图片预览（缩放 + 灯箱 + 复制/保存） ====================

class _RasterImagePreviewBody extends StatelessWidget {
  const _RasterImagePreviewBody({
    required this.rawUrl,
    required this.profile,
    required this.filename,
    required this.mimeType,
    this.onImageLoaded,
  });

  final String? rawUrl;
  final ConnectionProfile? profile;
  final String filename;
  final String mimeType;
  final VoidCallback? onImageLoaded;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    if (rawUrl == null) {
      return Container(
        padding: const EdgeInsets.all(24),
        decoration: BoxDecoration(
          color: colors.letterSurface,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: colors.hairline),
        ),
        child: Center(
          child: Text('暂无法加载图片', style: TextStyle(color: colors.inkQuiet)),
        ),
      );
    }

    final target = MediaActionTarget(
      kind: MediaActionKind.image,
      mediaUrl: rawUrl!,
      filename: filename,
      mimeType: mimeType,
    );

    return Column(
      key: const Key('desk_preview_raster_image'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Container(
          constraints: const BoxConstraints(minHeight: 200, maxHeight: 520),
          decoration: BoxDecoration(
            color: colors.letterSurface,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: colors.hairline),
          ),
          clipBehavior: Clip.antiAlias,
          child: InteractiveViewer(
            minScale: 0.6,
            maxScale: 4.5,
            child: Center(
              child: Image.network(
                rawUrl!,
                headers: buildMediaAuthHeaders(profile, rawUrl!),
                fit: BoxFit.contain,
                frameBuilder: onImageLoaded == null
                    ? null
                    : (context, child, frame, wasSynchronouslyLoaded) {
                        if (frame != null || wasSynchronouslyLoaded) {
                          WidgetsBinding.instance.addPostFrameCallback((_) {
                            onImageLoaded?.call();
                          });
                        }
                        return child;
                      },
                errorBuilder: (_, __, ___) => Padding(
                  padding: const EdgeInsets.all(24),
                  child: Icon(
                    PhosphorIconsLight.imageBroken,
                    size: 28,
                    color: colors.inkFaint,
                  ),
                ),
              ),
            ),
          ),
        ),
        const SizedBox(height: 8),
        Row(
          mainAxisAlignment: MainAxisAlignment.end,
          children: [
            if (profile != null)
              TextButton.icon(
                onPressed: () => unawaited(
                  openPsyberImageLightbox(
                    context,
                    profile: profile!,
                    target: target,
                  ),
                ),
                icon: Icon(
                  PhosphorIconsLight.magnifyingGlassPlus,
                  size: 15,
                  color: colors.inkQuiet,
                ),
                label: Text('全屏查看', style: TextStyle(color: colors.inkQuiet)),
              ),
          ],
        ),
      ],
    );
  }
}

// ==================== 2. CSV / TSV 暖纸交互表格 ====================

class _DelimitedTablePreviewBody extends StatefulWidget {
  const _DelimitedTablePreviewBody({
    required this.rawText,
    required this.delimiter,
  });

  final String rawText;
  final String delimiter;

  @override
  State<_DelimitedTablePreviewBody> createState() =>
      _DelimitedTablePreviewBodyState();
}

class _DelimitedTablePreviewBodyState extends State<_DelimitedTablePreviewBody> {
  late ParsedDelimitedTable _table;
  final TextEditingController _searchCtrl = TextEditingController();
  String _query = '';
  int? _sortCol;
  bool _sortAsc = true;
  bool _showSource = false;
  bool _copied = false;
  List<List<String>>? _cachedRows;

  @override
  void initState() {
    super.initState();
    _table = parseDelimitedTable(widget.rawText, delimiter: widget.delimiter);
  }

  @override
  void didUpdateWidget(covariant _DelimitedTablePreviewBody oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.rawText != widget.rawText ||
        oldWidget.delimiter != widget.delimiter) {
      _table = parseDelimitedTable(widget.rawText, delimiter: widget.delimiter);
      _sortCol = null;
      _cachedRows = null;
    }
  }

  @override
  void dispose() {
    _searchCtrl.dispose();
    super.dispose();
  }

  void _toggleSort(int colIdx) {
    setState(() {
      if (_sortCol == colIdx) {
        if (_sortAsc) {
          _sortAsc = false;
        } else {
          _sortCol = null;
          _sortAsc = true;
        }
      } else {
        _sortCol = colIdx;
        _sortAsc = true;
      }
      _cachedRows = null;
    });
  }

  num? _tryParseFiniteNumber(String raw) {
    final n = num.tryParse(raw.replaceAll(',', '').replaceAll('¥', '').replaceAll(r'$', ''));
    return (n != null && n.isFinite) ? n : null;
  }

  List<List<String>> _filteredSortedRows() {
    if (_cachedRows != null) return _cachedRows!;
    final q = _query.trim().toLowerCase();
    final rows = q.isEmpty
        ? List<List<String>>.of(_table.rows)
        : _table.rows
            .where((row) => row.any((cell) => cell.toLowerCase().contains(q)))
            .toList(growable: true);
    final col = _sortCol;
    if (col != null && col >= 0 && col < _table.columnCount) {
      rows.sort((a, b) {
        final av = col < a.length ? a[col].trim() : '';
        final bv = col < b.length ? b[col].trim() : '';
        final an = _tryParseFiniteNumber(av);
        final bn = _tryParseFiniteNumber(bv);
        int cmp;
        if (an != null && bn != null) {
          cmp = an.compareTo(bn);
        } else {
          cmp = av.toLowerCase().compareTo(bv.toLowerCase());
        }
        return _sortAsc ? cmp : -cmp;
      });
    }
    _cachedRows = rows;
    return rows;
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final rows = _filteredSortedRows();
    const maxDisplayRows = 400;
    final truncated = rows.length > maxDisplayRows;
    final visibleRows = truncated ? rows.sublist(0, maxDisplayRows) : rows;

    return Column(
      key: const Key('desk_preview_table'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Wrap(
          spacing: 8,
          runSpacing: 8,
          alignment: WrapAlignment.spaceBetween,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            _ModeTogglePill(
              leftLabel: '表格',
              rightLabel: '源码',
              rightSelected: _showSource,
              onChanged: (v) => setState(() => _showSource = v),
            ),
            Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  '${rows.length} 行 × ${_table.columnCount} 列',
                  style: TextStyle(
                    fontSize: 11.5,
                    fontFeatures: PsyberTheme.tabularFigures,
                    color: colors.inkQuiet,
                  ),
                ),
                const SizedBox(width: 8),
                _CopySmallButton(
                  copied: _copied,
                  onCopy: () {
                    unawaited(Clipboard.setData(ClipboardData(text: widget.rawText)));
                    setState(() => _copied = true);
                    Future<void>.delayed(const Duration(milliseconds: 1400), () {
                      if (mounted) setState(() => _copied = false);
                    });
                  },
                ),
              ],
            ),
          ],
        ),
        const SizedBox(height: 10),
        if (_showSource)
          _CodeAndJsonPreviewBody(
            sourceText: widget.rawText,
            language: '',
            isJson: false,
          )
        else ...[
          TextField(
            key: const Key('desk_table_filter_input'),
            controller: _searchCtrl,
            onChanged: (v) => setState(() {
              _query = v;
              _cachedRows = null;
            }),
            style: TextStyle(fontSize: 13, color: colors.inkDeep),
            decoration: InputDecoration(
              hintText: '筛选表格内容…',
              hintStyle: TextStyle(fontSize: 12.5, color: colors.inkFaint),
              prefixIcon: Icon(
                PhosphorIconsLight.magnifyingGlass,
                size: 15,
                color: colors.inkQuiet,
              ),
              suffixIcon: _query.isEmpty
                  ? null
                  : IconButton(
                      onPressed: () {
                        _searchCtrl.clear();
                        setState(() {
                          _query = '';
                          _cachedRows = null;
                        });
                      },
                      icon: Icon(PhosphorIconsLight.x, size: 14, color: colors.inkQuiet),
                    ),
              isDense: true,
              filled: true,
              fillColor: colors.letterSurface,
              contentPadding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              border: OutlineInputBorder(
                borderRadius: BorderRadius.circular(10),
                borderSide: BorderSide(color: colors.hairline),
              ),
              enabledBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(10),
                borderSide: BorderSide(color: colors.hairline),
              ),
            ),
          ),
          const SizedBox(height: 10),
          if (_table.headers.isEmpty)
            Container(
              padding: const EdgeInsets.all(20),
              decoration: BoxDecoration(
                color: colors.letterSurface,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: colors.hairline),
              ),
              child: Text(
                '空表格',
                textAlign: TextAlign.center,
                style: TextStyle(color: colors.inkQuiet),
              ),
            )
          else
            Container(
              decoration: BoxDecoration(
                color: colors.letterSurface,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: colors.hairline),
              ),
              clipBehavior: Clip.antiAlias,
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: SelectionArea(
                  child: Table(
                    defaultColumnWidth: const IntrinsicColumnWidth(),
                    defaultVerticalAlignment: TableCellVerticalAlignment.middle,
                    border: TableBorder(
                      horizontalInside: BorderSide(
                        color: colors.hairline.withValues(alpha: 0.7),
                        width: 0.8,
                      ),
                      verticalInside: BorderSide(
                        color: colors.hairline.withValues(alpha: 0.5),
                        width: 0.8,
                      ),
                    ),
                    children: [
                      TableRow(
                        decoration: BoxDecoration(
                          color: colors.celadonWash.withValues(
                            alpha: colors.isDark ? 0.65 : 0.8,
                          ),
                        ),
                        children: [
                          for (var c = 0; c < _table.columnCount; c++)
                            InkWell(
                              key: Key('desk_table_header_$c'),
                              onTap: () => _toggleSort(c),
                              child: Padding(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 12,
                                  vertical: 9,
                                ),
                                child: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    Text(
                                      _table.headers[c],
                                      style: TextStyle(
                                        fontSize: 12.5,
                                        fontWeight: FontWeight.w600,
                                        color: colors.inkDeep,
                                      ),
                                    ),
                                    if (_sortCol == c) ...[
                                      const SizedBox(width: 4),
                                      Icon(
                                        _sortAsc
                                            ? PhosphorIconsLight.caretUp
                                            : PhosphorIconsLight.caretDown,
                                        size: 12,
                                        color: colors.accent,
                                      ),
                                    ],
                                  ],
                                ),
                              ),
                            ),
                        ],
                      ),
                      for (var r = 0; r < visibleRows.length; r++)
                        TableRow(
                          decoration: r.isOdd
                              ? BoxDecoration(
                                  color: colors.mineralCanvas.withValues(alpha: 0.45),
                                )
                              : null,
                          children: [
                            for (var c = 0; c < _table.columnCount; c++)
                              Padding(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 12,
                                  vertical: 8,
                                ),
                                child: ConstrainedBox(
                                  constraints: const BoxConstraints(maxWidth: 280),
                                  child: Text(
                                    c < visibleRows[r].length ? visibleRows[r][c] : '',
                                    style: TextStyle(
                                      fontSize: 13,
                                      height: 1.45,
                                      fontFeatures: PsyberTheme.tabularFigures,
                                      color: colors.inkDeep,
                                    ),
                                  ),
                                ),
                              ),
                          ],
                        ),
                    ],
                  ),
                ),
              ),
            ),
          if (truncated)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(
                '仅展示前 $maxDisplayRows 行（共 ${rows.length} 行）',
                style: TextStyle(
                  fontSize: 11.5,
                  fontFeatures: PsyberTheme.tabularFigures,
                  color: colors.inkFaint,
                ),
              ),
            ),
        ],
      ],
    );
  }
}

// ==================== 3. HTML / SVG 受控离线沙盒预览 ====================

class _WebSandboxPreviewBody extends StatefulWidget {
  const _WebSandboxPreviewBody({
    required this.title,
    required this.kind,
    required this.codeLanguage,
    required this.sourceText,
  });

  final String title;
  final String kind; // 'html' | 'svg'
  final String codeLanguage;
  final String sourceText;

  @override
  State<_WebSandboxPreviewBody> createState() => _WebSandboxPreviewBodyState();
}

class _WebSandboxPreviewBodyState extends State<_WebSandboxPreviewBody> {
  bool _showSource = false;
  bool _loadingSnapshot = false;
  Uint8List? _snapshotBytes;
  bool _snapshotFailed = false;
  bool _openingInteractive = false;
  bool? _lastDark;
  int _snapshotSeq = 0;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final isDark = context.colors.isDark;
    if (_lastDark != isDark) {
      final isFirst = _lastDark == null;
      _lastDark = isDark;
      if (isFirst) {
        _loadingSnapshot = FilePreviewBridge.supportsWebPreview;
      }
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && _lastDark == isDark) {
          unawaited(_loadSnapshot(isDark: isDark));
        }
      });
    }
  }

  @override
  void didUpdateWidget(covariant _WebSandboxPreviewBody oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.sourceText != widget.sourceText ||
        oldWidget.kind != widget.kind) {
      unawaited(_loadSnapshot(isDark: context.colors.isDark));
    }
  }

  Future<void> _loadSnapshot({required bool isDark}) async {
    if (!FilePreviewBridge.supportsWebPreview) return;
    final seq = ++_snapshotSeq;
    setState(() {
      _loadingSnapshot = true;
      _snapshotFailed = false;
    });
    final bytes = await FilePreviewBridge.renderWebSnapshot(
      content: widget.sourceText,
      kind: widget.kind,
      isDark: isDark,
      width: 680,
      height: widget.kind == 'svg' ? 420 : 480,
    );
    if (!mounted || seq != _snapshotSeq) return;
    setState(() {
      _snapshotBytes = bytes;
      _loadingSnapshot = false;
      _snapshotFailed = bytes == null || bytes.isEmpty;
    });
  }

  Future<void> _openInteractive() async {
    if (_openingInteractive) return;
    setState(() => _openingInteractive = true);
    try {
      final ok = await FilePreviewBridge.openInteractiveWebPreview(
        title: widget.title,
        content: widget.sourceText,
        kind: widget.kind,
        isDark: context.colors.isDark,
      );
      if (!mounted) return;
      if (!ok) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('当前平台暂不支持交互预览窗')),
        );
      }
    } finally {
      if (mounted) setState(() => _openingInteractive = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isSvg = widget.kind == 'svg';
    final supported = FilePreviewBridge.supportsWebPreview;

    return Column(
      key: Key('desk_preview_web_${widget.kind}'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Wrap(
          spacing: 8,
          runSpacing: 8,
          alignment: WrapAlignment.spaceBetween,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            _ModeTogglePill(
              leftLabel: '预览',
              rightLabel: '源码',
              rightSelected: _showSource,
              onChanged: (v) => setState(() => _showSource = v),
            ),
            if (supported && !_showSource)
              FilledButton.tonalIcon(
                key: const Key('desk_open_interactive_web_btn'),
                onPressed: _openingInteractive ? null : () => unawaited(_openInteractive()),
                icon: Icon(
                  isSvg
                      ? PhosphorIconsLight.arrowsOutSimple
                      : PhosphorIconsLight.browsers,
                  size: 15,
                ),
                label: Text(isSvg ? '独立窗口放大看' : '打开交互预览'),
              ),
          ],
        ),
        const SizedBox(height: 10),
        if (_showSource)
          _CodeAndJsonPreviewBody(
            sourceText: widget.sourceText,
            language: widget.codeLanguage,
            isJson: false,
          )
        else if (!supported)
          Container(
            padding: const EdgeInsets.all(20),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: colors.hairline),
            ),
            child: Column(
              children: [
                Icon(
                  isSvg
                      ? PhosphorIconsLight.bezierCurve
                      : PhosphorIconsLight.globeSimple,
                  size: 28,
                  color: colors.inkFaint,
                ),
                const SizedBox(height: 10),
                Text(
                  '当前端暂不支持内嵌渲染，可切至「源码」查看或下载后打开',
                  textAlign: TextAlign.center,
                  style: TextStyle(fontSize: 13, color: colors.inkQuiet),
                ),
                const SizedBox(height: 12),
                OutlinedButton(
                  onPressed: () => setState(() => _showSource = true),
                  child: const Text('查看源码'),
                ),
              ],
            ),
          )
        else
          Container(
            constraints: const BoxConstraints(minHeight: 220, maxHeight: 520),
            decoration: BoxDecoration(
              color: colors.letterSurface,
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: colors.hairline),
            ),
            clipBehavior: Clip.antiAlias,
            child: _loadingSnapshot
                ? const SizedBox(
                    height: 240,
                    child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
                  )
                : (_snapshotBytes != null && _snapshotBytes!.isNotEmpty)
                    ? Stack(
                        children: [
                          Positioned.fill(
                            child: isSvg
                                ? InteractiveViewer(
                                    minScale: 0.6,
                                    maxScale: 5.0,
                                    child: Center(
                                      child: Image.memory(
                                        _snapshotBytes!,
                                        fit: BoxFit.contain,
                                      ),
                                    ),
                                  )
                                : GestureDetector(
                                    onTap: () => unawaited(_openInteractive()),
                                    child: Image.memory(
                                      _snapshotBytes!,
                                      fit: BoxFit.contain,
                                    ),
                                  ),
                          ),
                          Positioned(
                            right: 10,
                            bottom: 10,
                            child: Container(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 9,
                                vertical: 4,
                              ),
                              decoration: BoxDecoration(
                                color: colors.mineralCanvas.withValues(alpha: 0.9),
                                borderRadius: BorderRadius.circular(999),
                                border: Border.all(color: colors.hairline),
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Icon(
                                    PhosphorIconsLight.shieldCheck,
                                    size: 12,
                                    color: colors.statusSuccess,
                                  ),
                                  const SizedBox(width: 4),
                                  Text(
                                    isSvg ? '离线矢量渲染 · 可缩放' : '离线沙盒快照 · 点右上角可交互',
                                    style: TextStyle(
                                      fontSize: 11,
                                      color: colors.inkQuiet,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ],
                      )
                    : SizedBox(
                        height: 200,
                        child: Center(
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Text(
                                _snapshotFailed ? '快照生成未完成' : '暂无画面',
                                style: TextStyle(color: colors.inkQuiet),
                              ),
                              const SizedBox(height: 10),
                              OutlinedButton(
                                onPressed: () => unawaited(_openInteractive()),
                                child: const Text('直接打开预览窗'),
                              ),
                            ],
                          ),
                        ),
                      ),
          ),
      ],
    );
  }
}

// ==================== 4. PDF 预览 ====================

class _PdfPreviewBody extends StatefulWidget {
  const _PdfPreviewBody({
    required this.title,
    required this.rawUrl,
    required this.token,
    required this.cacheKey,
    required this.size,
    this.onOpenQuickLook,
    this.onSaveLocal,
  });

  final String title;
  final String? rawUrl;
  final String token;
  final String cacheKey;
  final int size;
  final VoidCallback? onOpenQuickLook;
  final VoidCallback? onSaveLocal;

  @override
  State<_PdfPreviewBody> createState() => _PdfPreviewBodyState();
}

class _PdfPreviewBodyState extends State<_PdfPreviewBody> {
  bool _loading = false;
  PdfPreviewSnapshot? _snapshot;
  bool _opening = false;
  int _thumbSeq = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_loadThumb());
  }

  @override
  void didUpdateWidget(covariant _PdfPreviewBody oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.rawUrl != widget.rawUrl) {
      unawaited(_loadThumb());
    }
  }

  Future<void> _loadThumb() async {
    final url = widget.rawUrl;
    if (url == null || !FilePreviewBridge.supportsPdfPreview) return;
    final seq = ++_thumbSeq;
    setState(() => _loading = true);
    final snap = await FilePreviewBridge.renderPdfThumbnail(
      url: url,
      token: widget.token,
      cacheKey: widget.cacheKey,
      width: 640,
    );
    if (!mounted || seq != _thumbSeq) return;
    setState(() {
      _snapshot = snap;
      _loading = false;
    });
  }

  Future<void> _openPdf() async {
    final url = widget.rawUrl;
    if (url == null || _opening) return;
    setState(() => _opening = true);
    try {
      final ok = await FilePreviewBridge.openPdfPreview(
        title: widget.title,
        url: url,
        token: widget.token,
        cacheKey: widget.cacheKey,
      );
      if (!mounted) return;
      if (!ok) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('打开 PDF 失败')),
        );
      }
    } finally {
      if (mounted) setState(() => _opening = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final supported = FilePreviewBridge.supportsPdfPreview;

    return Container(
      key: const Key('desk_preview_pdf'),
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (supported && _loading)
            const SizedBox(
              height: 220,
              child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
            )
          else if (_snapshot != null)
            GestureDetector(
              onTap: () => unawaited(_openPdf()),
              child: Container(
                constraints: const BoxConstraints(maxHeight: 420),
                decoration: BoxDecoration(
                  color: colors.mineralCanvas,
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: colors.hairline),
                ),
                clipBehavior: Clip.antiAlias,
                child: Image.memory(_snapshot!.pngBytes, fit: BoxFit.contain),
              ),
            )
          else
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 24),
              child: Column(
                children: [
                  Icon(
                    PhosphorIconsLight.filePdf,
                    size: 36,
                    color: colors.thresholdAmber,
                  ),
                  const SizedBox(height: 10),
                  Text(
                    widget.title,
                    style: PsyberTheme.editorialSerif.copyWith(
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                      color: colors.inkDeep,
                    ),
                    textAlign: TextAlign.center,
                  ),
                ],
              ),
            ),
          const SizedBox(height: 12),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            alignment: WrapAlignment.spaceBetween,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Text(
                _snapshot != null && _snapshot!.pageCount > 0
                    ? '共 ${_snapshot!.pageCount} 页${widget.size > 0 ? " · ${formatDeskFileSize(widget.size)}" : ""}'
                    : (widget.size > 0 ? formatDeskFileSize(widget.size) : 'PDF 文档'),
                style: TextStyle(
                  fontSize: 12,
                  fontFeatures: PsyberTheme.tabularFigures,
                  color: colors.inkQuiet,
                ),
              ),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  if (supported)
                    FilledButton.tonalIcon(
                      key: const Key('desk_open_pdf_btn'),
                      onPressed: _opening ? null : () => unawaited(_openPdf()),
                      icon: const Icon(PhosphorIconsLight.bookOpenText, size: 15),
                      label: const Text('打开 PDF 翻阅'),
                    ),
                  if (widget.onOpenQuickLook != null)
                    OutlinedButton(
                      onPressed: widget.onOpenQuickLook,
                      child: const Text('快速预览'),
                    ),
                  if (widget.onSaveLocal != null)
                    OutlinedButton.icon(
                      onPressed: widget.onSaveLocal,
                      icon: const Icon(PhosphorIconsLight.downloadSimple, size: 14),
                      label: const Text('保存'),
                    ),
                ],
              ),
            ],
          ),
        ],
      ),
    );
  }
}

// ==================== 5. 音频与视频播放卡 ====================

class _AudioPreviewBody extends StatefulWidget {
  const _AudioPreviewBody({
    required this.relPath,
    required this.filename,
    required this.extension,
    required this.mimeType,
    required this.rawUrl,
    required this.token,
    required this.size,
    this.onSaveLocal,
  });

  final String relPath;
  final String filename;
  final String extension;
  final String mimeType;
  final String? rawUrl;
  final String token;
  final int size;
  final VoidCallback? onSaveLocal;

  @override
  State<_AudioPreviewBody> createState() => _AudioPreviewBodyState();
}

class _AudioPreviewBodyState extends State<_AudioPreviewBody> {
  String get _playbackId => 'desk_audio:${widget.relPath}';

  @override
  void dispose() {
    final bridge = NativeVoiceBridge.instance;
    if (bridge.isSupported && bridge.playbackNotifier.value?.id == _playbackId) {
      unawaited(bridge.stopAudio());
    }
    super.dispose();
  }

  String _fmtSec(double sec) {
    final s = sec.isFinite && sec > 0 ? sec.floor() : 0;
    final m = s ~/ 60;
    final rem = s % 60;
    return '${m.toString().padLeft(2, '0')}:${rem.toString().padLeft(2, '0')}';
  }

  Future<void> _togglePlay(bool isPlayingThis) async {
    final bridge = NativeVoiceBridge.instance;
    if (!bridge.isSupported) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('当前平台暂不支持内嵌音频播放')),
      );
      return;
    }
    if (isPlayingThis) {
      await bridge.stopAudio();
      return;
    }
    final cleanExt = widget.extension.replaceFirst('.', '').toLowerCase();
    final lowerMime = widget.mimeType.toLowerCase();
    if (cleanExt == 'ogg' || lowerMime == 'audio/ogg' || lowerMime == 'application/ogg') {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('系统播放器暂不支持内嵌播放 .ogg，请保存或用系统应用打开')),
      );
      return;
    }
    final url = widget.rawUrl;
    if (url == null) return;
    try {
      await bridge.playAudioFile(
        id: _playbackId,
        url: url,
        token: widget.token,
        extension: cleanExt.isEmpty ? 'mp3' : cleanExt,
        bypassCache: true,
      );
    } on PlatformException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('音频播放失败：${e.message ?? e.code}')),
      );
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('音频播放失败：$e')),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return ValueListenableBuilder<VoicePlaybackState?>(
      valueListenable: NativeVoiceBridge.instance.playbackNotifier,
      builder: (context, state, _) {
        final isPlayingThis = state != null && state.id == _playbackId && state.playing;
        final pos = isPlayingThis ? state.positionSec : 0.0;
        final dur = isPlayingThis ? state.durationSec : 0.0;
        final progress = dur > 0 ? (pos / dur).clamp(0.0, 1.0) : 0.0;

        return Container(
          key: const Key('desk_preview_audio'),
          padding: const EdgeInsets.all(18),
          decoration: BoxDecoration(
            color: colors.slipPaper,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: colors.hairlineWarm),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Material(
                    color: colors.accent,
                    shape: const CircleBorder(),
                    child: InkWell(
                      key: const Key('desk_audio_play_btn'),
                      customBorder: const CircleBorder(),
                      onTap: () => unawaited(_togglePlay(isPlayingThis)),
                      child: SizedBox(
                        width: 42,
                        height: 42,
                        child: Icon(
                          isPlayingThis
                              ? PhosphorIconsFill.stop
                              : PhosphorIconsFill.play,
                          size: 18,
                          color: colors.onAccent,
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 14),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          widget.filename,
                          style: PsyberTheme.editorialSerif.copyWith(
                            fontSize: 14.5,
                            fontWeight: FontWeight.w600,
                            color: colors.inkDeep,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        const SizedBox(height: 6),
                        ClipRRect(
                          borderRadius: BorderRadius.circular(4),
                          child: LinearProgressIndicator(
                            value: isPlayingThis ? progress : 0,
                            minHeight: 4,
                            backgroundColor: colors.hairlineWarm,
                            valueColor: AlwaysStoppedAnimation<Color>(colors.accent),
                          ),
                        ),
                        const SizedBox(height: 4),
                        Row(
                          mainAxisAlignment: MainAxisAlignment.spaceBetween,
                          children: [
                            Text(
                              isPlayingThis
                                  ? '${_fmtSec(pos)} / ${_fmtSec(dur)}'
                                  : (widget.size > 0
                                      ? formatDeskFileSize(widget.size)
                                      : '音频文件'),
                              style: TextStyle(
                                fontSize: 11.5,
                                fontFeatures: PsyberTheme.tabularFigures,
                                color: colors.inkQuiet,
                              ),
                            ),
                            if (widget.onSaveLocal != null)
                              TextButton.icon(
                                style: TextButton.styleFrom(
                                  visualDensity: VisualDensity.compact,
                                ),
                                onPressed: widget.onSaveLocal,
                                icon: Icon(
                                  PhosphorIconsLight.downloadSimple,
                                  size: 14,
                                  color: colors.inkQuiet,
                                ),
                                label: Text(
                                  '保存',
                                  style: TextStyle(
                                    fontSize: 12,
                                    color: colors.inkQuiet,
                                  ),
                                ),
                              ),
                          ],
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ],
          ),
        );
      },
    );
  }
}

class _VideoPreviewBody extends StatefulWidget {
  const _VideoPreviewBody({
    required this.relPath,
    required this.filename,
    required this.rawUrl,
    required this.token,
    required this.mimeType,
    required this.size,
    this.onSaveLocal,
  });

  final String relPath;
  final String filename;
  final String? rawUrl;
  final String token;
  final String mimeType;
  final int size;
  final VoidCallback? onSaveLocal;

  @override
  State<_VideoPreviewBody> createState() => _VideoPreviewBodyState();
}

class _VideoPreviewBodyState extends State<_VideoPreviewBody> {
  bool _launching = false;

  Future<void> _play() async {
    final url = widget.rawUrl;
    if (url == null || _launching) return;
    final lowerExt = _extractLowerExt(widget.relPath);
    if (lowerExt == '.webm' || widget.mimeType.toLowerCase() == 'video/webm') {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('系统播放器暂不支持内嵌播放 .webm，请保存或用系统应用打开')),
      );
      return;
    }
    setState(() => _launching = true);
    try {
      final safeKey = 'desk_${stableDeskCacheHash(widget.relPath)}';
      final ok = await DesktopMediaBridge.playVideo(
        url: url,
        token: widget.token,
        mediaHash: safeKey,
        mimeType: widget.mimeType,
        bypassCache: true,
      );
      if (!mounted) return;
      if (!ok) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('当前平台暂不支持原生视频播放，可先保存到本地')),
        );
      }
    } finally {
      if (mounted) setState(() => _launching = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      key: const Key('desk_preview_video'),
      padding: const EdgeInsets.all(22),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        children: [
          Container(
            width: 56,
            height: 56,
            decoration: BoxDecoration(
              color: colors.celadonWash,
              shape: BoxShape.circle,
            ),
            child: Icon(
              PhosphorIconsLight.filmStrip,
              size: 26,
              color: colors.accent,
            ),
          ),
          const SizedBox(height: 12),
          Text(
            widget.filename,
            style: PsyberTheme.editorialSerif.copyWith(
              fontSize: 15,
              fontWeight: FontWeight.w600,
              color: colors.inkDeep,
            ),
            textAlign: TextAlign.center,
          ),
          if (widget.size > 0) ...[
            const SizedBox(height: 4),
            Text(
              formatDeskFileSize(widget.size),
              style: TextStyle(
                fontSize: 12,
                fontFeatures: PsyberTheme.tabularFigures,
                color: colors.inkQuiet,
              ),
            ),
          ],
          const SizedBox(height: 16),
          Wrap(
            spacing: 10,
            runSpacing: 8,
            alignment: WrapAlignment.center,
            children: [
              FilledButton.tonalIcon(
                key: const Key('desk_video_play_btn'),
                onPressed: _launching ? null : () => unawaited(_play()),
                icon: const Icon(PhosphorIconsFill.play, size: 15),
                label: Text(_launching ? '正在打开…' : '播放视频'),
              ),
              if (widget.onSaveLocal != null)
                OutlinedButton.icon(
                  onPressed: widget.onSaveLocal,
                  icon: const Icon(PhosphorIconsLight.downloadSimple, size: 14),
                  label: const Text('保存'),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

// ==================== 6. 代码 & JSON 美化预览（高亮 + 行号 + JSON 树） ====================

class _CodeAndJsonPreviewBody extends StatefulWidget {
  const _CodeAndJsonPreviewBody({
    required this.sourceText,
    required this.language,
    required this.isJson,
  });

  final String sourceText;
  final String language;
  final bool isJson;

  @override
  State<_CodeAndJsonPreviewBody> createState() => _CodeAndJsonPreviewBodyState();
}

enum _JsonViewMode { tree, pretty, raw }

class _CodeAndJsonPreviewBodyState extends State<_CodeAndJsonPreviewBody> {
  bool _showLineNumbers = true;
  bool _softWrap = false;
  bool _copied = false;
  _JsonViewMode _jsonMode = _JsonViewMode.pretty;
  Object? _parsedJson;
  bool _hasValidJson = false;
  String? _prettyJson;

  @override
  void initState() {
    super.initState();
    _parseJsonIfNeeded();
  }

  @override
  void didUpdateWidget(covariant _CodeAndJsonPreviewBody oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.sourceText != widget.sourceText ||
        oldWidget.isJson != widget.isJson) {
      _parseJsonIfNeeded();
    }
  }

  void _parseJsonIfNeeded() {
    _parsedJson = null;
    _hasValidJson = false;
    _prettyJson = null;
    if (!widget.isJson) return;
    try {
      final decoded = jsonDecode(widget.sourceText);
      _parsedJson = decoded;
      _hasValidJson = true;
      _prettyJson = const JsonEncoder.withIndent('  ').convert(decoded);
    } catch (_) {
      _hasValidJson = false;
    }
  }

  String get _effectiveText {
    if (_hasValidJson && _jsonMode == _JsonViewMode.pretty && _prettyJson != null) {
      return _prettyJson!;
    }
    return widget.sourceText;
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final text = _effectiveText;
    final lines = text.replaceAll('\r\n', '\n').split('\n');
    final lineNumberWidth = (lines.length.toString().length * 8.5 + 14).clamp(32.0, 64.0);

    return Container(
      key: widget.language.isEmpty
          ? const Key('desk_raw_preview_text')
          : const Key('desk_preview_code'),
      decoration: BoxDecoration(
        color: colors.codeSurface,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: colors.hairline),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Container(
            color: colors.celadonWash.withValues(alpha: colors.isDark ? 0.55 : 0.72),
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
            child: Wrap(
              spacing: 8,
              runSpacing: 6,
              alignment: WrapAlignment.spaceBetween,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      widget.language.isEmpty ? 'text' : widget.language,
                      style: PsyberTheme.monoStyle.copyWith(
                        fontSize: 11.5,
                        color: colors.inkQuiet,
                      ),
                    ),
                    const SizedBox(width: 8),
                    Text(
                      '${lines.length} 行',
                      style: TextStyle(
                        fontSize: 11,
                        fontFeatures: PsyberTheme.tabularFigures,
                        color: colors.inkFaint,
                      ),
                    ),
                  ],
                ),
                Wrap(
                  spacing: 6,
                  runSpacing: 4,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    if (_hasValidJson) ...[
                      _MiniChipButton(
                        key: const Key('desk_json_mode_tree'),
                        label: '树形',
                        selected: _jsonMode == _JsonViewMode.tree,
                        onTap: () => setState(() => _jsonMode = _JsonViewMode.tree),
                      ),
                      _MiniChipButton(
                        key: const Key('desk_json_mode_pretty'),
                        label: '格式化',
                        selected: _jsonMode == _JsonViewMode.pretty,
                        onTap: () => setState(() => _jsonMode = _JsonViewMode.pretty),
                      ),
                      _MiniChipButton(
                        key: const Key('desk_json_mode_raw'),
                        label: '原始',
                        selected: _jsonMode == _JsonViewMode.raw,
                        onTap: () => setState(() => _jsonMode = _JsonViewMode.raw),
                      ),
                    ],
                    if (!_hasValidJson || _jsonMode != _JsonViewMode.tree) ...[
                      _MiniChipButton(
                        label: '行号',
                        selected: _showLineNumbers,
                        onTap: () =>
                            setState(() => _showLineNumbers = !_showLineNumbers),
                      ),
                      _MiniChipButton(
                        label: '换行',
                        selected: _softWrap,
                        onTap: () => setState(() => _softWrap = !_softWrap),
                      ),
                    ],
                    _CopySmallButton(
                      copied: _copied,
                      onCopy: () {
                        unawaited(Clipboard.setData(ClipboardData(text: text)));
                        setState(() => _copied = true);
                        Future<void>.delayed(const Duration(milliseconds: 1400), () {
                          if (mounted) setState(() => _copied = false);
                        });
                      },
                    ),
                  ],
                ),
              ],
            ),
          ),
          Divider(height: 1, color: colors.hairline),
          if (_hasValidJson && _jsonMode == _JsonViewMode.tree)
            Padding(
              padding: const EdgeInsets.all(12),
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: SelectionArea(
                  child: _JsonTreeNode(
                    keyName: null,
                    value: _parsedJson,
                    initiallyExpanded: true,
                  ),
                ),
              ),
            )
          else
            _buildHighlightedCode(
              colors: colors,
              lines: lines,
              lineNumberWidth: lineNumberWidth,
            ),
        ],
      ),
    );
  }

  Widget _buildHighlightedCode({
    required PsyberColors colors,
    required List<String> lines,
    required double lineNumberWidth,
  }) {
    final codeStyle = PsyberTheme.monoStyle.copyWith(
      fontSize: 12.8,
      height: 1.56,
      color: colors.inkDeep,
    );
    final numStyle = PsyberTheme.monoStyle.copyWith(
      fontSize: 11.5,
      height: 1.56,
      fontFeatures: PsyberTheme.tabularFigures,
      color: colors.inkFaint,
    );

    Widget buildLine(int i) {
      final lineWidget = widget.language.isEmpty
          ? Text(lines[i], style: codeStyle)
          : Text.rich(
              TextSpan(
                style: codeStyle,
                children: _highlightCodeLine(
                  lines[i],
                  language: widget.language,
                  colors: colors,
                ),
              ),
            );
      return Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: _softWrap ? MainAxisSize.max : MainAxisSize.min,
        children: [
          if (_showLineNumbers)
            SizedBox(
              width: lineNumberWidth,
              child: Padding(
                padding: const EdgeInsets.only(right: 10),
                child: Text(
                  '${i + 1}',
                  textAlign: TextAlign.right,
                  style: numStyle,
                ),
              ),
            ),
          if (_softWrap) Expanded(child: lineWidget) else lineWidget,
        ],
      );
    }

    const virtualizeThreshold = 500;
    if (lines.length > virtualizeThreshold && _softWrap) {
      return ConstrainedBox(
        constraints: const BoxConstraints(maxHeight: 540),
        child: SelectionArea(
          child: ListView.builder(
            padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 10),
            itemCount: lines.length,
            itemBuilder: (_, idx) => buildLine(idx),
          ),
        ),
      );
    }

    final maxNonWrapLines = lines.length > 1500 ? 1500 : lines.length;
    final Widget content = Padding(
      padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 10),
      child: SelectionArea(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            for (var i = 0; i < maxNonWrapLines; i++) buildLine(i),
            if (lines.length > maxNonWrapLines)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(
                  '文件较长，已展示前 $maxNonWrapLines 行（共 ${lines.length} 行）；切到「换行」可流畅滚动全文',
                  style: TextStyle(fontSize: 11.5, color: colors.inkFaint),
                ),
              ),
          ],
        ),
      ),
    );

    if (_softWrap) return content;
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: content,
    );
  }
}

final RegExp _codeTokenBaseRe = RegExp(
  r'''(//[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|</?[A-Za-z][A-Za-z0-9:_-]*|\b(?:true|false|null|None|True|False|return|const|let|var|final|class|struct|enum|func|function|def|import|export|from|async|await|if|else|for|while|switch|case|try|catch|new|extends|implements|interface|type|public|private|static|void)\b|\b\d+(?:\.\d+)?\b)''',
);

final RegExp _codeTokenHashCommentRe = RegExp(
  r'''(#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:true|false|null|None|True|False|return|const|let|var|final|class|struct|enum|def|import|export|from|async|await|if|else|elif|for|while|try|except|catch|with|as|pass|break|continue|lambda)\b|\b\d+(?:\.\d+)?\b)''',
);

final RegExp _codeTokenSqlCommentRe = RegExp(
  r'''(--[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|ON|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|INDEX|ORDER|BY|GROUP|LIMIT|AND|OR|NOT|NULL|TRUE|FALSE|AS|IN|IS)\b|\b\d+(?:\.\d+)?\b)''',
  caseSensitive: false,
);

List<TextSpan> _highlightCodeLine(
  String line, {
  required String language,
  required PsyberColors colors,
}) {
  if (line.isEmpty) return const <TextSpan>[TextSpan(text: ' ')];
  if (language.isEmpty) return <TextSpan>[TextSpan(text: line)];

  final commentColor = colors.inkFaint;
  final stringColor = colors.statusSuccess;
  final keywordColor = colors.thresholdAmber;
  final numberColor = colors.dangerInk;
  final tagColor = colors.accent;

  final isHashCommentLang = language == 'python' ||
      language == 'yaml' ||
      language == 'sh' ||
      language == 'toml';
  final isSqlLang = language == 'sql';
  final re = isSqlLang
      ? _codeTokenSqlCommentRe
      : (isHashCommentLang ? _codeTokenHashCommentRe : _codeTokenBaseRe);

  final spans = <TextSpan>[];
  var cursor = 0;
  for (final m in re.allMatches(line)) {
    if (m.start > cursor) {
      spans.add(TextSpan(text: line.substring(cursor, m.start)));
    }
    final tok = m.group(0)!;
    Color? color;
    FontWeight? weight;
    if ((isSqlLang && tok.startsWith('--')) ||
        (isHashCommentLang && tok.startsWith('#')) ||
        (!isSqlLang && !isHashCommentLang && tok.startsWith('//'))) {
      color = commentColor;
    } else if (tok.startsWith('"') || tok.startsWith("'")) {
      // JSON key check
      final rest = line.substring(m.end).trimLeft();
      if (language == 'json' && rest.startsWith(':')) {
        color = colors.inkDeep;
        weight = FontWeight.w600;
      } else {
        color = stringColor;
      }
    } else if (tok.startsWith('<')) {
      color = tagColor;
      weight = FontWeight.w600;
    } else if (RegExp(r'^\d').hasMatch(tok)) {
      color = numberColor;
    } else {
      color = keywordColor;
      weight = FontWeight.w500;
    }
    spans.add(TextSpan(text: tok, style: TextStyle(color: color, fontWeight: weight)));
    cursor = m.end;
  }
  if (cursor < line.length) {
    spans.add(TextSpan(text: line.substring(cursor)));
  }
  return spans;
}

class _JsonTreeNode extends StatefulWidget {
  const _JsonTreeNode({
    required this.keyName,
    required this.value,
    this.initiallyExpanded = false,
    this.isArrayIndex = false,
  });

  final String? keyName;
  final Object? value;
  final bool initiallyExpanded;
  final bool isArrayIndex;

  @override
  State<_JsonTreeNode> createState() => _JsonTreeNodeState();
}

class _JsonTreeNodeState extends State<_JsonTreeNode> {
  static const int _pageSize = 120;
  late bool _expanded;
  int _visibleLimit = _pageSize;

  @override
  void initState() {
    super.initState();
    _expanded = widget.initiallyExpanded;
  }

  Widget _buildKeyLabel(TextStyle keyStyle, TextStyle idxStyle) {
    final k = widget.keyName;
    if (k == null) return const SizedBox.shrink();
    return Text(
      widget.isArrayIndex ? '$k: ' : '"$k": ',
      style: widget.isArrayIndex ? idxStyle : keyStyle,
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final val = widget.value;
    final keyStyle = PsyberTheme.monoStyle.copyWith(
      fontSize: 12.5,
      fontWeight: FontWeight.w600,
      color: colors.inkDeep,
    );
    final idxStyle = PsyberTheme.monoStyle.copyWith(
      fontSize: 12,
      color: colors.inkFaint,
    );

    if (val is Map<String, dynamic>) {
      final entries = val.entries.toList(growable: false);
      final shown = entries.length > _visibleLimit ? _visibleLimit : entries.length;
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          InkWell(
            borderRadius: BorderRadius.circular(6),
            onTap: () => setState(() => _expanded = !_expanded),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 2.5),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(
                    _expanded
                        ? PhosphorIconsLight.caretDown
                        : PhosphorIconsLight.caretRight,
                    size: 12,
                    color: colors.inkQuiet,
                  ),
                  const SizedBox(width: 4),
                  _buildKeyLabel(keyStyle, idxStyle),
                  Text(
                    _expanded ? '{' : '{ ${entries.length} 项 }',
                    style: PsyberTheme.monoStyle.copyWith(
                      fontSize: 12.5,
                      color: colors.inkQuiet,
                    ),
                  ),
                ],
              ),
            ),
          ),
          if (_expanded)
            Padding(
              padding: const EdgeInsets.only(left: 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  for (var idx = 0; idx < shown; idx++)
                    _JsonTreeNode(keyName: entries[idx].key, value: entries[idx].value),
                  if (entries.length > shown)
                    TextButton(
                      onPressed: () =>
                          setState(() => _visibleLimit += _pageSize),
                      child: Text('展开其余 ${entries.length - shown} 项'),
                    ),
                  Text(
                    '}',
                    style: PsyberTheme.monoStyle.copyWith(
                      fontSize: 12.5,
                      color: colors.inkQuiet,
                    ),
                  ),
                ],
              ),
            ),
        ],
      );
    }

    if (val is List<dynamic>) {
      final shown = val.length > _visibleLimit ? _visibleLimit : val.length;
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          InkWell(
            borderRadius: BorderRadius.circular(6),
            onTap: () => setState(() => _expanded = !_expanded),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 2.5),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(
                    _expanded
                        ? PhosphorIconsLight.caretDown
                        : PhosphorIconsLight.caretRight,
                    size: 12,
                    color: colors.inkQuiet,
                  ),
                  const SizedBox(width: 4),
                  _buildKeyLabel(keyStyle, idxStyle),
                  Text(
                    _expanded ? '[' : '[ ${val.length} 项 ]',
                    style: PsyberTheme.monoStyle.copyWith(
                      fontSize: 12.5,
                      color: colors.inkQuiet,
                    ),
                  ),
                ],
              ),
            ),
          ),
          if (_expanded)
            Padding(
              padding: const EdgeInsets.only(left: 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  for (var idx = 0; idx < shown; idx++)
                    _JsonTreeNode(
                      keyName: '[$idx]',
                      value: val[idx],
                      isArrayIndex: true,
                    ),
                  if (val.length > shown)
                    TextButton(
                      onPressed: () =>
                          setState(() => _visibleLimit += _pageSize),
                      child: Text('展开其余 ${val.length - shown} 项'),
                    ),
                  Text(
                    ']',
                    style: PsyberTheme.monoStyle.copyWith(
                      fontSize: 12.5,
                      color: colors.inkQuiet,
                    ),
                  ),
                ],
              ),
            ),
        ],
      );
    }

    final (display, valColor) = switch (val) {
      String s => ('"$s"', colors.statusSuccess),
      num n => ('$n', colors.dangerInk),
      bool b => ('$b', colors.thresholdAmber),
      _ => ('null', colors.inkFaint),
    };
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Text.rich(
        TextSpan(
          children: [
            if (widget.keyName != null)
              TextSpan(
                text: widget.isArrayIndex
                    ? '${widget.keyName}: '
                    : '"${widget.keyName}": ',
                style: widget.isArrayIndex ? idxStyle : keyStyle,
              ),
            TextSpan(
              text: display,
              style: PsyberTheme.monoStyle.copyWith(
                fontSize: 12.5,
                color: valColor,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

// ==================== 7. 二进制 / EPUB 通用信息卡（彻底防乱码） ====================

class _BinaryFileInfoBody extends StatelessWidget {
  const _BinaryFileInfoBody({
    required this.descriptor,
    required this.filename,
    required this.size,
    this.tooLargeForPreview = false,
    required this.importingEpub,
    required this.openingQuickLook,
    required this.savingLocal,
    this.onImportEpub,
    this.onQuickLook,
    this.onOpenWithSystem,
    this.onSaveLocal,
  });

  final DeskFileDescriptor descriptor;
  final String filename;
  final int size;
  final bool tooLargeForPreview;
  final bool importingEpub;
  final bool openingQuickLook;
  final bool savingLocal;
  final VoidCallback? onImportEpub;
  final VoidCallback? onQuickLook;
  final VoidCallback? onOpenWithSystem;
  final VoidCallback? onSaveLocal;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final isEpub = descriptor.kind == DeskFilePreviewKind.epub;

    return Container(
      key: Key(isEpub ? 'desk_preview_epub' : 'desk_preview_binary'),
      padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 26),
      decoration: BoxDecoration(
        color: colors.letterSurface,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: colors.hairline),
      ),
      child: Column(
        children: [
          Container(
            width: 56,
            height: 56,
            decoration: BoxDecoration(
              color: colors.celadonWash,
              borderRadius: BorderRadius.circular(16),
            ),
            child: Icon(
              descriptor.icon,
              size: 26,
              color: isEpub ? colors.thresholdAmber : colors.accent,
            ),
          ),
          const SizedBox(height: 12),
          Text(
            filename,
            style: PsyberTheme.editorialSerif.copyWith(
              fontSize: 15.5,
              fontWeight: FontWeight.w600,
              color: colors.inkDeep,
            ),
            textAlign: TextAlign.center,
          ),
          const SizedBox(height: 6),
          Text(
            '${descriptor.badgeLabel}${size > 0 ? " · ${formatDeskFileSize(size)}" : ""}',
            style: TextStyle(
              fontSize: 12,
              fontFeatures: PsyberTheme.tabularFigures,
              color: colors.inkQuiet,
            ),
          ),
          if (tooLargeForPreview) ...[
            const SizedBox(height: 6),
            Text(
              '文件超过 2 MB 内联预览上限，请使用快速预览或保存到本地查看',
              textAlign: TextAlign.center,
              style: TextStyle(
                fontSize: 12,
                color: colors.inkFaint,
              ),
            ),
          ],
          const SizedBox(height: 18),
          Wrap(
            spacing: 10,
            runSpacing: 8,
            alignment: WrapAlignment.center,
            children: [
              if (onImportEpub != null)
                FilledButton.tonalIcon(
                  key: const Key('desk_epub_import_btn'),
                  onPressed: importingEpub ? null : onImportEpub,
                  icon: const Icon(PhosphorIconsLight.books, size: 15),
                  label: Text(importingEpub ? '正在收到书架…' : '收到书架去读'),
                ),
              if (onQuickLook != null)
                FilledButton.tonalIcon(
                  key: const Key('desk_quicklook_btn'),
                  onPressed: openingQuickLook ? null : onQuickLook,
                  icon: const Icon(PhosphorIconsLight.eye, size: 15),
                  label: const Text('快速预览'),
                ),
              if (onOpenWithSystem != null)
                OutlinedButton.icon(
                  onPressed: openingQuickLook ? null : onOpenWithSystem,
                  icon: const Icon(PhosphorIconsLight.arrowSquareOut, size: 14),
                  label: const Text('系统应用打开'),
                ),
              if (onSaveLocal != null)
                OutlinedButton.icon(
                  onPressed: savingLocal ? null : onSaveLocal,
                  icon: const Icon(PhosphorIconsLight.downloadSimple, size: 14),
                  label: Text(savingLocal ? '保存中…' : '保存到本地'),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

// ==================== 共享轻量控件 ====================

class _ModeTogglePill extends StatelessWidget {
  const _ModeTogglePill({
    required this.leftLabel,
    required this.rightLabel,
    required this.rightSelected,
    required this.onChanged,
  });

  final String leftLabel;
  final String rightLabel;
  final bool rightSelected;
  final ValueChanged<bool> onChanged;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      padding: const EdgeInsets.all(2),
      decoration: BoxDecoration(
        color: colors.celadonWash,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: colors.hairline),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          _seg(context, leftLabel, selected: !rightSelected, onTap: () => onChanged(false)),
          _seg(context, rightLabel, selected: rightSelected, onTap: () => onChanged(true)),
        ],
      ),
    );
  }

  Widget _seg(
    BuildContext context,
    String label, {
    required bool selected,
    required VoidCallback onTap,
  }) {
    final colors = context.colors;
    return InkWell(
      borderRadius: BorderRadius.circular(8),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
        decoration: BoxDecoration(
          color: selected ? colors.letterSurface : Colors.transparent,
          borderRadius: BorderRadius.circular(8),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 12,
            fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
            color: selected ? colors.inkDeep : colors.inkQuiet,
          ),
        ),
      ),
    );
  }
}

class _MiniChipButton extends StatelessWidget {
  const _MiniChipButton({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return InkWell(
      borderRadius: BorderRadius.circular(6),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2.5),
        decoration: BoxDecoration(
          color: selected ? colors.accentSoft : Colors.transparent,
          borderRadius: BorderRadius.circular(6),
          border: Border.all(
            color: selected ? colors.accentBorder : colors.hairline,
          ),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 11,
            fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
            color: selected ? colors.accent : colors.inkQuiet,
          ),
        ),
      ),
    );
  }
}

class _CopySmallButton extends StatelessWidget {
  const _CopySmallButton({
    required this.copied,
    required this.onCopy,
  });

  final bool copied;
  final VoidCallback onCopy;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return InkWell(
      borderRadius: BorderRadius.circular(6),
      onTap: onCopy,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2.5),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              copied ? PhosphorIconsLight.check : PhosphorIconsLight.copy,
              size: 13,
              color: copied ? colors.statusSuccess : colors.inkQuiet,
            ),
            const SizedBox(width: 4),
            Text(
              copied ? '已复制' : '复制',
              style: TextStyle(
                fontSize: 11.5,
                color: copied ? colors.statusSuccess : colors.inkQuiet,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
