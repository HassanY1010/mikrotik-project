import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/models/router_provisioning_models.dart';
import 'package:mobile/core/services/ntp_duplicate_reconciler.dart';

void main() {
  group('NTP duplicate-address reconciler (local execution)', () {
    test('recognizes only the NTP servers add command', () {
      expect(
        isNtpServersAddCommand('/system/ntp/client/servers/add =address=time.google.com'),
        isTrue,
      );
      expect(isNtpServersAddCommand('system/ntp/client/servers/add =address=time.google.com'), isTrue);
      expect(isNtpServersAddCommand('/system/ntp/client/set =enabled=yes'), isFalse);
      expect(isNtpServersAddCommand('/system/ntp/client/servers/print'), isFalse);
      expect(isNtpServersAddCommand('/ip/pool/add =name=hs-pool'), isFalse);
    });

    test('recognizes the exact RouterOS duplicate-address error and nothing else', () {
      const productionError =
          'system/ntp/client/servers/add [=address=time.google.com] failure: duplicate address';
      expect(isDuplicateAddressError(productionError), isTrue);
      expect(isDuplicateAddressError('failure: duplicate address'), isTrue);
      expect(isDuplicateAddressError('failure: not permitted (need write)'), isFalse);
      expect(isDuplicateAddressError('failure: already have such entry'), isFalse);
      expect(isDuplicateAddressError('timeout waiting for reply'), isFalse);
    });

    test('extracts the address attribute from the command', () {
      expect(
        extractAddressAttribute('/system/ntp/client/servers/add =address=time.google.com'),
        'time.google.com',
      );
      expect(
        extractAddressAttribute('/system/ntp/client/servers/add =address=196.192.32.7'),
        '196.192.32.7',
      );
      expect(extractAddressAttribute('/system/ntp/client/set =enabled=yes'), isNull);
    });

    test('verification: address present on the router -> verifiedExisting', () async {
      final verdict = await verifyNtpServerOnRouter(
        () async => [
          {'address': '196.192.32.7'},
          {'address': 'TIME.GOOGLE.COM'},
        ],
        'time.google.com',
      );
      expect(verdict, NtpDuplicateVerification.verifiedExisting);
    });

    test('verification: table readable but address absent -> notFound (real failure)', () async {
      final verdict = await verifyNtpServerOnRouter(
        () async => [
          {'address': 'pool.ntp.org'},
        ],
        'time.google.com',
      );
      expect(verdict, NtpDuplicateVerification.notFound);
    });

    test('verification: table read throws -> readFailed, never a success', () async {
      final verdict = await verifyNtpServerOnRouter(
        () async => throw Exception('failure: permission denied'),
        'time.google.com',
      );
      expect(verdict, NtpDuplicateVerification.readFailed);
    });

    test('verification: empty/unknown address -> readFailed without touching the router', () async {
      var readCalled = false;
      final verdict = await verifyNtpServerOnRouter(
        () async {
          readCalled = true;
          return [];
        },
        '   ',
      );
      expect(verdict, NtpDuplicateVerification.readFailed);
      expect(readCalled, isFalse);
    });

    test('reconcile returns null for unrelated commands/errors (other stages untouched)', () async {
      expect(
        await reconcileNtpDuplicateAddressFailure(
          command: '/ip/pool/add =name=hs-pool',
          errorMessage: 'failure: duplicate address',
          readServers: () async => [],
        ),
        isNull,
      );
      expect(
        await reconcileNtpDuplicateAddressFailure(
          command: '/system/ntp/client/servers/add =address=time.google.com',
          errorMessage: 'failure: not permitted (need write)',
          readServers: () async => [],
        ),
        isNull,
      );
    });

    test('reconcile routes NTP duplicate failures through the live read', () async {
      final verified = await reconcileNtpDuplicateAddressFailure(
        command: '/system/ntp/client/servers/add =address=time.google.com',
        errorMessage: 'failure: duplicate address',
        readServers: () async => [
          {'address': 'time.google.com'},
        ],
      );
      expect(verified, NtpDuplicateVerification.verifiedExisting);

      final failedRead = await reconcileNtpDuplicateAddressFailure(
        command: '/system/ntp/client/servers/add =address=time.google.com',
        errorMessage: 'failure: duplicate address',
        readServers: () async => throw Exception('socket closed'),
      );
      expect(failedRead, NtpDuplicateVerification.readFailed);
    });

    test('failure messages never claim success for notFound/readFailed', () {
      final notFound = ntpDuplicateFailureMessage(
        NtpDuplicateVerification.notFound,
        'time.google.com',
        'failure: duplicate address',
      );
      expect(notFound, contains('لم يُعتبر نجاحاً'));

      final readFailed = ntpDuplicateFailureMessage(
        NtpDuplicateVerification.readFailed,
        'time.google.com',
        'failure: duplicate address',
      );
      expect(readFailed, contains('لم يُعتبر نجاحاً'));

      final verified = ntpDuplicateFailureMessage(
        NtpDuplicateVerification.verifiedExisting,
        'time.google.com',
        'failure: duplicate address',
      );
      expect(verified, contains('موجود فعلياً'));
      expect(verified, isNot(contains('لم يُعتبر نجاحاً')));
    });
  });

  group('RouterDiscoverySnapshotModel NTP payload', () {
    test('omits ntpServers when the read never happened (UNKNOWN stays UNKNOWN)', () {
      const snapshot = RouterDiscoverySnapshotModel(
        interfaces: [],
        ipAddresses: [],
        bridges: [],
        hotspotServers: [],
      );
      expect(snapshot.ntpServers, isNull);
      expect(snapshot.toJson().containsKey('ntpServers'), isFalse);

      final parsed = RouterDiscoverySnapshotModel.fromJson(snapshot.toJson());
      expect(parsed.ntpServers, isNull);
    });

    test('round-trips known NTP rows including disabled state', () {
      const snapshot = RouterDiscoverySnapshotModel(
        interfaces: [],
        ipAddresses: [],
        bridges: [],
        hotspotServers: [],
        ntpServers: [
          {'id': '*1', 'address': 'time.google.com', 'disabled': 'no'},
          {'id': '*2', 'address': '196.192.32.7', 'disabled': 'yes'},
        ],
      );
      final json = snapshot.toJson();
      expect(json['ntpServers'], isA<List>());

      final parsed = RouterDiscoverySnapshotModel.fromJson(json);
      expect(parsed.ntpServers, hasLength(2));
      expect(parsed.ntpServers!.first['address'], 'time.google.com');
      expect(parsed.ntpServers!.last['disabled'], 'yes');
    });

    test('an empty list is preserved as KNOWN-empty (distinct from null)', () {
      const snapshot = RouterDiscoverySnapshotModel(
        interfaces: [],
        ipAddresses: [],
        bridges: [],
        hotspotServers: [],
        ntpServers: [],
      );
      expect(snapshot.toJson().containsKey('ntpServers'), isTrue);
      final parsed = RouterDiscoverySnapshotModel.fromJson(snapshot.toJson());
      expect(parsed.ntpServers, isEmpty);
    });
  });
}
