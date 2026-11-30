import 'dart:async';
import 'dart:io' show Platform, Process;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:phosphoricons_flutter/phosphoricons_flutter.dart';

import '../../core/models/models.dart';
import '../../core/network/api_client.dart';
import '../../core/state/app_controller.dart';
import '../../shared/theme.dart';

bool supportsOfficialOAuth(String kind) => kind == 'openai' || kind == 'openrouter';

Future<bool> openExternalAuthUrl(String url) async {
  if (kIsWeb) return false;
  final uri = Uri.tryParse(url);
  if (uri == null || (uri.scheme != 'https' && uri.scheme != 'http')) return false;
  try {
    if (Platform.environment.containsKey('FLUTTER_TEST')) return false;
    if (Platform.isMacOS) {
      final res = await Process.run('open', [uri.toString()]);
      return res.exitCode == 0;
    }
    if (Platform.isLinux) {
      final res = await Process.run('xdg-open', [uri.toString()]);
      return res.exitCode == 0;
    }
  } catch (_) {
    // 忽略平台拉起失败，回退至用户手动复制链接
  }
  return false;
}

/// 官方合规 OAuth 授权弹窗（仅支持 OpenAI Sign in with ChatGPT 与 OpenRouter PKCE）。
class OAuthLoginDialog extends StatefulWidget {
  const OAuthLoginDialog({
    super.key,
    required this.controller,
    required this.kind,
    this.providerId,
  });

  final AppController controller;
  final String kind;
  final String? providerId;

  @override
  State<OAuthLoginDialog> createState() => _OAuthLoginDialogState();
}

class _OAuthLoginDialogState extends State<OAuthLoginDialog> {
  final _manualCtrl = TextEditingController();
  OAuthSessionView? _session;
  Timer? _pollTimer;
  bool _starting = true;
  bool _openedBrowser = false;
  bool _manualExpanded = false;
  bool _submittingManual = false;
  bool _copied = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_start());
  }

  @override
  void dispose() {
    _pollTimer?.cancel();
    final active = _session;
    if (active != null && !active.isTerminal) {
      unawaited(widget.controller.cancelLlmOAuthSession(active.sessionId));
    }
    _manualCtrl.dispose();
    super.dispose();
  }

  Future<void> _start() async {
    setState(() {
      _starting = true;
      _error = null;
    });
    try {
      final session = await widget.controller.startLlmOAuth(
        kind: widget.kind,
        providerId: widget.providerId,
      );
      if (!mounted) return;
      if (session == null) {
        setState(() {
          _starting = false;
          _error = '当前未连接到服务端';
        });
        return;
      }
      setState(() {
        _session = session;
        _starting = false;
        _error = session.status == 'failed' ? (session.error ?? '授权失败') : null;
      });
      await _maybeOpenBrowser(session.authUrl);
      if (session.isSucceeded) {
        await _finishSuccess(session.providerId);
        return;
      }
      if (!session.isTerminal) {
        _startPolling(session.sessionId);
      }
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _starting = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _starting = false;
        _error = '发起官方授权失败，请检查网络连接';
      });
    }
  }

  Future<void> _maybeOpenBrowser(String? url) async {
    if (_openedBrowser || url == null || url.isEmpty) return;
    _openedBrowser = true;
    await openExternalAuthUrl(url);
  }

  void _startPolling(String sessionId) {
    _pollTimer?.cancel();
    _pollTimer = Timer.periodic(const Duration(seconds: 1), (_) async {
      if (!mounted) return;
      try {
        final next = await widget.controller.getLlmOAuthSession(sessionId);
        if (!mounted || next == null) return;
        setState(() {
          _session = next;
          if (next.status == 'failed') {
            _error = next.error ?? '官方账号授权失败';
          }
        });
        await _maybeOpenBrowser(next.authUrl);
        if (next.isSucceeded) {
          _pollTimer?.cancel();
          await _finishSuccess(next.providerId);
        } else if (next.isTerminal) {
          _pollTimer?.cancel();
        }
      } catch (_) {
        // 轮询瞬时网络抖动时保持重试
      }
    });
  }

  Future<void> _finishSuccess(String providerId) async {
    await widget.controller.loadSettings();
    if (mounted) {
      Navigator.of(context).pop(providerId);
    }
  }

  Future<void> _submitManual() async {
    final session = _session;
    final input = _manualCtrl.text.trim();
    if (session == null || input.isEmpty || _submittingManual) return;
    setState(() {
      _submittingManual = true;
      _error = null;
    });
    try {
      await widget.controller.submitLlmOAuthInput(
        sessionId: session.sessionId,
        input: input,
      );
      if (!mounted) return;
      _manualCtrl.clear();
      setState(() => _submittingManual = false);
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _submittingManual = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _submittingManual = false;
        _error = '提交回调链接失败，请确认内容完整';
      });
    }
  }

  Future<void> _copyAuthUrl(String url) async {
    await Clipboard.setData(ClipboardData(text: url));
    if (!mounted) return;
    setState(() => _copied = true);
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final session = _session;
    final authUrl = session?.authUrl;
    final isOpenAi = widget.kind == 'openai';
    final title = isOpenAi ? '使用 ChatGPT 账号登录' : '使用 OpenRouter 账号登录';
    final subtitle = isOpenAi
        ? '通过 OpenAI 官方 Sign in with ChatGPT 授权接入，令牌保存在服务端 0600 凭证文件中并自动续期。'
        : '通过 OpenRouter 官方 OAuth PKCE 授权，一键生成并安全保存专属 API Key。';
    final statusText = _starting
        ? '正在准备官方授权链接…'
        : switch (session?.status) {
            'starting' => '正在准备官方授权链接…',
            'awaiting_auth' => session?.progressMessage ?? '等待你在浏览器中完成授权…',
            'exchanging' => session?.progressMessage ?? '正在交换授权令牌…',
            'succeeded' => '授权成功，正在刷新配置…',
            'cancelled' => '已取消授权',
            'failed' => _error ?? session?.error ?? '授权失败',
            _ => _error ?? '等待授权…',
          };

    return Dialog(
      key: const Key('oauth_login_dialog'),
      backgroundColor: colors.letterSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.hairline),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 430),
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(title, style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: colors.inkDeep)),
              const SizedBox(height: 6),
              Text(subtitle, style: TextStyle(fontSize: 12, color: colors.inkQuiet, height: 1.45)),
              const SizedBox(height: 14),
              Container(
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: colors.mineralCanvas,
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: colors.hairline),
                ),
                child: Row(
                  children: [
                    if (_starting || (session != null && !session.isTerminal))
                      const SizedBox(
                        width: 15,
                        height: 15,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    else if (session?.isSucceeded == true)
                      Icon(PhosphorIconsLight.checkCircle, size: 17, color: colors.statusSuccess)
                    else
                      Icon(PhosphorIconsLight.warningCircle, size: 17, color: colors.dangerInk),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text(
                        statusText,
                        style: TextStyle(
                          fontSize: 12.5,
                          color: session?.status == 'failed' || _error != null
                              ? colors.dangerInk
                              : colors.inkDeep,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              if (authUrl != null && authUrl.isNotEmpty && session?.isTerminal != true) ...[
                const SizedBox(height: 12),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    FilledButton.icon(
                      key: const Key('oauth_open_browser_button'),
                      onPressed: () => unawaited(openExternalAuthUrl(authUrl)),
                      icon: const Icon(PhosphorIconsLight.arrowSquareOut, size: 15),
                      label: const Text('打开浏览器授权', style: TextStyle(fontSize: 12.5)),
                    ),
                    OutlinedButton.icon(
                      key: const Key('oauth_copy_url_button'),
                      onPressed: () => unawaited(_copyAuthUrl(authUrl)),
                      icon: const Icon(PhosphorIconsLight.copy, size: 15),
                      label: Text(_copied ? '已复制链接' : '复制授权链接', style: const TextStyle(fontSize: 12.5)),
                    ),
                  ],
                ),
                if (session?.needsManualCode == true || _manualExpanded) ...[
                  const SizedBox(height: 12),
                  Text(
                    '如服务端部署在远程主机导致无法自动回调，请将浏览器跳转后的完整回调链接粘贴到下方：',
                    style: TextStyle(fontSize: 11.5, color: colors.inkQuiet),
                  ),
                  const SizedBox(height: 6),
                  Row(
                    children: [
                      Expanded(
                        child: TextField(
                          key: const Key('oauth_manual_code_field'),
                          controller: _manualCtrl,
                          style: PsyberTheme.monoStyle.copyWith(fontSize: 12),
                          decoration: const InputDecoration(
                            hintText: '粘贴浏览器跳转后的回调链接',
                            isDense: true,
                          ),
                          onSubmitted: (_) => unawaited(_submitManual()),
                        ),
                      ),
                      const SizedBox(width: 8),
                      FilledButton(
                        key: const Key('oauth_manual_submit_button'),
                        onPressed: _submittingManual ? null : () => unawaited(_submitManual()),
                        child: Text(_submittingManual ? '提交中…' : '提交', style: const TextStyle(fontSize: 12)),
                      ),
                    ],
                  ),
                ] else ...[
                  const SizedBox(height: 8),
                  Align(
                    alignment: Alignment.centerLeft,
                    child: TextButton(
                      key: const Key('oauth_toggle_manual_button'),
                      style: TextButton.styleFrom(
                        padding: EdgeInsets.zero,
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                      onPressed: () => setState(() => _manualExpanded = true),
                      child: const Text('无法自动回调？手动粘贴回调链接', style: TextStyle(fontSize: 11.5)),
                    ),
                  ),
                ],
              ],
              if (_error != null && session?.status != 'failed') ...[
                const SizedBox(height: 8),
                Text(_error!, style: TextStyle(fontSize: 12, color: colors.dangerInk)),
              ],
              const SizedBox(height: 14),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  if (session?.status == 'failed' || _error != null)
                    TextButton(
                      onPressed: _starting ? null : () => unawaited(_start()),
                      child: const Text('重试'),
                    ),
                  const SizedBox(width: 8),
                  TextButton(
                    key: const Key('oauth_cancel_button'),
                    onPressed: () => Navigator.of(context).pop(),
                    child: const Text('取消'),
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
