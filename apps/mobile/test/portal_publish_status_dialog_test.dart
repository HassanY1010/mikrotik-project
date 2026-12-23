// =============================================================================
// PUBLISH STATUS DIALOG — evidence-driven rendering (no false success)
// =============================================================================
// Regression tests for the Phase-P0 UI correction: the publish dialog must
// derive its title, icon, colour, message and file count from the verification
// evidence actually returned by the publish call — never from the mere fact
// that a call returned.
//
//   • FULLY_VERIFIED     — every stage proven PASS (the only green state)
//   • PARTIALLY_VERIFIED — upload/path only; says the portal is NOT proven
//   • PENDING            — never shows a deployment success message
//   • FAILED             — red, states the failure
//
// The hardcoded `filesCount: isReadyMade ? 3` claim is also covered here: the
// count displayed must come from the publish result (or be explicitly absent).
// =============================================================================

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/services/hotspot_target_resolution.dart';
import 'package:mobile/features/portal/presentation/portal_publish_status_dialog.dart';

PublishVerificationStage pass([String detail = 'ok']) =>
    PublishVerificationStage(PublishVerificationStage.pass, detail);
PublishVerificationStage failStage([String detail = 'broken']) =>
    PublishVerificationStage(PublishVerificationStage.fail, detail);
PublishVerificationStage notTested([String detail = 'لم يُجرَ']) =>
    PublishVerificationStage(PublishVerificationStage.notTested, detail);

/// Every stage proven PASS — the ONLY shape allowed to read as fully verified.
HotspotPublishVerification allPass() => HotspotPublishVerification(
      filesUploaded: pass('3 ملفات'),
      filesVerifiedBySize: pass(),
      filesVerifiedByContent: pass(),
      profileBoundToServer: pass(),
      htmlDirectorySwitch: pass(),
      networkPreconditions: pass(),
      pageServedOverHttp: pass(),
      captiveRedirect: pass(),
      loginPageRendered: pass(),
      authentication: pass(),
    );

/// The historical FALSE-SUCCESS shape: upload + switch proven, everything a
/// client actually needs unproven.
HotspotPublishVerification uploadOnly() => HotspotPublishVerification(
      filesUploaded: pass('3 ملفات'),
      filesVerifiedBySize: pass(),
      filesVerifiedByContent: pass(),
      profileBoundToServer: pass(),
      htmlDirectorySwitch: pass(),
      networkPreconditions: notTested(),
      pageServedOverHttp: notTested(),
      captiveRedirect: notTested(),
      loginPageRendered: notTested(),
      authentication: notTested(),
    );

Future<void> pumpDialog(
  WidgetTester tester, {
  Map<String, dynamic>? verification,
  String? apiStatus,
  String? outcome,
  int? verifiedFilesCount,
}) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Builder(
        builder: (context) => Scaffold(
          body: Center(
            child: ElevatedButton(
              onPressed: () => showPortalPublishStatusDialog(
                context: context,
                routerName: 'CCR Lab',
                message: 'رسالة النشر من الخادم.',
                verification: verification,
                apiStatus: apiStatus,
                outcome: outcome,
                verifiedFilesCount: verifiedFilesCount,
              ),
              child: const Text('open'),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.text('open'));
  await tester.pumpAndSettle();
}

void main() {
  group('outcome → status mapping (single source of truth)', () {
    test('maps every published outcome constant', () {
      expect(portalPublishStatusFromOutcome(publishOutcomeFullyVerified),
          PortalPublishStatus.fullyVerified);
      expect(portalPublishStatusFromOutcome(publishOutcomePartiallyVerified),
          PortalPublishStatus.partiallyVerified);
      expect(portalPublishStatusFromOutcome(publishOutcomeFailed), PortalPublishStatus.failed);
      expect(portalPublishStatusFromOutcome(publishOutcomePending), PortalPublishStatus.pending);
    });

    test('unknown or absent outcome is PENDING, never a success state', () {
      expect(portalPublishStatusFromOutcome(null), PortalPublishStatus.pending);
      expect(portalPublishStatusFromOutcome('SOMETHING_ELSE'), PortalPublishStatus.pending);
      expect(portalPublishStatusFromOutcome(''), PortalPublishStatus.pending);
    });
  });

  group('derivePortalPublishStatus (evidence-driven)', () {
    test('no verification at all is PENDING, even with COMPLETED status', () {
      expect(
        derivePortalPublishStatus(verification: null, apiStatus: 'COMPLETED'),
        PortalPublishStatus.pending,
      );
      expect(derivePortalPublishStatus(verification: null), PortalPublishStatus.pending);
    });

    test('all-NOT_TESTED verification is PENDING', () {
      final pending = pendingPublishVerification('النشر لم يصل إلى الراوتر');
      expect(
        derivePortalPublishStatus(verification: pending.toJson(), apiStatus: 'COMPLETED'),
        PortalPublishStatus.pending,
      );
    });

    test('upload-only evidence is PARTIALLY_VERIFIED, never fully verified', () {
      expect(
        derivePortalPublishStatus(verification: uploadOnly().toJson(), apiStatus: 'COMPLETED'),
        PortalPublishStatus.partiallyVerified,
      );
    });

    test('every stage PASS is FULLY_VERIFIED', () {
      expect(
        derivePortalPublishStatus(verification: allPass().toJson(), apiStatus: 'COMPLETED'),
        PortalPublishStatus.fullyVerified,
      );
    });

    test('a hard upload failure is FAILED', () {
      final broken = uploadOnly();
      final map = broken.toJson();
      (map['filesVerifiedBySize'] as Map<String, dynamic>)['status'] = PublishVerificationStage.fail;
      expect(
        derivePortalPublishStatus(verification: map, apiStatus: 'COMPLETED'),
        PortalPublishStatus.failed,
      );
    });

    test('a PENDING apiStatus wins over an all-PASS verification (queued ≠ published)', () {
      expect(
        derivePortalPublishStatus(verification: allPass().toJson(), apiStatus: 'PENDING'),
        PortalPublishStatus.pending,
      );
    });
  });

  group('PortalPublishStatusDialog rendering', () {
    testWidgets('PENDING never renders a deployment success message', (tester) async {
      await pumpDialog(tester, outcome: publishOutcomePending);

      expect(find.text('النشر لم يُنفَّذ بعد'), findsOneWidget);
      expect(find.byIcon(Icons.schedule_rounded), findsOneWidget);
      expect(find.textContaining('لم يتم تنفيذ النشر على الراوتر بعد'), findsOneWidget);
      expect(find.textContaining('لا تعتبر النشر ناجحاً'), findsOneWidget);
      // The historical false-success title must be gone.
      expect(find.text('تم النشر المرحلي والتحقق بنجاح'), findsNothing);
      expect(find.byIcon(Icons.check_circle_rounded), findsNothing);
    });

    testWidgets('PARTIALLY_VERIFIED states what IS proven and what is NOT', (tester) async {
      await pumpDialog(
        tester,
        verification: uploadOnly().toJson(),
        apiStatus: 'COMPLETED',
      );

      expect(find.text('اكتمل الرفع — لم يُثبت عمل البوابة بعد'), findsOneWidget);
      expect(find.byIcon(Icons.warning_amber_rounded), findsOneWidget);
      // Proven-count phrasing, not an unconditional success.
      expect(find.textContaining('مرحلة فقط'), findsOneWidget);
      expect(find.textContaining('ولا تثبت أن صفحة الدخول تظهر'), findsOneWidget);
      // The three NEW stages are displayed with their honest status.
      expect(find.textContaining('متطلبات الشبكة'), findsOneWidget);
      expect(find.textContaining('اعتراض البوابة وإعادة التوجيه'), findsOneWidget);
      expect(find.textContaining('عرض نموذج تسجيل الدخول'), findsOneWidget);
      expect(find.text('تم النشر المرحلي والتحقق بنجاح'), findsNothing);
    });

    testWidgets('FULLY_VERIFIED is the only green state', (tester) async {
      await pumpDialog(
        tester,
        verification: allPass().toJson(),
        apiStatus: 'COMPLETED',
        verifiedFilesCount: 3,
      );

      expect(find.text('تم التحقق الكامل من عمل البوابة'), findsOneWidget);
      expect(find.byIcon(Icons.check_circle_rounded), findsWidgets);
      expect(find.textContaining('كلها مثبتة'), findsOneWidget);
    });

    testWidgets('the file count comes from the publish result, never a hardcoded 3', (tester) async {
      // 1. No count in the result → the dialog says it is unavailable.
      await pumpDialog(tester, outcome: publishOutcomePending);
      expect(find.textContaining('غير متوفر في نتيجة هذه العملية'), findsOneWidget);
      expect(find.textContaining('عدد الملفات التي تم التحقق منها: 3'), findsNothing);
      await tester.tap(find.text('تم'));
      await tester.pumpAndSettle();

      // 2. A real (deliberately non-3) count is rendered verbatim.
      await pumpDialog(
        tester,
        verification: uploadOnly().toJson(),
        apiStatus: 'COMPLETED',
        verifiedFilesCount: 7,
      );
      expect(find.text('عدد الملفات التي تم التحقق منها: 7'), findsOneWidget);
      expect(find.textContaining('عدد الملفات التي تم التحقق منها: 3'), findsNothing);
    });

    testWidgets('FAILED renders the failure state', (tester) async {
      final broken = uploadOnly();
      final map = broken.toJson();
      (map['filesUploaded'] as Map<String, dynamic>)['status'] = PublishVerificationStage.fail;
      (map['filesUploaded'] as Map<String, dynamic>)['detail'] = 'فشل الرفع';

      await pumpDialog(tester, verification: map, apiStatus: 'COMPLETED');

      expect(find.text('فشل النشر'), findsOneWidget);
      expect(find.byIcon(Icons.error_rounded), findsOneWidget);
      expect(find.textContaining('فشل النشر ولم تكتمل مراحل التحقق المطلوبة'), findsOneWidget);
      // The HEADER must be the failure state (stage checks in the list may
      // legitimately show green ticks for the stages that ARE proven).
      expect(find.text('تم التحقق الكامل من عمل البوابة'), findsNothing);
      expect(find.text('تم النشر المرحلي والتحقق بنجاح'), findsNothing);
    });

    testWidgets('absent verification + COMPLETED status renders PENDING, not success', (tester) async {
      await pumpDialog(tester, verification: null, apiStatus: 'COMPLETED');

      expect(find.text('النشر لم يُنفَّذ بعد'), findsOneWidget);
      expect(find.text('تم النشر المرحلي والتحقق بنجاح'), findsNothing);
      expect(find.textContaining('لا توجد أي أدلة على رفع الملفات'), findsOneWidget);
    });
  });
}
