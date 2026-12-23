// =============================================================================
// PUBLISH STATUS DIALOG — evidence-driven, never an unconditional success
// =============================================================================
// Before this widget existed, `_showSuccessDialog` in
// hotspot_portal_designer_screen.dart always rendered a GREEN check with the
// title "تم النشر المرحلي والتحقق بنجاح" — even when the only proven step
// was "3 files were uploaded", even when `pageServedOverHttp` was NOT_TESTED,
// and even when the command was still PENDING in the agent queue.
//
// The dialog now derives EVERYTHING (title, icon, colour, message, file
// count, stage list) from the verification evidence actually returned by the
// publish call, so:
//   • FULLY_VERIFIED   — every stage proven PASS (the only green state)
//   • PARTIALLY_VERIFIED — upload/path only; explicitly says the portal is
//                          NOT proven working and shows which stages ARE proven
//   • PENDING          — never shows a deployment success message
//   • FAILED           — red, states the failure
// =============================================================================

import 'package:flutter/material.dart';

import '../../../core/services/hotspot_target_resolution.dart';
import '../../../core/theme/app_theme.dart';

/// The four states a publish result may honestly be in.
enum PortalPublishStatus { fullyVerified, partiallyVerified, pending, failed }

/// Arabic title for each state.
String portalPublishStatusTitle(PortalPublishStatus status) {
  switch (status) {
    case PortalPublishStatus.fullyVerified:
      return 'تم التحقق الكامل من عمل البوابة';
    case PortalPublishStatus.partiallyVerified:
      return 'اكتمل الرفع — لم يُثبت عمل البوابة بعد';
    case PortalPublishStatus.pending:
      return 'النشر لم يُنفَّذ بعد';
    case PortalPublishStatus.failed:
      return 'فشل النشر';
  }
}

/// Maps a raw outcome string (`derivePublishOutcome`) to the enum.
PortalPublishStatus portalPublishStatusFromOutcome(String? outcome) {
  switch (outcome) {
    case publishOutcomeFullyVerified:
      return PortalPublishStatus.fullyVerified;
    case publishOutcomePartiallyVerified:
      return PortalPublishStatus.partiallyVerified;
    case publishOutcomeFailed:
      return PortalPublishStatus.failed;
    case publishOutcomePending:
      return PortalPublishStatus.pending;
    default:
      // Unknown/absent outcome ⇒ nothing is proven ⇒ never a success state.
      return PortalPublishStatus.pending;
  }
}

/// Derives the status from the evidence — the single source of truth shared
/// with the backend (`derivePublishOutcome` in the shared contract).
PortalPublishStatus derivePortalPublishStatus({
  Map<String, dynamic>? verification,
  String? apiStatus,
}) {
  final parsed = verification == null ? null : HotspotPublishVerification.fromJson(verification);
  return portalPublishStatusFromOutcome(derivePublishOutcome(parsed, apiStatus: apiStatus));
}

Color portalPublishStatusColor(PortalPublishStatus status) {
  switch (status) {
    case PortalPublishStatus.fullyVerified:
      return const Color(0xFF10B981);
    case PortalPublishStatus.partiallyVerified:
      return const Color(0xFFF59E0B);
    case PortalPublishStatus.pending:
      return const Color(0xFF64748B);
    case PortalPublishStatus.failed:
      return const Color(0xFFEF4444);
  }
}

IconData portalPublishStatusIcon(PortalPublishStatus status) {
  switch (status) {
    case PortalPublishStatus.fullyVerified:
      return Icons.check_circle_rounded;
    case PortalPublishStatus.partiallyVerified:
      return Icons.warning_amber_rounded;
    case PortalPublishStatus.pending:
      return Icons.schedule_rounded;
    case PortalPublishStatus.failed:
      return Icons.error_rounded;
  }
}

/// Ordered stage checklist (label, stage getter) — only these are displayed,
/// with their REAL status. A stage that is not proven is never shown as done.
typedef PortalStageEntry = (String, PublishVerificationStage);

List<PortalStageEntry> portalPublishStages(HotspotPublishVerification v) => [
      ('رفع الملفات', v.filesUploaded),
      ('التحقق من الأحجام', v.filesVerifiedBySize),
      ('التحقق من المحتوى', v.filesVerifiedByContent),
      ('ربط البروفايل بالخادم', v.profileBoundToServer),
      ('تفعيل مجلد HTML', v.htmlDirectorySwitch),
      ('متطلبات الشبكة', v.networkPreconditions),
      ('تقديم الصفحة عبر HTTP', v.pageServedOverHttp),
      ('اعتراض البوابة وإعادة التوجيه', v.captiveRedirect),
      ('عرض نموذج تسجيل الدخول', v.loginPageRendered),
      ('المصادقة', v.authentication),
    ];

String _stageStatusLabel(String status) {
  switch (status) {
    case PublishVerificationStage.pass:
      return 'مُثبت';
    case PublishVerificationStage.fail:
      return 'فشل';
    default:
      return 'لم يُجرَ';
  }
}

/// Shows the evidence-driven publish dialog.
void showPortalPublishStatusDialog({
  required BuildContext context,
  required String routerName,
  required String message,
  Map<String, dynamic>? verification,
  String? apiStatus,
  String? outcome,
  int? verifiedFilesCount,
  String? stagingDirectory,
  String? originalHtmlDirectory,
  String? profileName,
  VoidCallback? onDone,
  Future<void> Function(String profileName, String htmlDirectory)? onRollback,
}) {
  showDialog<void>(
    context: context,
    builder: (_) => PortalPublishStatusDialog(
      routerName: routerName,
      message: message,
      verification: verification,
      apiStatus: apiStatus,
      outcome: outcome,
      verifiedFilesCount: verifiedFilesCount,
      stagingDirectory: stagingDirectory,
      originalHtmlDirectory: originalHtmlDirectory,
      profileName: profileName,
      onDone: onDone,
      onRollback: onRollback,
    ),
  );
}

class PortalPublishStatusDialog extends StatelessWidget {
  const PortalPublishStatusDialog({
    super.key,
    required this.routerName,
    required this.message,
    this.verification,
    this.apiStatus,
    this.outcome,
    this.verifiedFilesCount,
    this.stagingDirectory,
    this.originalHtmlDirectory,
    this.profileName,
    this.onDone,
    this.onRollback,
  });

  final String routerName;
  final String message;
  final Map<String, dynamic>? verification;
  final String? apiStatus;

  /// Pre-derived outcome (`derivePublishOutcome`) when the caller already has
  /// one; otherwise it is derived from `verification` + `apiStatus`.
  final String? outcome;

  /// Number of files VERIFIED by the publish result — never a hardcoded 3.
  final int? verifiedFilesCount;
  final String? stagingDirectory;
  final String? originalHtmlDirectory;
  final String? profileName;
  final VoidCallback? onDone;
  final Future<void> Function(String profileName, String htmlDirectory)? onRollback;

  @override
  Widget build(BuildContext context) {
    final status = outcome != null
        ? portalPublishStatusFromOutcome(outcome)
        : derivePortalPublishStatus(verification: verification, apiStatus: apiStatus);
    final color = portalPublishStatusColor(status);
    final rawVerification = verification;
    final parsed = rawVerification == null ? null : HotspotPublishVerification.fromJson(rawVerification);
    final stages = parsed == null ? const <PortalStageEntry>[] : portalPublishStages(parsed);
    final provenCount = stages.where((s) => s.$2.status == PublishVerificationStage.pass).length;

    // PENDING / FAILED never carry a deployment-success claim.
    final effectiveMessage = switch (status) {
      PortalPublishStatus.pending =>
        'لم يتم تنفيذ النشر على الراوتر بعد (أمر بانتظار التنفيذ). لا توجد أي أدلة على رفع الملفات أو عمل البوابة — لا تعتبر النشر ناجحاً.\n\n$message',
      PortalPublishStatus.failed =>
        'فشل النشر ولم تكتمل مراحل التحقق المطلوبة.\n\n$message',
      PortalPublishStatus.partiallyVerified =>
        'تم التحقق من $provenCount من ${stages.length} مرحلة فقط. الأدلة تثبت الرفع وتفعيل المسار — ولا تثبت أن صفحة الدخول تظهر لجهاز العميل.\n\n$message',
      PortalPublishStatus.fullyVerified => message,
    };

    return AlertDialog(
      backgroundColor: context.bgCard,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(18),
        side: BorderSide(color: color, width: 1.5),
      ),
      title: Row(
        children: [
          Icon(portalPublishStatusIcon(status), color: color, size: 24),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              portalPublishStatusTitle(status),
              style: TextStyle(color: context.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
            ),
          ),
        ],
      ),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              effectiveMessage,
              style: TextStyle(color: context.textSecondary, fontSize: 13, height: 1.5),
            ),
            const SizedBox(height: 12),
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: color.withValues(alpha: 0.12),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: color.withValues(alpha: 0.3)),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text('الراوتر: $routerName',
                      style: TextStyle(color: color, fontSize: 12, fontWeight: FontWeight.bold)),
                  const SizedBox(height: 4),
                  // The count comes from the publish result, never a constant.
                  Text(
                    verifiedFilesCount == null
                        ? 'الملفات المُتحقَّق منها: غير متوفر في نتيجة هذه العملية'
                        : 'عدد الملفات التي تم التحقق منها: $verifiedFilesCount',
                    style: TextStyle(color: context.textSecondary, fontSize: 11),
                  ),
                  const SizedBox(height: 4),
                  Text('المجلد المرحلي النشط: ${stagingDirectory ?? "غير محدد"}',
                      style: const TextStyle(color: AppTheme.primary, fontSize: 11)),
                  if (originalHtmlDirectory != null && profileName != null) ...[
                    const SizedBox(height: 4),
                    Text('الإعداد الأصلي المحفوظ: $originalHtmlDirectory (بروفايل $profileName)',
                        style: TextStyle(color: context.textSecondary, fontSize: 11)),
                  ],
                ],
              ),
            ),
            if (stages.isNotEmpty) ...[
              const SizedBox(height: 12),
              Text('مراحل التحقق (${parsed!.fullyOperational ? 'كلها مثبتة' : '$provenCount/${stages.length} مثبتة'}):',
                  style: TextStyle(color: context.textPrimary, fontSize: 12, fontWeight: FontWeight.bold)),
              const SizedBox(height: 6),
              ...stages.map(
                (entry) => Padding(
                  padding: const EdgeInsets.only(bottom: 4),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Icon(
                        entry.$2.status == PublishVerificationStage.pass
                            ? Icons.check_circle_rounded
                            : entry.$2.status == PublishVerificationStage.fail
                                ? Icons.cancel_rounded
                                : Icons.remove_circle_outline_rounded,
                        size: 14,
                        color: entry.$2.status == PublishVerificationStage.pass
                            ? const Color(0xFF10B981)
                            : entry.$2.status == PublishVerificationStage.fail
                                ? const Color(0xFFEF4444)
                                : const Color(0xFF94A3B8),
                      ),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          '${entry.$1} — ${_stageStatusLabel(entry.$2.status)}${entry.$2.detail != null ? ' (${entry.$2.detail})' : ''}',
                          style: TextStyle(color: context.textSecondary, fontSize: 11, height: 1.4),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
      actions: [
        if (originalHtmlDirectory != null &&
            profileName != null &&
            onRollback != null &&
            status != PortalPublishStatus.pending)
          TextButton.icon(
            onPressed: () {
              Navigator.of(context).pop();
              onRollback!(profileName!, originalHtmlDirectory!);
            },
            icon: const Icon(Icons.undo_rounded, size: 16, color: Color(0xFFF59E0B)),
            label: const Text('تراجع إلى الصفحة السابقة',
                style: TextStyle(color: Color(0xFFF59E0B), fontSize: 12)),
          ),
        ElevatedButton(
          onPressed: () {
            Navigator.of(context).pop();
            onDone?.call();
          },
          style: ElevatedButton.styleFrom(
            backgroundColor: color,
            foregroundColor: Colors.white,
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
          ),
          child: const Text('تم'),
        ),
      ],
    );
  }
}
