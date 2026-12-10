/// Reconciliation helpers for RouterOS `failure: duplicate address` errors.
///
/// Contract (mirrors the cloud `command-executor` behaviour): a duplicate-address
/// failure may only be treated as success AFTER the live router state has been
/// re-read and the exact address was found. Anything else is a real failure.
enum NtpDuplicateVerification {
  /// The exact address already exists on the router (safe to treat as applied).
  verifiedExisting,

  /// The table was read successfully but the address is absent (real failure).
  notFound,

  /// The table could not be read — state unknown, must NEVER be claimed as success.
  readFailed,
}

/// True only for an NTP servers `add` command (ROS7 `/system/ntp/client/servers`).
///
/// Accepts the path with or without a leading `/`: plan previews use the
/// `/path` form while RouterOS error strings omit it.
bool isNtpServersAddCommand(String command) {
  final normalized = command.trim();
  final path =
      normalized.startsWith('/') ? normalized.substring(1) : normalized;
  return path.startsWith('system/ntp/client/servers/add');
}

/// True only for RouterOS duplicate-address failures.
bool isDuplicateAddressError(String message) =>
    message.toLowerCase().contains('duplicate address');

/// Extracts the `=address=...` attribute from a CLI/binary command string.
String? extractAddressAttribute(String command) {
  final match = RegExp(r'(?:^|\s)=address=(\S+)').firstMatch(command.trim());
  return match?.group(1);
}

/// Reads the live NTP servers table through [readServers] and classifies the
/// state of [address]. Any read failure collapses to
/// [NtpDuplicateVerification.readFailed] so callers cannot claim success.
Future<NtpDuplicateVerification> verifyNtpServerOnRouter(
  Future<List<Map<String, dynamic>>> Function() readServers,
  String address,
) async {
  final target = address.trim().toLowerCase();
  if (target.isEmpty) return NtpDuplicateVerification.readFailed;
  try {
    final rows = await readServers();
    final found = rows.any(
      (row) => (row['address'] ?? '').toString().trim().toLowerCase() == target,
    );
    return found
        ? NtpDuplicateVerification.verifiedExisting
        : NtpDuplicateVerification.notFound;
  } catch (_) {
    return NtpDuplicateVerification.readFailed;
  }
}

/// Classifies a failed command. Returns `null` when the command/error are not an
/// NTP duplicate-address case, so callers keep their normal error handling.
Future<NtpDuplicateVerification?> reconcileNtpDuplicateAddressFailure({
  required String command,
  required String errorMessage,
  required Future<List<Map<String, dynamic>>> Function() readServers,
}) async {
  if (!isNtpServersAddCommand(command)) return null;
  if (!isDuplicateAddressError(errorMessage)) return null;
  final address = extractAddressAttribute(command);
  if (address == null) return NtpDuplicateVerification.readFailed;
  return verifyNtpServerOnRouter(readServers, address);
}

/// User-facing failure text for a non-verified duplicate-address outcome.
String ntpDuplicateFailureMessage(
  NtpDuplicateVerification verdict,
  String address,
  String originalError,
) {
  switch (verdict) {
    case NtpDuplicateVerification.notFound:
      return 'خطأ duplicate address عند إضافة خادم NTP ($address) لكن التحقق الفعلي '
          'من جدول الراوتر لم يجد الخادم — لم يُعتبر نجاحاً. الخطأ الأصلي: $originalError';
    case NtpDuplicateVerification.readFailed:
      return 'خطأ duplicate address عند إضافة خادم NTP ($address) وتعذر قراءة جدول '
          'NTP للتحقق من الحالة الفعلية — لم يُعتبر نجاحاً. الخطأ الأصلي: $originalError';
    case NtpDuplicateVerification.verifiedExisting:
      return 'الخادم ($address) موجود فعلياً على الراوتر — تم التحقق من الجدول بدل '
          'تكرار الإضافة. الخطأ الأصلي: $originalError';
  }
}
