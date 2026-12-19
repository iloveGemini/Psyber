import 'package:flutter/material.dart';

/// Psyber 暖纸日夜双态色板
enum PsyberPalette {
  warmPaper('暖纸白', false, Color(0xFFF9F9F7), Color(0xFF3C3C38)),
  obsidianNight('曜夜暖黑', true, Color(0xFF1F1F1D), Color(0xFFDEDED7));

  const PsyberPalette(this.label, this.isDark, this.swatchBg, this.swatchAccent);

  final String label;
  final bool isDark;
  final Color swatchBg;
  final Color swatchAccent;
}

/// Psyber「静室信笺」配色系统（暖纸白 / 曜夜暖黑 + 跟随系统）：
/// - 日间态（Warm Paper）：暖纸白画布 (#F9F9F7)、纯白卡片 (#FFFFFF)、暖黑墨色 (#222220)；
/// - 夜间态（Obsidian Night）：曜夜暖黑 (#1F1F1D)、暗调升面 (#292927)、纸白浅字 (#F1F1ED)；
/// - 琥珀色仅留给门状态阈值与未读门缝纸条，克制零噪音。
class PsyberColors extends ThemeExtension<PsyberColors> {
  const PsyberColors({
    required this.mineralCanvas,
    required this.letterSurface,
    required this.celadonWash,
    required this.slipPaper,
    required this.codeSurface,
    required this.inkDeep,
    required this.inkQuiet,
    required this.inkFaint,
    required this.hairline,
    required this.hairlineWarm,
    required this.accent,
    required this.onAccent,
    required this.accentSoft,
    required this.accentBorder,
    required this.statusSuccess,
    required this.statusSuccessSoft,
    required this.thresholdAmber,
    required this.thresholdAmberSoft,
    required this.dangerInk,
    required this.dangerSoft,
    required this.userBubble,
    required this.userText,
    required this.isDark,
  });

  final Color mineralCanvas;
  final Color letterSurface;
  final Color celadonWash;
  final Color slipPaper;
  final Color codeSurface;
  final Color inkDeep;
  final Color inkQuiet;
  final Color inkFaint;
  final Color hairline;
  final Color hairlineWarm;
  final Color accent;
  final Color onAccent;
  final Color accentSoft;
  final Color accentBorder;
  final Color statusSuccess;
  final Color statusSuccessSoft;
  final Color thresholdAmber;
  final Color thresholdAmberSoft;
  final Color dangerInk;
  final Color dangerSoft;
  final Color userBubble;
  final Color userText;
  final bool isDark;

  // 向后兼容旧调用，别名映射至暖质石墨/微灰无彩色，彻底移除突兀的纯绿大色块
  Color get pineAccent => accent;
  Color get pineSoft => accentSoft;

  static const light = PsyberColors(
    mineralCanvas: Color(0xFFF9F9F7), // 暖纸白画布
    letterSurface: Color(0xFFFFFFFF), // 纯白信笺面
    celadonWash: Color(0xFFF1F1ED),   // 柔和抬升面
    slipPaper: Color(0xFFFAF6EE),     // 暖黄便签纸
    codeSurface: Color(0xFFF4F3EE),   // 代码块正文底色
    inkDeep: Color(0xFF222220),       // 暖黑主墨色（高可读、不刺眼）
    inkQuiet: Color(0xFF686762),      // 次级墨色（AA 对比度，避免发虚）
    inkFaint: Color(0xFF9A9891),      // 时间戳与占位提示
    hairline: Color(0xFFE5E5DF),      // 1px 细分割线
    hairlineWarm: Color(0xFFE5DFD5),  // 便签暖边框
    accent: Color(0xFF3C3C38),        // 暖石墨深炭黑（主按钮/发送键/选中态）
    onAccent: Color(0xFFFFFFFF),      // 反白字
    accentSoft: Color(0xFFEEEEEA),    // 微灰暖底
    accentBorder: Color(0xFFD2D2CC),  // 聚焦与选中边框
    statusSuccess: Color(0xFF55755D), // 仅作在线微点与轻反馈，绝不铺大按钮
    statusSuccessSoft: Color(0xFFEEF3EF),
    thresholdAmber: Color(0xFFB87503), // 门关着琥珀金/门缝纸条
    thresholdAmberSoft: Color(0xFFFAF2E4),
    dangerInk: Color(0xFFC27A51),      // 暖陶红警示
    dangerSoft: Color(0xFFF9EDE8),
    userBubble: Color(0xFFEFEEE8),     // 无边框暖燕麦胶囊气泡
    userText: Color(0xFF222220),       // 气泡内暖墨字
    isDark: false,
  );

  static const dark = PsyberColors(
    mineralCanvas: Color(0xFF1F1F1D), // 曜夜暖黑画布
    letterSurface: Color(0xFF292927), // 暗调升面
    celadonWash: Color(0xFF343431),   // 次级抬升面
    slipPaper: Color(0xFF282622),     // 暗色便签底
    codeSurface: Color(0xFF242421),   // 暗色代码块正文底
    inkDeep: Color(0xFFF1F1ED),       // 纸白浅字
    inkQuiet: Color(0xFFA6A69F),      // 次级浅墨字
    inkFaint: Color(0xFF74746E),      // 时间戳与占位符
    hairline: Color(0xFF3E3E3A),      // 暗色细线
    hairlineWarm: Color(0xFF3D3830),  // 暗色暖边框
    accent: Color(0xFFDEDED7),        // 暖象牙白主强调
    onAccent: Color(0xFF262624),      // 深炭字
    accentSoft: Color(0xFF3D3D39),    // 暗色选中底
    accentBorder: Color(0xFF565650),  // 暗色聚焦边框
    statusSuccess: Color(0xFF679374), // 暗色在线微点
    statusSuccessSoft: Color(0xFF233027),
    thresholdAmber: Color(0xFFD4A34B), // 暗色琥珀金
    thresholdAmberSoft: Color(0xFF3A3020),
    dangerInk: Color(0xFFD97D64),      // 暗色暖陶红
    dangerSoft: Color(0xFF3D2A26),
    userBubble: Color(0xFF2E2E2B),     // 无边框暗暖灰胶囊气泡
    userText: Color(0xFFF1F1ED),       // 气泡内纸白字
    isDark: true,
  );

  static PsyberColors forPalette(PsyberPalette palette) {
    switch (palette) {
      case PsyberPalette.warmPaper:
        return PsyberColors.light;
      case PsyberPalette.obsidianNight:
        return PsyberColors.dark;
    }
  }

  @override
  PsyberColors copyWith({
    Color? mineralCanvas,
    Color? letterSurface,
    Color? celadonWash,
    Color? slipPaper,
    Color? codeSurface,
    Color? inkDeep,
    Color? inkQuiet,
    Color? inkFaint,
    Color? hairline,
    Color? hairlineWarm,
    Color? accent,
    Color? onAccent,
    Color? accentSoft,
    Color? accentBorder,
    Color? statusSuccess,
    Color? statusSuccessSoft,
    Color? thresholdAmber,
    Color? thresholdAmberSoft,
    Color? dangerInk,
    Color? dangerSoft,
    Color? userBubble,
    Color? userText,
    bool? isDark,
  }) {
    return PsyberColors(
      mineralCanvas: mineralCanvas ?? this.mineralCanvas,
      letterSurface: letterSurface ?? this.letterSurface,
      celadonWash: celadonWash ?? this.celadonWash,
      slipPaper: slipPaper ?? this.slipPaper,
      codeSurface: codeSurface ?? this.codeSurface,
      inkDeep: inkDeep ?? this.inkDeep,
      inkQuiet: inkQuiet ?? this.inkQuiet,
      inkFaint: inkFaint ?? this.inkFaint,
      hairline: hairline ?? this.hairline,
      hairlineWarm: hairlineWarm ?? this.hairlineWarm,
      accent: accent ?? this.accent,
      onAccent: onAccent ?? this.onAccent,
      accentSoft: accentSoft ?? this.accentSoft,
      accentBorder: accentBorder ?? this.accentBorder,
      statusSuccess: statusSuccess ?? this.statusSuccess,
      statusSuccessSoft: statusSuccessSoft ?? this.statusSuccessSoft,
      thresholdAmber: thresholdAmber ?? this.thresholdAmber,
      thresholdAmberSoft: thresholdAmberSoft ?? this.thresholdAmberSoft,
      dangerInk: dangerInk ?? this.dangerInk,
      dangerSoft: dangerSoft ?? this.dangerSoft,
      userBubble: userBubble ?? this.userBubble,
      userText: userText ?? this.userText,
      isDark: isDark ?? this.isDark,
    );
  }

  @override
  PsyberColors lerp(ThemeExtension<PsyberColors>? other, double t) {
    if (other is! PsyberColors) return this;
    return PsyberColors(
      mineralCanvas: Color.lerp(mineralCanvas, other.mineralCanvas, t)!,
      letterSurface: Color.lerp(letterSurface, other.letterSurface, t)!,
      celadonWash: Color.lerp(celadonWash, other.celadonWash, t)!,
      slipPaper: Color.lerp(slipPaper, other.slipPaper, t)!,
      codeSurface: Color.lerp(codeSurface, other.codeSurface, t)!,
      inkDeep: Color.lerp(inkDeep, other.inkDeep, t)!,
      inkQuiet: Color.lerp(inkQuiet, other.inkQuiet, t)!,
      inkFaint: Color.lerp(inkFaint, other.inkFaint, t)!,
      hairline: Color.lerp(hairline, other.hairline, t)!,
      hairlineWarm: Color.lerp(hairlineWarm, other.hairlineWarm, t)!,
      accent: Color.lerp(accent, other.accent, t)!,
      onAccent: Color.lerp(onAccent, other.onAccent, t)!,
      accentSoft: Color.lerp(accentSoft, other.accentSoft, t)!,
      accentBorder: Color.lerp(accentBorder, other.accentBorder, t)!,
      statusSuccess: Color.lerp(statusSuccess, other.statusSuccess, t)!,
      statusSuccessSoft: Color.lerp(statusSuccessSoft, other.statusSuccessSoft, t)!,
      thresholdAmber: Color.lerp(thresholdAmber, other.thresholdAmber, t)!,
      thresholdAmberSoft: Color.lerp(thresholdAmberSoft, other.thresholdAmberSoft, t)!,
      dangerInk: Color.lerp(dangerInk, other.dangerInk, t)!,
      dangerSoft: Color.lerp(dangerSoft, other.dangerSoft, t)!,
      userBubble: Color.lerp(userBubble, other.userBubble, t)!,
      userText: Color.lerp(userText, other.userText, t)!,
      isDark: t < 0.5 ? isDark : other.isDark,
    );
  }
}

extension PsyberContextExtension on BuildContext {
  PsyberColors get colors => PsyberTheme.of(this);
}

class PsyberTheme {
  // 兼容老静态常量的 Warm Paper Token
  static const Color mineralCanvas = Color(0xFFF9F9F7);
  static const Color letterSurface = Color(0xFFFFFFFF);
  static const Color celadonWash = Color(0xFFF1F1ED);
  static const Color slipPaper = Color(0xFFFAF6EE);
  static const Color codeSurface = Color(0xFFF4F3EE);

  static const Color inkDeep = Color(0xFF222220);
  static const Color inkQuiet = Color(0xFF686762);
  static const Color inkFaint = Color(0xFF9A9891);

  static const Color hairline = Color(0xFFE5E5DF);
  static const Color hairlineWarm = Color(0xFFE5DFD5);

  // 映射至暖质石墨与微灰无彩色，彻底移除突兀的纯绿大按钮
  static const Color accent = Color(0xFF3C3C38);
  static const Color onAccent = Color(0xFFFFFFFF);
  static const Color accentSoft = Color(0xFFEEEEEA);
  static const Color accentBorder = Color(0xFFD2D2CC);
  static const Color statusSuccess = Color(0xFF55755D);

  static const Color pineAccent = Color(0xFF3C3C38);
  static const Color pineSoft = Color(0xFFEEEEEA);
  static const Color thresholdAmber = Color(0xFFB87503);
  static const Color thresholdAmberSoft = Color(0xFFFAF2E4);

  static const Color dangerInk = Color(0xFFC27A51);
  static const Color dangerSoft = Color(0xFFF9EDE8);
  static const Color userBubble = Color(0xFFEFEEE8);

  static const double readingMaxWidth = 680;
  static const double desktopBreakpoint = 920;

  static const List<FontFeature> tabularFigures = <FontFeature>[
    FontFeature.tabularFigures(),
  ];

  static const TextStyle editorialSerif = TextStyle(
    fontFamilyFallback: ['Songti SC', 'Noto Serif CJK SC', 'STSong', 'Georgia', 'serif'],
  );

  static const TextStyle monoStyle = TextStyle(
    fontFamilyFallback: ['SF Mono', 'Menlo', 'Consolas', 'monospace'],
  );

  static PsyberColors of(BuildContext context) {
    return Theme.of(context).extension<PsyberColors>() ??
        (Theme.of(context).brightness == Brightness.dark
            ? PsyberColors.dark
            : PsyberColors.light);
  }

  static ThemeData fromPalette(PsyberPalette palette) {
    return _buildTheme(PsyberColors.forPalette(palette));
  }

  static ThemeData fromColors(PsyberColors colors) => _buildTheme(colors);

  static ThemeData light() => _buildTheme(PsyberColors.light);

  static ThemeData dark() => _buildTheme(PsyberColors.dark);

  static ThemeData _buildTheme(PsyberColors colors) {
    final brightness = colors.isDark ? Brightness.dark : Brightness.light;
    final scheme = ColorScheme.fromSeed(
      seedColor: colors.accent,
      brightness: brightness,
      primary: colors.accent,
      onPrimary: colors.onAccent,
      surface: colors.mineralCanvas,
      onSurface: colors.inkDeep,
      outline: colors.hairline,
      error: colors.dangerInk,
    );

    final border = OutlineInputBorder(
      borderRadius: BorderRadius.circular(12),
      borderSide: BorderSide(color: colors.hairline),
    );
    final focusedBorder = OutlineInputBorder(
      borderRadius: BorderRadius.circular(12),
      borderSide: BorderSide(color: colors.accent, width: 1.2),
    );

    return ThemeData(
      useMaterial3: true,
      brightness: brightness,
      colorScheme: scheme,
      scaffoldBackgroundColor: colors.mineralCanvas,
      appBarTheme: AppBarTheme(
        backgroundColor: colors.mineralCanvas,
        foregroundColor: colors.inkDeep,
        elevation: 0,
        scrolledUnderElevation: 0,
      ),
      textTheme: TextTheme(
        bodyMedium: TextStyle(color: colors.inkDeep, fontSize: 15, height: 1.58),
        bodySmall: TextStyle(color: colors.inkQuiet, fontSize: 13, height: 1.45),
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: colors.letterSurface,
        border: border,
        enabledBorder: border,
        focusedBorder: focusedBorder,
        labelStyle: TextStyle(color: colors.inkQuiet, fontSize: 13.5),
        hintStyle: TextStyle(color: colors.inkFaint, fontSize: 14),
        contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          backgroundColor: colors.accent,
          foregroundColor: colors.onAccent,
          elevation: 0,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(9)),
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
          textStyle: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13.5),
        ),
      ),
      textButtonTheme: TextButtonThemeData(
        style: TextButton.styleFrom(
          foregroundColor: colors.inkDeep,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
          textStyle: const TextStyle(fontWeight: FontWeight.w500, fontSize: 13),
        ),
      ),
      switchTheme: SwitchThemeData(
        thumbColor: WidgetStateProperty.resolveWith((states) {
          if (states.contains(WidgetState.selected)) {
            return colors.isDark ? colors.onAccent : Colors.white;
          }
          return colors.inkQuiet;
        }),
        trackColor: WidgetStateProperty.resolveWith((states) {
          if (states.contains(WidgetState.selected)) return colors.accent;
          return colors.celadonWash;
        }),
        trackOutlineColor: WidgetStateProperty.resolveWith((states) {
          if (states.contains(WidgetState.selected)) return colors.accent;
          return colors.hairline;
        }),
      ),
      dividerColor: colors.hairline,
      dividerTheme: DividerThemeData(color: colors.hairline, thickness: 1, space: 1),
      dialogTheme: DialogThemeData(
        backgroundColor: colors.letterSurface,
        surfaceTintColor: Colors.transparent,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(16),
          side: BorderSide(color: colors.hairline),
        ),
        titleTextStyle: TextStyle(
          color: colors.inkDeep,
          fontSize: 17,
          fontWeight: FontWeight.w600,
        ),
        contentTextStyle: TextStyle(
          color: colors.inkQuiet,
          fontSize: 14,
          height: 1.5,
        ),
      ),
      bottomSheetTheme: BottomSheetThemeData(
        backgroundColor: colors.letterSurface,
        surfaceTintColor: Colors.transparent,
        shape: RoundedRectangleBorder(
          borderRadius: const BorderRadius.vertical(top: Radius.circular(16)),
          side: BorderSide(color: colors.hairline),
        ),
      ),
      popupMenuTheme: PopupMenuThemeData(
        color: colors.letterSurface,
        surfaceTintColor: Colors.transparent,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(12),
          side: BorderSide(color: colors.hairline),
        ),
        textStyle: TextStyle(color: colors.inkDeep, fontSize: 13.5),
      ),
      listTileTheme: ListTileThemeData(
        textColor: colors.inkDeep,
        iconColor: colors.inkQuiet,
      ),
      textSelectionTheme: TextSelectionThemeData(
        cursorColor: colors.accent,
        selectionColor: colors.accentSoft,
        selectionHandleColor: colors.accent,
      ),
      extensions: <ThemeExtension<dynamic>>[colors],
    );
  }
}
