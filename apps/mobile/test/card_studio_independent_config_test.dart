import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:mobile/core/models/models.dart';
import 'package:mobile/core/providers.dart';
import 'package:mobile/core/storage/local_storage.dart';
import 'package:mobile/features/studio/presentation/card_studio_screen.dart';

class _MockProfilesNotifier extends CachedProfilesNotifier {
  final List<HotspotProfileModel> initialList;
  _MockProfilesNotifier(this.initialList);

  @override
  List<HotspotProfileModel> build() => initialList;

  @override
  Future<void> fetchProfiles({String? deviceId}) async {}
}

class _MockRoutersNotifier extends RoutersNotifier {
  final List<RouterDeviceModel> _routers;
  _MockRoutersNotifier(this._routers);

  @override
  Future<List<RouterDeviceModel>> build() async => _routers;
}

class _MockCurrentUserNotifier extends CurrentUserNotifier {
  final AuthUser? _user;
  _MockCurrentUserNotifier(this._user);

  @override
  AuthUser? build() => _user;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late LocalStorage storage;

  final adminUser = AuthUser(
    id: 'u1',
    email: 'admin@sudafi.test',
    fullName: 'Admin',
    role: 'ADMIN',
    tenantId: 't1',
  );

  final testRouters = [
    RouterDeviceModel(
      id: 'r1',
      name: 'Main Router',
      host: '192.168.88.1',
      status: 'ONLINE',
    ),
  ];

  final initialProfiles = [
    HotspotProfileModel(
      id: 'p1',
      name: '1hour',
      displayName: 'باقة 1 ساعة',
      price: 500,
      validity: '1h',
      sessionTimeout: '1h',
      rateLimit: '2M/2M',
      deviceId: 'r1',
    ),
  ];

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    final prefs = await SharedPreferences.getInstance();
    storage = LocalStorage(prefs);
  });

  Widget buildTestApp() {
    return ProviderScope(
      overrides: [
        localStorageProvider.overrideWithValue(storage),
        currentUserProvider.overrideWith(() => _MockCurrentUserNotifier(adminUser)),
        profilesProvider.overrideWith(() => _MockProfilesNotifier(initialProfiles)),
        routersProvider.overrideWith(() => _MockRoutersNotifier(testRouters)),
      ],
      child: const MaterialApp(
        home: Directionality(
          textDirection: TextDirection.rtl,
          child: CardStudioScreen(),
        ),
      ),
    );
  }

  testWidgets('CardStudioScreen renders Duration, Data Quota, and Price sections in order with independent OPEN/limited toggles', (tester) async {
    await tester.pumpWidget(buildTestApp());
    await tester.pumpAndSettle();

    // Navigate to Tab 2: '2. القيود والصلاحية'
    await tester.tap(find.text('2. القيود والصلاحية'));
    await tester.pumpAndSettle();

    // Verify Duration options exist
    expect(find.text('دقيقة (M)'), findsOneWidget);
    expect(find.text('ساعة (H)'), findsOneWidget);
    expect(find.text('يوم (D)'), findsOneWidget);
    expect(find.text('مفتوح (∞)'), findsNWidgets(2));

    // Verify Data Quota options exist
    expect(find.text('ميجابايت (MB)'), findsOneWidget);
    expect(find.text('جيجابايت (GB)'), findsOneWidget);

    // Verify Price (SDG) section exists
    expect(find.text('السعر (SDG)'), findsOneWidget);
    expect(find.text('سعر الكرت بالجنيه السوداني (SDG)'), findsOneWidget);

    // Verify order: Duration -> Data Quota -> Price
    final durationY = tester.getTopLeft(find.text('دقيقة (M)')).dy;
    final quotaY = tester.getTopLeft(find.text('ميجابايت (MB)')).dy;
    final priceY = tester.getTopLeft(find.text('السعر (SDG)')).dy;
    expect(durationY, lessThan(quotaY));
    expect(quotaY, lessThan(priceY));

    // Initially both are OPEN: numeric inputs hidden
    expect(find.text('المدة الرقمية'), findsNothing);
    expect(find.text('الحجم'), findsNothing);

    // 1. Limited duration (HOUR) + OPEN quota
    await tester.tap(find.text('ساعة (H)'));
    await tester.pumpAndSettle();
    expect(find.text('المدة الرقمية'), findsOneWidget);
    expect(find.text('الحجم'), findsNothing);

    // 2. Limited duration (HOUR) + Limited quota (GB)
    await tester.ensureVisible(find.text('جيجابايت (GB)'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('جيجابايت (GB)'));
    await tester.pumpAndSettle();
    expect(find.text('المدة الرقمية'), findsOneWidget);
    expect(find.text('الحجم'), findsOneWidget);

    // 3. OPEN duration + Limited quota (MB)
    await tester.ensureVisible(find.text('مفتوح (∞)').first);
    await tester.pumpAndSettle();
    await tester.tap(find.text('مفتوح (∞)').first);
    await tester.ensureVisible(find.text('ميجابايت (MB)'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('ميجابايت (MB)'));
    await tester.pumpAndSettle();
    expect(find.text('المدة الرقمية'), findsNothing);
    expect(find.text('الحجم'), findsOneWidget);

    // 4. OPEN duration + OPEN quota
    await tester.ensureVisible(find.text('مفتوح (∞)').last);
    await tester.pumpAndSettle();
    await tester.tap(find.text('مفتوح (∞)').last);
    await tester.pumpAndSettle();
    expect(find.text('المدة الرقمية'), findsNothing);
    expect(find.text('الحجم'), findsNothing);

    // Price input is independently editable
    final priceField = find.widgetWithText(TextFormField, 'سعر الكرت بالجنيه السوداني (SDG)');
    await tester.ensureVisible(priceField);
    await tester.pumpAndSettle();
    await tester.enterText(priceField, '1500');
    await tester.pumpAndSettle();
    expect(find.text('1500'), findsOneWidget);
  });
}
