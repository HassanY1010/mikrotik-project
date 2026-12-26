import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:mobile/core/localization/app_localizations.dart';
import 'package:mobile/core/providers.dart';
import 'package:mobile/core/storage/local_storage.dart';
import 'package:mobile/core/widgets/sudafi_state_views.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('Localization System Tests (Phase 19.3.0.2)', () {
    test('1. Defaults to Arabic when no saved locale exists', () async {
      SharedPreferences.setMockInitialValues({});
      final prefs = await SharedPreferences.getInstance();
      final storage = LocalStorage(prefs);

      expect(storage.getLocaleCode(), 'ar');

      final container = ProviderContainer(
        overrides: [localStorageProvider.overrideWithValue(storage)],
      );
      addTearDown(container.dispose);

      expect(container.read(localeProvider), const Locale('ar'));
    });

    test('2 & 3. English and Arabic locale selection and persistence', () async {
      SharedPreferences.setMockInitialValues({});
      final prefs = await SharedPreferences.getInstance();
      final storage = LocalStorage(prefs);

      final container = ProviderContainer(
        overrides: [localStorageProvider.overrideWithValue(storage)],
      );
      addTearDown(container.dispose);

      await container.read(localeProvider.notifier).setLocale(const Locale('en'));
      expect(container.read(localeProvider), const Locale('en'));
      expect(storage.getLocaleCode(), 'en');

      await container.read(localeProvider.notifier).setLocale(const Locale('ar'));
      expect(container.read(localeProvider), const Locale('ar'));
      expect(storage.getLocaleCode(), 'ar');
    });

    testWidgets('4 & 5. Immediate UI locale update and correct RTL/LTR direction', (tester) async {
      SharedPreferences.setMockInitialValues({});
      final prefs = await SharedPreferences.getInstance();
      final storage = LocalStorage(prefs);

      await tester.pumpWidget(
        ProviderScope(
          overrides: [localStorageProvider.overrideWithValue(storage)],
          child: Consumer(
            builder: (context, ref, _) {
              final locale = ref.watch(localeProvider);
              return MaterialApp(
                locale: locale,
                supportedLocales: const [Locale('ar'), Locale('en')],
                localizationsDelegates: const [
                  GlobalMaterialLocalizations.delegate,
                  GlobalWidgetsLocalizations.delegate,
                  GlobalCupertinoLocalizations.delegate,
                ],
                builder: (context, child) => Directionality(
                  textDirection: locale.languageCode == 'ar' ? TextDirection.rtl : TextDirection.ltr,
                  child: child ?? const SizedBox(),
                ),
                home: const Scaffold(body: SudaFiLoadingView()),
              );
            },
          ),
        ),
      );

      expect(Directionality.of(tester.element(find.byType(Scaffold))), TextDirection.rtl);
      expect(find.text('جاري التحميل...'), findsOneWidget);

      final container = ProviderScope.containerOf(tester.element(find.byType(Scaffold)));
      await container.read(localeProvider.notifier).toggleLocale();
      await tester.pump();

      expect(Directionality.of(tester.element(find.byType(Scaffold))), TextDirection.ltr);
      expect(find.text('Loading...'), findsOneWidget);
    });

    test('6. Persists locale across simulated app restart', () async {
      SharedPreferences.setMockInitialValues({'app_locale_code': 'en'});
      final prefs = await SharedPreferences.getInstance();
      final storage = LocalStorage(prefs);

      final container = ProviderContainer(
        overrides: [localStorageProvider.overrideWithValue(storage)],
      );
      addTearDown(container.dispose);

      expect(container.read(localeProvider), const Locale('en'));
    });

    test('7. Invalid saved locale falls back safely to Arabic', () async {
      SharedPreferences.setMockInitialValues({'app_locale_code': 'fr_invalid'});
      final prefs = await SharedPreferences.getInstance();
      final storage = LocalStorage(prefs);

      expect(storage.getLocaleCode(), 'ar');

      final container = ProviderContainer(
        overrides: [localStorageProvider.overrideWithValue(storage)],
      );
      addTearDown(container.dispose);

      expect(container.read(localeProvider), const Locale('ar'));
    });

    test('8. Existing theme selection remains unchanged when locale changes', () async {
      SharedPreferences.setMockInitialValues({'app_theme_mode': 'light'});
      final prefs = await SharedPreferences.getInstance();
      final storage = LocalStorage(prefs);

      final container = ProviderContainer(
        overrides: [localStorageProvider.overrideWithValue(storage)],
      );
      addTearDown(container.dispose);

      expect(container.read(themeModeProvider), ThemeMode.light);
      await container.read(localeProvider.notifier).toggleLocale();
      expect(container.read(localeProvider), const Locale('en'));
      expect(container.read(themeModeProvider), ThemeMode.light);
      expect(storage.getThemeMode(), 'light');
    });
  });
}
