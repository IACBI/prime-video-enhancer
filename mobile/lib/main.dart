import 'dart:collection';
import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';

import 'web_rules.dart';

/// Set at build time (`--dart-define=PVSC_WEBVIEW_DEBUG=true`) to expose the
/// WebView to `chrome://inspect`. Off by default: it makes the page contents of
/// a signed-in Prime Video session readable by any app-debuggable tooling.
const bool _webViewDebug =
    bool.fromEnvironment('PVSC_WEBVIEW_DEBUG', defaultValue: false);

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  if (_webViewDebug) {
    InAppWebViewController.setWebContentsDebuggingEnabled(true);
  }
  runApp(const PrimeVideoEnhancerApp());
}

/// The panel's default theme (`amber` in speed-control.js), for the few things
/// the app draws itself.
const Color _surface = Color(0xFF26221E);
const Color _onSurface = Color(0xFFECE7DF);
const Color _accent = Color(0xFFF2C14E);

/// Sent with the stand-in ad and telemetry replies. They go to another host than
/// the page, which could otherwise not read them and would see a network error.
const Map<String, String> _readableByAnyPage = {
  'Access-Control-Allow-Origin': '*',
};

class PrimeVideoEnhancerApp extends StatelessWidget {
  const PrimeVideoEnhancerApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Prime Video Enhancer',
      debugShowCheckedModeBanner: false,
      theme: ThemeData.dark().copyWith(
        scaffoldBackgroundColor: Colors.black,
        colorScheme: const ColorScheme.dark(primary: _accent),
        snackBarTheme: SnackBarThemeData(
          backgroundColor: _surface,
          contentTextStyle: const TextStyle(color: _onSurface, fontSize: 15),
          behavior: SnackBarBehavior.floating,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
        ),
      ),
      home: const PrimeVideoWebScreen(),
    );
  }
}

class PrimeVideoWebScreen extends StatefulWidget {
  const PrimeVideoWebScreen({super.key});

  @override
  State<PrimeVideoWebScreen> createState() => _PrimeVideoWebScreenState();
}

class _PrimeVideoWebScreenState extends State<PrimeVideoWebScreen> {
  String? _injectedJsCode;
  String _scriptVersion = '';
  String? _userAgent;
  InAppWebViewController? _controller;
  bool _isLoading = true;
  double _loadingProgress = 0;
  bool _isFullscreen = false;

  @override
  void initState() {
    super.initState();
    GestureBinding.instance.pointerRouter.addGlobalRoute(_onPointerEvent);
    _loadJsAsset();
  }

  @override
  void dispose() {
    GestureBinding.instance.pointerRouter.removeGlobalRoute(_onPointerEvent);
    SystemChrome.setPreferredOrientations(DeviceOrientation.values);
    SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
    super.dispose();
  }

  /// Android only: iOS keeps WKWebView's own Safari agent. The old pinned string
  /// was sent on iOS too, where claiming Android Chrome points Prime Video at
  /// Widevine, which WKWebView does not have.
  static Future<String?> _resolveUserAgent() async {
    if (defaultTargetPlatform != TargetPlatform.android) return null;
    try {
      return browserUserAgent(await InAppWebViewController.getDefaultUserAgent());
    } catch (e) {
      debugPrint('[PVSC-Mobile] Could not read the WebView user agent: $e');
      return null;
    }
  }

  Future<void> _loadJsAsset() async {
    final userAgent = _resolveUserAgent();
    String? js;
    try {
      js = await rootBundle.loadString('assets/speed-control.js');
    } catch (e) {
      debugPrint('[PVSC-Mobile] Error loading speed-control.js asset: $e');
    }
    _userAgent = await userAgent;
    if (!mounted) return;
    // Read the version out of the script rather than repeating it here. It is
    // already duplicated across the csproj, the pubspec and the test suite, and
    // one more hand-maintained copy is one more thing to drift.
    final version = js == null
        ? null
        : RegExp(r'const VERSION = "([^"]+)"').firstMatch(js)?.group(1);
    // The WebView is not built until this completes, because
    // `initialUserScripts` is only read once, when the platform view is
    // created. Building it earlier would permanently lose the
    // AT_DOCUMENT_START injection.
    _update(() {
      _injectedJsCode = js ?? '';
      _scriptVersion = version ?? '';
    });
  }

  /// Re-runs the userscript unless the current version is already live on the
  /// document. The script itself is idempotent — it compares versions and either
  /// bails or tears the old copy down — but the guard here avoids shipping 90KB
  /// of source across the bridge on every SPA navigation.
  ///
  /// Checks the version, not just `installed`: the desktop host has always done
  /// so, and matching it means a stale copy left over from a cached document is
  /// replaced rather than kept forever.
  Future<void> _ensureScriptInstalled(InAppWebViewController controller) async {
    if (_injectedJsCode == null || _injectedJsCode!.isEmpty) return;
    try {
      // Probe first: the guard in the payload below only runs after the whole
      // source has already crossed the bridge.
      final live = await controller.evaluateJavascript(
        source:
            "window.__primeVideoSpeedControl?.version === '$_scriptVersion'",
      );
      if (live == true || live == 'true') return;
      // Still guarded: onLoadStop and onUpdateVisitedHistory can race here.
      await controller.evaluateJavascript(
        source:
            "if (window.__primeVideoSpeedControl?.version !== '$_scriptVersion') { $_injectedJsCode }",
      );
    } catch (_) {}
  }

  /// Whether the previous back press was already spent closing the enhancer
  /// menu. Reset whenever a back press does anything else, on navigation, and
  /// on a real touch — reopening the menu takes one, and a page cannot forge
  /// it, so the next back press closes the menu again as expected.
  bool _lastBackClosedMenu = false;

  /// setState for platform callbacks, which can arrive after the screen is gone.
  void _update(VoidCallback change) {
    if (mounted) setState(change);
  }

  /// Whether Back has already asked the page to leave this fullscreen. Asked once
  /// only, for the same reason: the page may not comply.
  bool _askedToLeaveFullscreen = false;

  void _onPointerEvent(PointerEvent event) {
    if (event is PointerDownEvent) _lastBackClosedMenu = false;
  }

  /// Android back: close the enhancer menu, then leave fullscreen, then walk the
  /// WebView history, and only leave the app when none of them applies.
  ///
  /// The menu verdict comes from `window.__primeVideoSpeedControl`, a plain
  /// page-world global with no isolation available on this plugin's Android
  /// path, so the displayed page can forge it: a hostile page that answers
  /// "I closed my menu" to every press would swallow the back button forever
  /// and leave no way out of it inside a WebView that has no address bar.
  /// Honouring the verdict at most once per real touch keeps the real
  /// behaviour (first press closes the menu, second navigates) while capping
  /// the damage a forged one can do at a single ignored press.
  Future<void> _handleBack() async {
    final controller = _controller;
    if (controller != null) {
      // A page mid-navigation can make these throw; Back must still do something.
      try {
        final closed = await controller.evaluateJavascript(
          source: 'window.__primeVideoSpeedControl?.closeMenu?.() === true',
        );
        if ((closed == true || closed == 'true') && !_lastBackClosedMenu) {
          _lastBackClosedMenu = true;
          return;
        }
      } catch (_) {}
      _lastBackClosedMenu = false;

      if (_isFullscreen && !_askedToLeaveFullscreen) {
        _askedToLeaveFullscreen = true;
        try {
          await controller.evaluateJavascript(
              source: 'document.exitFullscreen?.()');
          return;
        } catch (_) {}
      }

      try {
        if (await controller.canGoBack()) {
          await controller.goBack();
          return;
        }
      } catch (_) {}
    }

    // This screen is the root route, so Navigator.pop would be a no-op.
    await SystemNavigator.pop();
  }

  /// Says which link was refused. Only its host, on screen and in the log: the
  /// rest of the address can carry sign-in tokens.
  void _reportBlockedLink(WebUri url) {
    final target = url.host.isEmpty ? url.scheme : url.host;
    debugPrint('[PVSC-Mobile] Blocked navigation to $target');
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(
        content: Text(blockedLinkMessage(target,
            WidgetsBinding.instance.platformDispatcher.locale.languageCode)),
        duration: const Duration(seconds: 3),
      ));
  }

  @override
  Widget build(BuildContext context) {
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, result) {
        if (!didPop) _handleBack();
      },
      child: Scaffold(
        backgroundColor: Colors.black,
        body: SafeArea(
          top: !_isFullscreen,
          bottom: !_isFullscreen,
          child: _injectedJsCode == null
              ? const Center(
                  child: CircularProgressIndicator(color: _accent),
                )
              : Stack(
                  children: [
                    InAppWebView(
                      initialUrlRequest: URLRequest(
                        url: WebUri('https://www.primevideo.com'),
                      ),
                      initialUserScripts: _injectedJsCode!.isEmpty
                          ? null
                          : UnmodifiableListView([
                              UserScript(
                                source: _injectedJsCode!,
                                injectionTime:
                                    UserScriptInjectionTime.AT_DOCUMENT_START,
                              ),
                            ]),
                      initialSettings: InAppWebViewSettings(
                        mediaPlaybackRequiresUserGesture: false,
                        allowsInlineMediaPlayback: true,
                        useShouldInterceptRequest: true,
                        useShouldOverrideUrlLoading: true,
                        javaScriptEnabled: true,
                        domStorageEnabled: true,
                        databaseEnabled: true,
                        cacheEnabled: true,
                        clearCache: false,
                        thirdPartyCookiesEnabled: true,
                        hardwareAcceleration: true,
                        supportZoom: false,
                        builtInZoomControls: false,
                        // Compatibility rather than NEVER_ALLOW: a single http
                        // subresource anywhere in Amazon's stack would
                        // otherwise be hard-blocked on a site we don't control.
                        mixedContentMode:
                            MixedContentMode.MIXED_CONTENT_COMPATIBILITY_MODE,
                        allowFileAccessFromFileURLs: false,
                        allowUniversalAccessFromFileURLs: false,
                        supportMultipleWindows: false,
                        userAgent: _userAgent,
                      ),
                      onWebViewCreated: (controller) {
                        _controller = controller;
                      },
                      // Prime Video is Widevine-protected. Without granting
                      // PROTECTED_MEDIA_ID the EME layer cannot generate a
                      // licence request and every title fails with
                      // "Video Unavailable".
                      //
                      // Only that, though. This used to grant `request.resources`
                      // wholesale, which meant any page reachable in the WebView
                      // could take the camera, the microphone or location without
                      // a prompt — the comment above justified the DRM case, but
                      // the code never looked at what was being asked for. And only
                      // to Amazon and Prime Video: the origin is checked too, so a
                      // frame from anywhere else cannot ask for the device's DRM id.
                      onPermissionRequest: (controller, request) async {
                        final granted = mayUseProtectedMedia(
                                request.origin.uriValue)
                            ? request.resources
                                .where((resource) =>
                                    resource ==
                                    PermissionResourceType.PROTECTED_MEDIA_ID)
                                .toList()
                            : <PermissionResourceType>[];
                        if (granted.isEmpty) {
                          return PermissionResponse(
                            resources: request.resources,
                            action: PermissionResponseAction.DENY,
                          );
                        }
                        return PermissionResponse(
                          resources: granted,
                          action: PermissionResponseAction.GRANT,
                        );
                      },
                      // debugPrint is not stripped from release builds, so
                      // without the gate every console line from a signed-in
                      // Prime Video page lands in logcat.
                      onConsoleMessage: kDebugMode || _webViewDebug
                          ? (controller, message) {
                              debugPrint('[PVSC-Console] ${message.message}');
                            }
                          : null,
                      onLoadStart: (controller, url) {
                        _update(() {
                          _isLoading = true;
                        });
                      },
                      onProgressChanged: (controller, progress) {
                        final value = progress / 100.0;
                        // Rebuilding on every tick is wasted work on a
                        // low-end device; the bar only needs coarse steps.
                        if ((value - _loadingProgress).abs() < 0.05 &&
                            value < 1.0) {
                          return;
                        }
                        _update(() {
                          _loadingProgress = value;
                        });
                      },
                      onLoadStop: (controller, url) async {
                        _update(() {
                          _isLoading = false;
                        });
                        _lastBackClosedMenu = false;
                        await _ensureScriptInstalled(controller);
                      },
                      // Prime Video is a client-side router, so onLoadStop does
                      // not fire when the user moves from the storefront into a
                      // title or the player. Without this the panel is missing
                      // on exactly the pages it exists for.
                      // _lastBackClosedMenu stays as it is: a page can cause
                      // this event itself, and so forge its way past the limit.
                      onUpdateVisitedHistory: (controller, url, isReload) {
                        _ensureScriptInstalled(controller);
                      },
                      onReceivedError: (controller, request, error) {
                        // Nullable: not every platform reports it, and a
                        // force-unwrap would throw inside the callback.
                        if (request.isForMainFrame == false) return;
                        debugPrint('[PVSC-Mobile] Load error: ${error.description}');
                        // Otherwise the progress bar hangs at partial forever.
                        _update(() {
                          _isLoading = false;
                        });
                      },
                      shouldInterceptRequest: (controller, request) async {
                        // Android does not ask shouldOverrideUrlLoading about a
                        // form sent with POST, so the same rule is applied to the
                        // document request itself.
                        if (request.isForMainFrame == true) {
                          // The page itself is never an ad, whatever its path
                          // says: Amazon has real pages under /interstitial.
                          if (isAllowedNavigation(request.url.uriValue)) {
                            return null;
                          }
                          _reportBlockedLink(request.url);
                          return WebResourceResponse(
                            contentType: 'text/plain',
                            contentEncoding: 'utf-8',
                            data: Uint8List(0),
                            // The WebView stays on the page it is showing for
                            // a 204; an error status replaces it.
                            statusCode: 204,
                            reasonPhrase: 'No Content',
                          );
                        }
                        final host = request.url.host.toLowerCase();
                        final path = request.url.path.toLowerCase();
                        if (isAdRequest(host, path)) {
                          return WebResourceResponse(
                            contentType: 'application/xml',
                            contentEncoding: 'utf-8',
                            data: Uint8List.fromList(
                              utf8.encode('<VAST version="3.0"></VAST>'),
                            ),
                            statusCode: 200,
                            reasonPhrase: 'OK',
                            headers: _readableByAnyPage,
                          );
                        }
                        if (isTelemetryRequest(host, path)) {
                          // An empty 204 rather than the VAST body: a caller
                          // expecting JSON would throw on XML, and a fake
                          // success is harder for Amazon's player to recover
                          // from than a plain empty response.
                          return WebResourceResponse(
                            contentType: 'text/plain',
                            contentEncoding: 'utf-8',
                            data: Uint8List(0),
                            statusCode: 204,
                            reasonPhrase: 'No Content',
                            headers: _readableByAnyPage,
                          );
                        }
                        return null;
                      },
                      // The app has no address bar, so a page from anywhere but
                      // Amazon and Prime Video would look exactly like Prime Video
                      // while holding the controller and the DRM permission. Say
                      // so instead of failing silently: a sign-in that redirects
                      // somewhere unexpected is otherwise a dead end.
                      shouldOverrideUrlLoading: (controller, action) async {
                        final url = action.request.url;
                        if (url == null) return NavigationActionPolicy.CANCEL;
                        if (isAllowedNavigation(url.uriValue)) {
                          return NavigationActionPolicy.ALLOW;
                        }
                        final upgraded = httpsUpgradeOf(url.uriValue);
                        if (upgraded != null) {
                          // Only the page itself is reloaded over https; a
                          // plain-http frame inside one is simply refused.
                          // Loaded once this navigation has been cancelled,
                          // not from inside the decision about it.
                          if (action.isForMainFrame) {
                            Future(() => controller.loadUrl(
                                  urlRequest:
                                      URLRequest(url: WebUri.uri(upgraded)),
                                ));
                          }
                          return NavigationActionPolicy.CANCEL;
                        }
                        if (action.isForMainFrame) _reportBlockedLink(url);
                        return NavigationActionPolicy.CANCEL;
                      },
                      onEnterFullscreen: (controller) {
                        _askedToLeaveFullscreen = false;
                        _update(() => _isFullscreen = true);
                        SystemChrome.setEnabledSystemUIMode(
                            SystemUiMode.immersiveSticky);
                        SystemChrome.setPreferredOrientations([
                          DeviceOrientation.landscapeLeft,
                          DeviceOrientation.landscapeRight,
                        ]);
                      },
                      onExitFullscreen: (controller) {
                        _update(() => _isFullscreen = false);
                        SystemChrome.setEnabledSystemUIMode(
                            SystemUiMode.edgeToEdge);
                        SystemChrome.setPreferredOrientations(
                            DeviceOrientation.values);
                      },
                    ),
                    if (_isLoading && _loadingProgress < 1.0)
                      Positioned(
                        top: 0,
                        left: 0,
                        right: 0,
                        child: LinearProgressIndicator(
                          value: _loadingProgress,
                          backgroundColor: Colors.transparent,
                          color: _accent,
                          minHeight: 3,
                        ),
                      ),
                  ],
                ),
        ),
      ),
    );
  }
}
