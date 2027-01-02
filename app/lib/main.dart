import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import 'core/diagnostics/client_diagnostics_buffer.dart';
import 'core/diagnostics/client_diagnostics_store.dart';
import 'core/media/image_picker.dart';
import 'core/media/voice_bridge.dart';
import 'core/models/models.dart';
import 'core/network/api_client.dart';
import 'core/state/app_controller.dart';
import 'core/storage/session_storage.dart';
import 'features/genesis/genesis_page.dart';
import 'features/pairing/pairing_page.dart';
import 'features/shell/room_shell.dart';
import 'features/shell/root_overlay_host.dart';
import 'shared/theme.dart';

/// 网易云图床（*.music.126.net）会拦截 Flutter 默认 `User-Agent: Dart/... (dart:io)` 并返 403，
/// 且 `NetworkImage` 内部使用 `headers.add()` 无法覆盖默认 UA，只能在 `HttpClient` 层替换。
class PsyberHttpOverrides extends HttpOverrides {
  @override
  HttpClient createHttpClient(SecurityContext? context) {
    final client = super.createHttpClient(context);
    client.userAgent = 'Psyber/1.0';
    return client;
  }
}

void main() async {
  WidgetsFlutterBinding.ensureInitialized();
  HttpOverrides.global = PsyberHttpOverrides();
  final diagnosticsBuffer = ClientDiagnosticsBuffer(
    store: createDefaultClientDiagnosticsStore(),
  );
  unawaited(diagnosticsBuffer.init());

  final prevFlutterOnError = FlutterError.onError;
  FlutterError.onError = (FlutterErrorDetails details) {
    diagnosticsBuffer.record(
      level: 'error',
      category: 'app',
      event: 'flutter.error',
      msg: '界面渲染异常（${details.exception.runtimeType}）',
      stack: details.stack?.toString(),
      meta: <String, dynamic>{
        if (details.library != null && details.library!.isNotEmpty)
          'library': details.library!,
      },
    );
    if (prevFlutterOnError != null) {
      prevFlutterOnError(details);
    } else {
      FlutterError.presentError(details);
    }
  };

  final prevPlatformOnError = PlatformDispatcher.instance.onError;
  PlatformDispatcher.instance.onError = (Object error, StackTrace stack) {
    diagnosticsBuffer.record(
      level: 'error',
      category: 'app',
      event: 'platform.uncaught_error',
      msg: '未捕获运行时异常（${error.runtimeType}）',
      stack: stack.toString(),
    );
    if (prevPlatformOnError != null) {
      return prevPlatformOnError(error, stack);
    }
    return false;
  };

  final controller = AppController(
    api: HttpPsyberApiClient(diagnosticsBuffer: diagnosticsBuffer),
    storage: FileSessionStorage(),
    diagnosticsBuffer: diagnosticsBuffer,
  );
  try {
    await controller.initialize();
  } catch (e, st) {
    diagnosticsBuffer.record(
      level: 'error',
      category: 'app',
      event: 'app.init_failed',
      msg: '客户端初始化失败（${e.runtimeType}）',
      stack: st.toString(),
    );
    debugPrint('AppController initialize failed: $e\n$st');
  }
  runApp(PsyberApp(controller: controller));
}

class PsyberApp extends StatefulWidget {
  const PsyberApp({
    super.key,
    required this.controller,
    this.imagePicker,
    this.voiceBridge,
  });

  final AppController controller;
  final ImageFilePicker? imagePicker;
  final VoiceBridge? voiceBridge;

  @override
  State<PsyberApp> createState() => _PsyberAppState();
}

class _PsyberAppState extends State<PsyberApp> {
  final GlobalKey<NavigatorState> _navigatorKey = GlobalKey<NavigatorState>();
  final PsyberRootNavigatorObserver _navigatorObserver =
      PsyberRootNavigatorObserver();

  @override
  void dispose() {
    _navigatorObserver.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    return ValueListenableBuilder<ThemeMode>(
      valueListenable: controller.themeModeNotifier,
      builder: (context, themeMode, _) {
        return ValueListenableBuilder<PsyberPalette>(
          valueListenable: controller.lightPaletteNotifier,
          builder: (context, lightPalette, _) {
            return ValueListenableBuilder<PsyberPalette>(
              valueListenable: controller.darkPaletteNotifier,
              builder: (context, darkPalette, _) {
                return MaterialApp(
                  navigatorKey: _navigatorKey,
                  navigatorObservers: <NavigatorObserver>[_navigatorObserver],
                  title: 'Psyber',
                  debugShowCheckedModeBanner: false,
                  theme: PsyberTheme.fromPalette(lightPalette),
                  darkTheme: PsyberTheme.fromPalette(darkPalette),
                  themeMode: themeMode,
                  builder: (context, child) {
                    if (child == null) return const SizedBox.shrink();
                    return PsyberRootOverlayHost(
                      controller: controller,
                      navigatorKey: _navigatorKey,
                      modalOverlayCountListenable:
                          _navigatorObserver.modalRouteCountNotifier,
                      child: child,
                    );
                  },
                  home: ValueListenableBuilder<ConnectionProfile?>(
                    valueListenable: controller.profileNotifier,
                    builder: (context, profile, _) {
                      if (profile == null) {
                        return PairingPage(controller: controller);
                      }
                      return ValueListenableBuilder<GenesisStatus?>(
                        valueListenable: controller.genesisNotifier,
                        builder: (context, genesis, _) {
                          if (genesis != null && !genesis.initialized) {
                            return GenesisPage(controller: controller);
                          }
                          return RoomShell(
                            controller: controller,
                            imagePicker: widget.imagePicker,
                            voiceBridge: widget.voiceBridge,
                          );
                        },
                      );
                    },
                  ),
                );
              },
            );
          },
        );
      },
    );
  }
}
