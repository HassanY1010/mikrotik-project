import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/models/models.dart';

void main() {
  group('HotspotProfileModel & CardModel Data Integrity', () {
    test('HotspotProfileModel.fromJson does NOT fabricate displayName or price', () {
      final profile = HotspotProfileModel.fromJson({
        'id': 'p-1',
        'name': '1hour-unlimited',
        'deviceId': 'dev-1',
      });

      expect(profile.name, '1hour-unlimited');
      expect(profile.displayName, isNull);
      expect(profile.price, 0.0);
    });

    test('CardModel.fromJson preserves routerProfileName without batch or local profile', () {
      final card = CardModel.fromJson({
        'id': 'c-1',
        'serialNumber': 'IMP-1',
        'username': 'winbox-card',
        'price': 0,
        'status': 'AVAILABLE',
        'routerProfileName': 'vip-gold',
        'createdAt': '2026-12-24T10:00:00.000Z',
      });

      expect(card.profileId, isNull);
      expect(card.batchNumber, isNull);
      expect(card.profileName, 'vip-gold');
    });
  });
}
