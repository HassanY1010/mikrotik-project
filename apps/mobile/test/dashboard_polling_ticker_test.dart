import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/features/dashboard/presentation/dashboard_screen.dart';

/// Unit tests for [DashboardPollTicker] — the engine that serializes the Dashboard's
/// fast CPU polling cycles. Covers the diagnosed root cause: a cycle longer than the
/// interval must NOT silently skip the next reading, must defer exactly ONE follow-up
/// (no unbounded queue), never run two cycles concurrently, and must clean up its
/// periodic timer on stop/dispose.
void main() {
  group('DashboardPollTicker', () {
    test(
        'T1. Cycle longer than the interval defers exactly ONE follow-up tick '
        '(no silent skip, no concurrent cycles, no queue)', () async {
      var runs = 0;
      var inFlight = 0;
      var maxInFlight = 0;
      final gate = Completer<void>();
      final ticker = DashboardPollTicker(
        onTick: () async {
          runs++;
          inFlight++;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          if (runs == 1) await gate.future; // first cycle overruns the cadence
          inFlight--;
        },
        interval: const Duration(milliseconds: 40),
      );
      ticker.start();

      final first = ticker.tick(); // cycle #1 starts and stays in flight
      // Simulate scheduled ticks arriving while cycle #1 is still running:
      final overlapping1 = ticker.tick();
      final overlapping2 = ticker.tick();
      final overlapping3 = ticker.tick();

      expect(runs, 1);
      expect(ticker.deferredTicks, 1); // exactly ONE deferred
      expect(ticker.coalescedTicks, greaterThanOrEqualTo(1)); // the rest folded
      expect(ticker.isBusy, isTrue);

      gate.complete();
      await Future.wait([first, overlapping1, overlapping2, overlapping3]);

      expect(runs, 2); // original + exactly one deferred follow-up
      expect(maxInFlight, 1); // never two concurrent CPU requests
      expect(ticker.executedTicks, 2);
      expect(ticker.deferredTicks, 1);
      expect(ticker.droppedTicks, 0);
      expect(ticker.isBusy, isFalse);
      ticker.stop();
    });

    test('T2. Literal >1s cycle at the real 1000ms cadence: next scheduled tick defers and runs', () async {
      var runs = 0;
      final gate = Completer<void>();
      final ticker = DashboardPollTicker(
        onTick: () async {
          runs++;
          if (runs == 1) await gate.future; // cycle takes > 1000ms
        },
        interval: const Duration(milliseconds: 1000),
      );
      ticker.start();

      final first = ticker.tick(); // starts a cycle that exceeds the interval
      await Future<void>.delayed(const Duration(milliseconds: 1050)); // a scheduled 1s tick lands here
      final scheduledWhileBusy = ticker.tick();

      expect(runs, 1);
      expect(ticker.deferredTicks, 1); // the >1s cycle did NOT eat the next reading
      expect(ticker.droppedTicks, 0);

      gate.complete();
      await Future.wait([first, scheduledWhileBusy]);
      expect(runs, 2);
      expect(ticker.executedTicks, 2);
      ticker.stop();
    });

    test('T3. N overlapping ticks collapse to one deferred run (bounded — no unbounded queue)', () async {
      var runs = 0;
      final gate = Completer<void>();
      final ticker = DashboardPollTicker(
        onTick: () async {
          runs++;
          if (runs == 1) await gate.future;
        },
        interval: const Duration(milliseconds: 10),
      );
      ticker.start();

      final futures = <Future<void>>[ticker.tick()];
      for (var i = 0; i < 9; i++) {
        futures.add(ticker.tick());
      }

      expect(runs, 1);
      expect(ticker.deferredTicks, 1); // only ONE pending follow-up
      expect(ticker.coalescedTicks, 8); // the other 8 folded in — no queue growth

      gate.complete();
      await Future.wait(futures);
      expect(runs, 2); // exactly one deferred execution
      expect(ticker.executedTicks, 2);
      ticker.stop();
    });

    test('T4. stop() cancels the periodic timer — zero ticks after stop (timer cleanup)', () async {
      var runs = 0;
      final ticker = DashboardPollTicker(
        onTick: () async => runs++,
        interval: const Duration(milliseconds: 30),
      );

      ticker.start();
      expect(ticker.isRunning, isTrue);
      await Future<void>.delayed(const Duration(milliseconds: 100));
      expect(runs, greaterThanOrEqualTo(2)); // periodic ticks firing

      ticker.stop();
      expect(ticker.isRunning, isFalse);
      final frozen = runs;
      await Future<void>.delayed(const Duration(milliseconds: 90));
      expect(runs, frozen); // no tick after stop → timer truly cancelled

      ticker.dispose();
      expect(ticker.isRunning, isFalse);
    });

    test('T5. stop() during an in-flight cycle drops the pending deferred tick (no post-stop queue)', () async {
      var runs = 0;
      final gate = Completer<void>();
      final ticker = DashboardPollTicker(
        onTick: () async {
          runs++;
          if (runs == 1) await gate.future;
        },
        interval: const Duration(milliseconds: 10),
      );
      ticker.start();

      final first = ticker.tick(); // in flight
      ticker.tick(); // deferred (pending)
      expect(ticker.hasDeferredTick, isTrue);

      ticker.stop();
      expect(ticker.droppedTicks, 1); // pending deferred tick dropped WITH a logged reason
      expect(ticker.hasDeferredTick, isFalse);

      gate.complete();
      await first;
      expect(runs, 1); // deferred follow-up did not run after stop
      expect(ticker.executedTicks, 1);
      expect(ticker.isBusy, isFalse);
    });

    test('T6. start() after stop() resumes polling (Dashboard pause → resume)', () async {
      var runs = 0;
      final ticker = DashboardPollTicker(
        onTick: () async => runs++,
        interval: const Duration(milliseconds: 30),
      );

      ticker.start();
      await Future<void>.delayed(const Duration(milliseconds: 80));
      expect(runs, greaterThanOrEqualTo(2));

      ticker.stop(); // pause
      final pausedAt = runs;
      await Future<void>.delayed(const Duration(milliseconds: 70));
      expect(runs, pausedAt); // silent while paused

      ticker.start(); // resume
      await Future<void>.delayed(const Duration(milliseconds: 80));
      expect(runs, greaterThan(pausedAt)); // polling resumed
      ticker.dispose();
    });

    test('T7. A failing cycle is counted and does not break subsequent cycles', () async {
      var calls = 0;
      final ticker = DashboardPollTicker(
        onTick: () async {
          calls++;
          if (calls == 1) throw Exception('simulated cycle failure');
        },
        interval: const Duration(hours: 1), // no periodic interference in this unit test
      );
      ticker.start();

      await ticker.tick();
      expect(ticker.failedTicks, 1);
      expect(ticker.executedTicks, 0);

      await ticker.tick();
      expect(ticker.executedTicks, 1); // loop stays alive after a failure
      expect(ticker.failedTicks, 1);
      ticker.stop();
    });

    test('T8. Ticks arriving while stopped are dropped and counted (dispose safety)', () async {
      final ticker = DashboardPollTicker(
        onTick: () async {},
        interval: const Duration(milliseconds: 10),
      );
      ticker.start();
      ticker.stop();

      await ticker.tick();
      expect(ticker.droppedTicks, 1);
      expect(ticker.executedTicks, 0);
      ticker.dispose();
    });
  });
}
