import 'dart:async';
import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/models/models.dart';
import 'package:mobile/core/network/api_client.dart';
import 'package:mobile/core/providers.dart';
import 'package:mobile/core/storage/local_storage.dart';
import 'package:mobile/features/dashboard/presentation/dashboard_screen.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _StubAdapter implements HttpClientAdapter {
  final FutureOr<ResponseBody> Function(RequestOptions options) handler;
  _StubAdapter(this.handler);

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<List<int>>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    return handler(options);
  }

  @override
  void close({bool force = false}) {}
}

ResponseBody _jsonBody(Map<String, dynamic> payload, {int statusCode = 200}) {
  return ResponseBody.fromString(
    jsonEncode(payload),
    statusCode,
    headers: {
      Headers.contentTypeHeader: [Headers.jsonContentType],
    },
  );
}

/// Routers notifier whose polling cycle is a fast, network-free no-op so the widget
/// test measures the Dashboard tick ENGINE (start/pause/resume/dispose), not sockets.
class _QuietRoutersNotifier extends RoutersNotifier {
  int pollCalls = 0;

  @override
  Future<List<RouterDeviceModel>> build() async => [
        RouterDeviceModel(
          id: 'dev-life-1',
          name: 'RB750Gr3',
          host: '192.168.88.1',
          username: 'admin',
          apiPort: 8728,
          restPort: 80,
          rosVersion: 'V7',
          isOnline: true,
          status: 'ONLINE',
          cpuLoad: 10,
        ),
      ];

  @override
  Future<RouterDeviceModel?> pollRouterTelemetry(String deviceId) async {
    pollCalls++;
    return null;
  }

  @override
  Future<void> refresh() async {}
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  testWidgets(
      'Dashboard live polling: ticks run, pause stops the timer, resume restarts it, dispose cancels it',
      (tester) async {
    SharedPreferences.setMockInitialValues({});
    final storage = await LocalStorage.init();
    final apiClient = ApiClient(localStorage: storage);
    apiClient.dio.httpClientAdapter = _StubAdapter((options) {
      return _jsonBody({'success': true, 'data': []});
    });
    final routers = _QuietRoutersNotifier();

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          localStorageProvider.overrideWithValue(storage),
          apiClientProvider.overrideWithValue(apiClient),
          routersProvider.overrideWith(() => routers),
        ],
        child: const MaterialApp(
          home: Directionality(
            textDirection: TextDirection.rtl,
            child: DashboardScreen(),
          ),
        ),
      ),
    );

    // Flush microtasks (provider build + initial tick), then advance past the first
    // scheduled 1000ms tick so at least one real polling cycle has run.
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 1100));
    expect(routers.pollCalls, greaterThanOrEqualTo(1));

    final dynamic state = tester.state(find.byType(DashboardScreen));
    final DashboardPollTicker ticker = state.livePollTicker;
    expect(ticker.isRunning, isTrue);
    expect(ticker.isBusy, isFalse);

    // --- Pause: periodic timer must stop (no silent ticks while backgrounded) ---
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    await tester.pump();
    expect(ticker.isRunning, isFalse);
    final pausedAtCalls = routers.pollCalls;
    await tester.pump(const Duration(milliseconds: 2500));
    expect(routers.pollCalls, pausedAtCalls); // zero ticks while paused

    // --- Resume: polling restarts ---
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump();
    expect(ticker.isRunning, isTrue);
    await tester.pump(const Duration(milliseconds: 1100));
    expect(routers.pollCalls, greaterThan(pausedAtCalls)); // ticks resumed

    // --- Dispose: timers cancelled (no pending-timer leaks) ---
    final executedBeforeDispose = ticker.executedTicks;
    expect(executedBeforeDispose, greaterThan(0));
    await tester.pumpWidget(const SizedBox());
    await tester.pump();
    expect(ticker.isRunning, isFalse);
    expect(ticker.isBusy, isFalse);
    expect(ticker.hasDeferredTick, isFalse);
  });
}
