import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:mobile/core/models/models.dart';
import 'package:mobile/core/storage/local_storage.dart';

void main() {
  group('Router Profile Isolation & Model Fidelity (RC-02 & RC-03)', () {
    test('LocalStorage isolates cached profiles by tenantId and deviceId', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = await LocalStorage.init();

      final routerAProfiles = [
        HotspotProfileModel(
          id: 'p-a1',
          name: 'A1',
          deviceId: 'router-A',
          price: 100,
        ),
      ];
      final routerBProfiles = [
        HotspotProfileModel(
          id: 'p-b1',
          name: 'B1',
          deviceId: 'router-B',
          price: 200,
        ),
      ];

      await storage.saveCachedProfiles(routerAProfiles, tenantId: 't1', deviceId: 'router-A');
      await storage.saveCachedProfiles(routerBProfiles, tenantId: 't1', deviceId: 'router-B');

      final loadedA = storage.getCachedProfiles(tenantId: 't1', deviceId: 'router-A');
      final loadedB = storage.getCachedProfiles(tenantId: 't1', deviceId: 'router-B');
      final loadedOtherTenant = storage.getCachedProfiles(tenantId: 't2', deviceId: 'router-A');

      expect(loadedA.map((p) => p.name).toList(), ['A1']);
      expect(loadedB.map((p) => p.name).toList(), ['B1']);
      expect(loadedOtherTenant, isEmpty);

      await storage.clearAuth();
      expect(storage.getCachedProfiles(tenantId: 't1', deviceId: 'router-A'), isEmpty);
      expect(storage.getCachedProfiles(tenantId: 't1', deviceId: 'router-B'), isEmpty);
    });

    test('HotspotProfileModel.fromJson does not fabricate a fake name when missing', () {
      final model = HotspotProfileModel.fromJson({'id': '1', 'deviceId': 'd1', 'price': 0});
      expect(model.name, isEmpty);
    });

    test('PppoeProfileModel.fromJson preserves null onlyOne and null price when absent', () {
      final model = PppoeProfileModel.fromJson({
        'id': 'p1',
        'tenantId': 't1',
        'deviceId': 'd1',
        'name': 'Home-4M',
      });
      expect(model.onlyOne, isNull);
      expect(model.price, isNull);
    });
  });
}
