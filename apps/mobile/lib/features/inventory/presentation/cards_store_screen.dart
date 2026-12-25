import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:qr_flutter/qr_flutter.dart';
import 'package:share_plus/share_plus.dart';
import 'package:intl/intl.dart';
import '../../../core/models/models.dart';
import '../../../core/providers.dart';
import '../../../core/theme/app_theme.dart';
import '../../studio/presentation/card_studio_screen.dart';

class CardsStoreScreen extends ConsumerStatefulWidget {
  const CardsStoreScreen({super.key});

  @override
  ConsumerState<CardsStoreScreen> createState() => _CardsStoreScreenState();
}

class _CardsStoreScreenState extends ConsumerState<CardsStoreScreen> {
  final TextEditingController _searchController = TextEditingController();
  Timer? _debounceTimer;
  String _selectedStatus = 'ALL';
  bool _isSelectionMode = false;
  final Set<String> _selectedCardIds = {};
  bool _isDeleting = false;
  bool _isActivating = false;
  bool _isDisabling = false;
  int _routerPage = 1;
  static const int _routerPageSize = 50;

  final List<Map<String, String>> _statusFilters = [
    {'key': 'ALL', 'label': 'الكل'},
    {'key': 'AVAILABLE', 'label': 'متاح'},
    {'key': 'SOLD', 'label': 'مباع'},
    {'key': 'ACTIVE', 'label': 'مستخدم'},
    {'key': 'DISABLED', 'label': 'ملغي ومعطل'},
    {'key': 'ROUTER', 'label': 'كروت الراوتر'},
  ];

  bool _isLoadingAllMatchingIds = false;

  Future<void> _handleBulkActivate(List<CardModel> currentCards) async {
    if (_selectedCardIds.isEmpty || _isActivating || _isDeleting) return;

    // Classify selected cards into activatable and expired
    final List<String> activatableIds = [];
    int expiredCount = 0;

    for (final id in _selectedCardIds) {
      final card = currentCards.cast<CardModel?>().firstWhere(
            (c) => c?.id == id,
            orElse: () => null,
          );
      if (card != null) {
        if (card.isExpired || card.status == 'EXPIRED') {
          expiredCount++;
        } else {
          activatableIds.add(id);
        }
      } else {
        // Card is outside current visible page
        if (_selectedStatus == 'DISABLED' || _selectedStatus == 'AVAILABLE' || _selectedStatus == 'ACTIVE') {
          activatableIds.add(id);
        } else {
          activatableIds.add(id);
        }
      }
    }

    if (activatableIds.isEmpty) {
      await showDialog<void>(
        context: context,
        builder: (ctx) => AlertDialog(
          backgroundColor: context.bgCard,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
          title: const Row(
            children: [
              Icon(Icons.warning_amber_rounded, color: Colors.amber, size: 24),
              SizedBox(width: 8),
              Text(
                'تعذر التفعيل',
                style: TextStyle(color: Colors.white, fontSize: 16, fontWeight: FontWeight.bold),
              ),
            ],
          ),
          content: Text(
            'لا يمكن تفعيل الكروت المحددة لأنها منتهية الصلاحية ($expiredCount كرت) وفقاً لقواعد الاشتراك. يمكنك تفعيل الكروت المعطلة أو المتاحة فقط.',
            style: const TextStyle(color: Color(0xFFCBD5E1), fontSize: 13, height: 1.5),
          ),
          actions: [
            ElevatedButton(
              style: ElevatedButton.styleFrom(
                backgroundColor: AppTheme.primary,
                foregroundColor: Colors.white,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
              ),
              onPressed: () => Navigator.pop(ctx),
              child: const Text('حسناً'),
            ),
          ],
        ),
      );
      return;
    }

    final activatableCount = activatableIds.length;

    final confirm = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: context.bgCard,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
        title: Row(
          children: [
            const Icon(Icons.bolt_rounded, color: Color(0xFF10B981), size: 24),
            const SizedBox(width: 8),
            Text(
              'تأكيد التفعيل الجماعي',
              style: TextStyle(color: context.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
            ),
          ],
        ),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              'هل تريد بالتأكيد تفعيل الكروت المحددة وعددها $activatableCount كرت؟\nسيتم تمكين الكروت على راوتر MikroTik وتحديث حالتها في النظام لتكون جاهزة للعمل.',
              style: const TextStyle(color: Color(0xFFCBD5E1), fontSize: 13, height: 1.5),
            ),
            if (expiredCount > 0) ...[
              const SizedBox(height: 10),
              Container(
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: Colors.amber.withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(8),
                  border: Border.all(color: Colors.amber.withValues(alpha: 0.4)),
                ),
                child: Row(
                  children: [
                    const Icon(Icons.info_outline, color: Colors.amber, size: 18),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        'ملاحظة: تم استثناء $expiredCount كرت منتهي الصلاحية تلقائياً التزاماً بقواعد الاشتراك.',
                        style: const TextStyle(color: Colors.amber, fontSize: 11, height: 1.3),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('إلغاء', style: TextStyle(color: Color(0xFF94A3B8))),
          ),
          ElevatedButton(
            style: ElevatedButton.styleFrom(
              backgroundColor: const Color(0xFF10B981),
              foregroundColor: Colors.white,
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
            ),
            onPressed: () => Navigator.pop(ctx, true),
            child: Text('نعم، تفعيل $activatableCount كرت'),
          ),
        ],
      ),
    );

    if (confirm != true || !mounted) return;

    setState(() => _isActivating = true);
    final messenger = ScaffoldMessenger.of(context);

    final result = await ref
        .read(cardsInventoryProvider.notifier)
        .bulkActivateCards(activatableIds);

    if (!mounted) return;
    setState(() {
      _isActivating = false;
      _selectedCardIds.clear();
      _isSelectionMode = false;
    });

    final success = result['success'] == true;
    final failedCount = (result['failedCount'] as num?)?.toInt() ?? 0;
    final message = result['message']?.toString() ??
        (success ? 'تمت عملية التفعيل بنجاح' : 'فشلت عملية التفعيل');

    if (failedCount > 0) {
      await _showBulkResultDialog(
        title: 'نتائج التفعيل الجماعي',
        summary: message,
        result: result,
        detailKeys: const {'failed': 'فشل التفعيل', 'activated': 'تم التفعيل'},
      );
    } else {
      messenger.showSnackBar(
        SnackBar(
          content: Text(message),
          backgroundColor: success ? const Color(0xFF10B981) : const Color(0xFFEF4444),
          duration: const Duration(seconds: 4),
        ),
      );
    }
  }

  Future<void> _handleBulkDisable(List<CardModel> currentCards) async {
    if (_selectedCardIds.isEmpty || _isDisabling || _isActivating || _isDeleting) return;

    final List<String> disableableIds = [];
    int alreadyDisabledOrExpiredCount = 0;

    for (final id in _selectedCardIds) {
      final card = currentCards.cast<CardModel?>().firstWhere(
            (c) => c?.id == id,
            orElse: () => null,
          );
      if (card != null) {
        if (card.isExpired || card.status == 'EXPIRED' || card.status == 'DISABLED') {
          alreadyDisabledOrExpiredCount++;
        } else {
          disableableIds.add(id);
        }
      } else {
        disableableIds.add(id);
      }
    }

    if (disableableIds.isEmpty) {
      await showDialog<void>(
        context: context,
        builder: (ctx) => AlertDialog(
          backgroundColor: context.bgCard,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
          title: const Row(
            children: [
              Icon(Icons.warning_amber_rounded, color: Colors.amber, size: 24),
              SizedBox(width: 8),
              Text(
                'تعذر التعطيل',
                style: TextStyle(color: Colors.white, fontSize: 16, fontWeight: FontWeight.bold),
              ),
            ],
          ),
          content: Text(
            'الكروت المحددة ($alreadyDisabledOrExpiredCount كرت) معطلة مسبقاً أو منتهية الصلاحية.',
            style: const TextStyle(color: Color(0xFFCBD5E1), fontSize: 13, height: 1.5),
          ),
          actions: [
            ElevatedButton(
              style: ElevatedButton.styleFrom(
                backgroundColor: AppTheme.primary,
                foregroundColor: Colors.white,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
              ),
              onPressed: () => Navigator.pop(ctx),
              child: const Text('حسناً'),
            ),
          ],
        ),
      );
      return;
    }

    final disableableCount = disableableIds.length;
    final confirm = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: context.bgCard,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
        title: Row(
          children: [
            const Icon(Icons.block, color: Color(0xFFF59E0B), size: 24),
            const SizedBox(width: 8),
            Text(
              'تأكيد التعطيل الجماعي',
              style: TextStyle(color: context.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
            ),
          ],
        ),
        content: Text(
          'هل تريد بالتأكيد تعطيل الكروت المحددة وعددها $disableableCount كرت؟\nسيتم تعطيلها على راوتر MikroTik أولاً ثم تحديث حالتها في النظام.',
          style: const TextStyle(color: Color(0xFFCBD5E1), fontSize: 13, height: 1.5),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('إلغاء', style: TextStyle(color: Color(0xFF94A3B8))),
          ),
          ElevatedButton(
            style: ElevatedButton.styleFrom(
              backgroundColor: const Color(0xFFF59E0B),
              foregroundColor: Colors.white,
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
            ),
            onPressed: () => Navigator.pop(ctx, true),
            child: Text('نعم، تعطيل $disableableCount كرت'),
          ),
        ],
      ),
    );

    if (confirm != true || !mounted) return;

    setState(() => _isDisabling = true);
    final messenger = ScaffoldMessenger.of(context);

    final result = await ref
        .read(cardsInventoryProvider.notifier)
        .bulkDisableCards(disableableIds);

    if (!mounted) return;
    setState(() {
      _isDisabling = false;
      _selectedCardIds.clear();
      _isSelectionMode = false;
    });

    final success = result['success'] == true;
    final failedCount = (result['failedCount'] as num?)?.toInt() ?? 0;
    final skippedCount = (result['skippedCount'] as num?)?.toInt() ?? 0;
    final message = result['message']?.toString() ??
        (success ? 'تمت عملية التعطيل بنجاح' : 'فشلت عملية التعطيل');

    if (failedCount > 0 || skippedCount > 0) {
      await _showBulkResultDialog(
        title: 'نتائج التعطيل الجماعي',
        summary: message,
        result: result,
        detailKeys: const {'failed': 'فشل التعطيل', 'skipped': 'تم التجاوز', 'disabled': 'تم التعطيل'},
      );
    } else {
      messenger.showSnackBar(
        SnackBar(
          content: Text(message),
          backgroundColor: success ? const Color(0xFF10B981) : const Color(0xFFEF4444),
          duration: const Duration(seconds: 4),
        ),
      );
    }
  }

  Future<void> _showBulkResultDialog({
    required String title,
    required String summary,
    required Map<String, dynamic> result,
    required Map<String, String> detailKeys,
  }) async {
    final details = result['details'] is Map ? result['details'] as Map : const {};
    await showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: context.bgCard,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
        title: Text(
          title,
          style: TextStyle(color: context.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
        ),
        content: SizedBox(
          width: double.maxFinite,
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  summary,
                  style: const TextStyle(color: Color(0xFFCBD5E1), fontSize: 13, height: 1.5),
                ),
                for (final entry in detailKeys.entries)
                  if (details[entry.key] is List && (details[entry.key] as List).isNotEmpty) ...[
                    const SizedBox(height: 12),
                    Text(
                      '${entry.value} (${(details[entry.key] as List).length}):',
                      style: TextStyle(
                        color: entry.key == 'failed'
                            ? const Color(0xFFEF4444)
                            : (entry.key == 'skipped' ? Colors.amber : const Color(0xFF10B981)),
                        fontSize: 12,
                        fontWeight: FontWeight.bold,
                      ),
                    ),
                    const SizedBox(height: 4),
                    ...(details[entry.key] as List).take(10).map((item) {
                      final m = item is Map ? item : const {};
                      final uname = m['username']?.toString() ?? m['id']?.toString() ?? '';
                      final reason = m['reason']?.toString() ?? m['status']?.toString() ?? '';
                      return Padding(
                        padding: const EdgeInsets.only(bottom: 3),
                        child: Text(
                          reason.isNotEmpty ? '• $uname: $reason' : '• $uname',
                          style: const TextStyle(color: Color(0xFF94A3B8), fontSize: 11),
                        ),
                      );
                    }),
                  ],
              ],
            ),
          ),
        ),
        actions: [
          ElevatedButton(
            style: ElevatedButton.styleFrom(
              backgroundColor: AppTheme.primary,
              foregroundColor: Colors.white,
            ),
            onPressed: () => Navigator.pop(ctx),
            child: const Text('حسناً'),
          ),
        ],
      ),
    );
  }

  @override
  void initState() {
    super.initState();
    // Ensure initial load is triggered
    WidgetsBinding.instance.addPostFrameCallback((_) {
      ref.read(cardsInventoryProvider.notifier).loadInventory();
    });
  }

  @override
  void dispose() {
    _debounceTimer?.cancel();
    _searchController.dispose();
    super.dispose();
  }

  void _onSearchChanged(String value) {
    _debounceTimer?.cancel();
    setState(() {
      if (_selectedStatus == 'ROUTER') {
        _routerPage = 1;
      }
    });
    _debounceTimer = Timer(const Duration(milliseconds: 350), () {
      if (mounted) {
        if (_selectedStatus == 'ROUTER') {
          setState(() {
            _routerPage = 1;
          });
          return;
        }
        ref.read(cardsInventoryProvider.notifier).loadInventory(
              search: value.trim(),
              status: _selectedStatus,
              page: 1,
            );
      }
    });
  }

  void _clearSearch() {
    _searchController.clear();
    _debounceTimer?.cancel();
    if (_selectedStatus == 'ROUTER') {
      setState(() {
        _routerPage = 1;
      });
      return;
    }
    ref.read(cardsInventoryProvider.notifier).loadInventory(
          search: '',
          status: _selectedStatus,
          page: 1,
        );
    setState(() {});
  }

  void _onStatusChanged(String statusKey) {
    if (_selectedStatus == statusKey) return;
    setState(() {
      _selectedStatus = statusKey;
      _routerPage = 1;
      _selectedCardIds.clear();
      _isSelectionMode = false;
    });
    if (statusKey == 'ROUTER') {
      ref.read(routerHotspotCardsProvider.notifier).refresh(showLoading: true, fullDetails: true);
    } else {
      ref.read(cardsInventoryProvider.notifier).loadInventory(
            search: _searchController.text.trim(),
            status: statusKey,
            page: 1,
          );
    }
  }

  Future<void> _handleRefresh() async {
    if (_selectedStatus == 'ROUTER') {
      await Future.wait([
        ref.read(routerHotspotCardsProvider.notifier).refresh(showLoading: true, fullDetails: true),
        ref.read(cardsInventoryProvider.notifier).refresh(),
      ]);
    } else {
      await ref.read(cardsInventoryProvider.notifier).refresh();
    }
  }

  void _onPageChanged(int page) {
    if (ref.read(cardsInventoryProvider).isLoading) return;
    ref.read(cardsInventoryProvider.notifier).loadInventory(
          page: page,
        );
  }

  void _toggleSelectionMode() {
    setState(() {
      _isSelectionMode = !_isSelectionMode;
      if (!_isSelectionMode) {
        _selectedCardIds.clear();
      }
    });
  }

  void _toggleCardSelection(String cardId) {
    setState(() {
      if (_selectedCardIds.contains(cardId)) {
        _selectedCardIds.remove(cardId);
      } else {
        _selectedCardIds.add(cardId);
      }
    });
  }

  void _toggleSelectAllVisible(List<CardModel> visibleCards) {
    setState(() {
      final allVisibleIds = visibleCards.map((c) => c.id).toSet();
      final hasAll = allVisibleIds.isNotEmpty && allVisibleIds.every((id) => _selectedCardIds.contains(id));
      if (hasAll) {
        _selectedCardIds.clear();
      } else {
        _selectedCardIds.addAll(allVisibleIds);
      }
    });
  }

  Future<void> _selectAllMatchingCards(CardsInventoryState state) async {
    if (_isLoadingAllMatchingIds) return;
    setState(() => _isLoadingAllMatchingIds = true);
    final allIds = await ref.read(cardsInventoryProvider.notifier).fetchAllMatchingCardIds(
          search: _searchController.text.trim(),
          status: _selectedStatus,
        );
    if (!mounted) return;
    setState(() {
      _isLoadingAllMatchingIds = false;
      if (allIds.isNotEmpty) {
        _selectedCardIds.addAll(allIds);
      } else {
        _selectedCardIds.addAll(state.cards.map((c) => c.id));
      }
    });
  }

  Future<void> _handleBulkDelete(List<CardModel> currentCards) async {
    if (_selectedCardIds.isEmpty || _isDeleting || _isActivating) return;

    // Classify selected cards into deletable and sold
    final List<String> deletableIds = [];
    int soldCount = 0;

    for (final id in _selectedCardIds) {
      final card = currentCards.cast<CardModel?>().firstWhere(
            (c) => c?.id == id,
            orElse: () => null,
          );
      if (card != null) {
        if (card.status == 'SOLD' || card.soldAt != null) {
          soldCount++;
        } else {
          deletableIds.add(id);
        }
      } else {
        // Card is on another page; check current filter
        if (_selectedStatus == 'SOLD') {
          soldCount++;
        } else {
          deletableIds.add(id);
        }
      }
    }

    if (deletableIds.isEmpty) {
      await showDialog<void>(
        context: context,
        builder: (ctx) => AlertDialog(
          backgroundColor: context.bgCard,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
          title: const Row(
            children: [
              Icon(Icons.shield_outlined, color: Colors.amber, size: 24),
              SizedBox(width: 8),
              Text(
                'حماية السجلات المالية',
                style: TextStyle(color: Colors.white, fontSize: 16, fontWeight: FontWeight.bold),
              ),
            ],
          ),
          content: Text(
            'لا يمكن حذف الكروت المحددة لأن جميعها ($soldCount كرت) هي كروت مباعة ومسجلة في القيود والفواتير المالية. لحماية السجلات المحاسبية والامتثال المالي، يمنع حذف الكروت المباعة. يمكنك حذف الكروت المتاحة أو المعطلة فقط.',
            style: const TextStyle(color: Color(0xFFCBD5E1), fontSize: 13, height: 1.5),
          ),
          actions: [
            ElevatedButton(
              style: ElevatedButton.styleFrom(
                backgroundColor: AppTheme.primary,
                foregroundColor: Colors.white,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
              ),
              onPressed: () => Navigator.pop(ctx),
              child: const Text('حسناً'),
            ),
          ],
        ),
      );
      return;
    }

    final deletableCount = deletableIds.length;

    final confirm = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: context.bgCard,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
        title: Row(
          children: [
            const Icon(Icons.delete_sweep_rounded, color: Color(0xFFEF4444), size: 24),
            const SizedBox(width: 8),
            Text(
              'تأكيد الحذف الجماعي',
              style: TextStyle(color: context.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
            ),
          ],
        ),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              'هل تريد بالتأكيد حذف الكروت المحددة وعددها $deletableCount كرت؟\nسيتم حذفها من النظام ومزامنة الحذف مع راوتر MikroTik.',
              style: const TextStyle(color: Color(0xFFCBD5E1), fontSize: 13, height: 1.5),
            ),
            if (soldCount > 0) ...[
              const SizedBox(height: 10),
              Container(
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: Colors.amber.withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(8),
                  border: Border.all(color: Colors.amber.withValues(alpha: 0.4)),
                ),
                child: Row(
                  children: [
                    const Icon(Icons.info_outline, color: Colors.amber, size: 18),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        'تنبيه: تم استثناء $soldCount كرت مباع تلقائياً لحماية السجلات المالية والمحاسبية.',
                        style: const TextStyle(color: Colors.amber, fontSize: 11, height: 1.3),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('إلغاء', style: TextStyle(color: Color(0xFF94A3B8))),
          ),
          ElevatedButton(
            style: ElevatedButton.styleFrom(
              backgroundColor: const Color(0xFFEF4444),
              foregroundColor: Colors.white,
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
            ),
            onPressed: () => Navigator.pop(ctx, true),
            child: Text('نعم، حذف $deletableCount كرت'),
          ),
        ],
      ),
    );

    if (confirm != true || !mounted) return;

    setState(() => _isDeleting = true);
    final messenger = ScaffoldMessenger.of(context);

    final result = await ref
        .read(cardsInventoryProvider.notifier)
        .bulkDeleteCards(deletableIds);

    if (!mounted) return;
    setState(() {
      _isDeleting = false;
      _selectedCardIds.clear();
      _isSelectionMode = false;
    });

    final success = result['success'] == true;
    final failedCount = (result['failedCount'] as num?)?.toInt() ?? 0;
    final pendingCount = (result['pendingCount'] as num?)?.toInt() ?? 0;
    final skippedCount = (result['skippedCount'] as num?)?.toInt() ?? 0;
    final message = result['message']?.toString() ??
        (success ? 'تم تنفيذ عملية الحذف بنجاح' : 'فشلت عملية الحذف');

    if (failedCount > 0 || pendingCount > 0 || skippedCount > 0) {
      await _showBulkResultDialog(
        title: 'نتائج الحذف الجماعي',
        summary: message,
        result: result,
        detailKeys: const {'failed': 'فشل الحذف', 'skipped': 'تم الاستثناء'},
      );
    } else {
      messenger.showSnackBar(
        SnackBar(
          content: Text(message),
          backgroundColor: success ? const Color(0xFF10B981) : const Color(0xFFEF4444),
          duration: const Duration(seconds: 4),
        ),
      );
    }
  }

  Future<void> _handleDeleteSingleCard(CardModel card) async {
    if (card.status == 'SOLD') {
      showDialog(
        context: context,
        builder: (ctx) => AlertDialog(
          backgroundColor: context.bgCard,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
          title: Row(
            children: [
              const Icon(Icons.shield_outlined, color: Colors.amber, size: 22),
              const SizedBox(width: 8),
              Text(
                'حماية السجلات المالية',
                style: TextStyle(color: context.textPrimary, fontSize: 15, fontWeight: FontWeight.bold),
              ),
            ],
          ),
          content: const Text(
            'لا يمكن حذف هذا الكرت لأنه مباع ومرتبط بسجلات مبيعات وقيود محاسبية في النظام.',
            style: TextStyle(color: Color(0xFFCBD5E1), fontSize: 13, height: 1.4),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('حسناً', style: TextStyle(color: AppTheme.primary)),
            ),
          ],
        ),
      );
      return;
    }

    final confirm = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: context.bgCard,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
        title: Row(
          children: [
            const Icon(Icons.delete_outline, color: Color(0xFFEF4444), size: 22),
            const SizedBox(width: 8),
            Text(
              'حذف الكرت نهائياً',
              style: TextStyle(color: context.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
            ),
          ],
        ),
        content: Text(
          'هل تريد بالتأكيد حذف الكرت "${card.username}" نهائياً من قاعدة البيانات وإزالته من راوتر MikroTik؟\nلا يمكن التراجع عن هذا الإجراء.',
          style: const TextStyle(color: Color(0xFFCBD5E1), fontSize: 13, height: 1.4),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('إلغاء', style: TextStyle(color: Color(0xFF94A3B8))),
          ),
          ElevatedButton(
            style: ElevatedButton.styleFrom(
              backgroundColor: const Color(0xFFEF4444),
              foregroundColor: Colors.white,
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
            ),
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('نعم، حذف نهائي'),
          ),
        ],
      ),
    );

    if (confirm != true || !mounted) return;

    final messenger = ScaffoldMessenger.of(context);
    final result = await ref.read(cardsInventoryProvider.notifier).deleteCard(card.id);

    if (!mounted) return;
    final success = result['success'] == true;
    final msg = result['message']?.toString() ?? (success ? 'تم حذف الكرت بنجاح' : 'فشل حذف الكرت');

    messenger.showSnackBar(
      SnackBar(
        content: Text(msg),
        backgroundColor: success ? const Color(0xFF10B981) : const Color(0xFFEF4444),
      ),
    );
  }

  Future<void> _toggleCardStatus(CardModel card) async {
    final bool isCurrentlyDisabled = (card.status == 'DISABLED' || card.status == 'CANCELLED');
    final String targetStatus = isCurrentlyDisabled ? 'AVAILABLE' : 'DISABLED';
    final String actionTitle = isCurrentlyDisabled ? 'إعادة تفعيل الكرت' : 'إلغاء وتعطيل الكرت';
    final String actionMessage = isCurrentlyDisabled
        ? 'هل تريد إعادة تفعيل الكرت "${card.username}" ليصبح متاحاً للبيع مرة أخرى؟'
        : 'هل أنت متأكد من تعطيل الكرت "${card.username}"؟ لن يتمكن العميل من استخدامه أو بيعه.';

    final confirm = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: context.bgCard,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
        title: Row(
          children: [
            Icon(
              isCurrentlyDisabled ? Icons.check_circle_outline : Icons.warning_amber_rounded,
              color: isCurrentlyDisabled ? const Color(0xFF10B981) : const Color(0xFFEF4444),
            ),
            const SizedBox(width: 8),
            Text(
              actionTitle,
              style: TextStyle(color: context.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
            ),
          ],
        ),
        content: Text(
          actionMessage,
          style: const TextStyle(color: Color(0xFFCBD5E1), fontSize: 13, height: 1.5),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('تراجع', style: TextStyle(color: Color(0xFF94A3B8))),
          ),
          ElevatedButton(
            style: ElevatedButton.styleFrom(
              backgroundColor: isCurrentlyDisabled ? const Color(0xFF10B981) : const Color(0xFFEF4444),
              foregroundColor: Colors.white,
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
            ),
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(isCurrentlyDisabled ? 'نعم، تفعيل' : 'نعم، إلغاء وتعطيل'),
          ),
        ],
      ),
    );

    if (confirm == true && mounted) {
      final messenger = ScaffoldMessenger.of(context);
      final res = await ref
          .read(cardsInventoryProvider.notifier)
          .updateCardStatusDetailed(card.id, targetStatus);
      final success = res['success'] == true;

      if (mounted) {
        messenger.showSnackBar(
          SnackBar(
            content: Text(
              success
                  ? (isCurrentlyDisabled ? 'تمت إعادة تفعيل الكرت بنجاح على الراوتر والنظام' : 'تم تعطيل الكرت بنجاح على الراوتر والنظام')
                  : (res['message']?.toString() ?? 'فشل تعديل حالة الكرت، يرجى المحاولة مرة أخرى'),
            ),
            backgroundColor: success ? const Color(0xFF10B981) : const Color(0xFFEF4444),
          ),
        );
      }
    }
  }

  void _showCardDetailsDialog(CardModel card) {
    showDialog(
      context: context,
      builder: (ctx) => _CardDetailsDialog(card: card),
    );
  }

  @override
  Widget build(BuildContext context) {
    final state = ref.watch(cardsInventoryProvider);

    return Scaffold(
      backgroundColor: context.bgScaffold,
      appBar: AppBar(
        backgroundColor: context.bgCard,
        elevation: 0,
        leading: _isSelectionMode
            ? IconButton(
                icon: Icon(Icons.close, color: context.textPrimary),
                onPressed: _toggleSelectionMode,
                tooltip: 'إلغاء وضع التحديد',
              )
            : null,
        title: _isSelectionMode
            ? Text(
                'تم تحديد ${_selectedCardIds.length} كرت',
                style: TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.bold,
                  color: context.textPrimary,
                ),
              )
            : Row(
                children: [
                  Container(
                    padding: const EdgeInsets.all(6),
                    decoration: BoxDecoration(
                      color: const Color(0xFF3B82F6).withValues(alpha: 0.2),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: const Icon(Icons.inventory_2, color: Color(0xFF60A5FA), size: 22),
                  ),
                  const SizedBox(width: 10),
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'الكروت',
                        style: TextStyle(
                          fontSize: 16,
                          fontWeight: FontWeight.bold,
                          color: context.textPrimary,
                        ),
                      ),
                      Text(
                        'إدارة كروت Hotspot، تتبع الحالات، والبحث المتقدم',
                        style: TextStyle(fontSize: 11, color: context.textSecondary),
                      ),
                    ],
                  ),
                ],
              ),
        actions: [
          if (_isSelectionMode) ...[
            IconButton(
              icon: Icon(
                _selectedCardIds.isNotEmpty &&
                        ((state.totalMatching > 0 && _selectedCardIds.length >= state.totalMatching) ||
                            (state.cards.isNotEmpty && state.cards.every((c) => _selectedCardIds.contains(c.id))))
                    ? Icons.deselect
                    : Icons.select_all,
                color: AppTheme.primary,
              ),
              onPressed: () {
                final hasAllVisible = state.cards.isNotEmpty && state.cards.every((c) => _selectedCardIds.contains(c.id));
                final hasAllTotal = state.totalMatching > 0 && _selectedCardIds.length >= state.totalMatching;
                if (hasAllTotal || hasAllVisible) {
                  setState(() => _selectedCardIds.clear());
                } else {
                  _toggleSelectAllVisible(state.cards);
                }
              },
              tooltip: 'تحديد / إلغاء تحديد الكل',
            ),
            if (_selectedCardIds.isNotEmpty) ...[
              IconButton(
                icon: const Icon(Icons.bolt_rounded, color: Color(0xFF10B981)),
                onPressed: (_isActivating || _isDisabling || _isDeleting) ? null : () => _handleBulkActivate(state.cards),
                tooltip: 'تفعيل المحدد (${_selectedCardIds.length})',
              ),
              IconButton(
                icon: const Icon(Icons.block, color: Color(0xFFF59E0B)),
                onPressed: (_isActivating || _isDisabling || _isDeleting) ? null : () => _handleBulkDisable(state.cards),
                tooltip: 'تعطيل المحدد (${_selectedCardIds.length})',
              ),
              IconButton(
                icon: const Icon(Icons.delete_sweep, color: Color(0xFFEF4444)),
                onPressed: (_isActivating || _isDisabling || _isDeleting) ? null : () => _handleBulkDelete(state.cards),
                tooltip: 'حذف المحدد (${_selectedCardIds.length})',
              ),
            ],
          ] else ...[
            if (_selectedStatus != 'ROUTER')
              IconButton(
                onPressed: _toggleSelectionMode,
                icon: const Icon(Icons.checklist_rtl_rounded, color: AppTheme.primary),
                tooltip: 'تحديد كروت متعددة للعمليات الجماعية',
              ),
            IconButton(
              onPressed: _handleRefresh,
              icon: const Icon(Icons.refresh, color: Color(0xFF94A3B8)),
              tooltip: 'تحديث الكروت',
            ),
          ],
        ],
      ),
      bottomNavigationBar: (_isSelectionMode && _selectedCardIds.isNotEmpty)
          ? Container(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
              decoration: BoxDecoration(
                color: context.bgCard,
                border: Border(top: BorderSide(color: context.borderColor)),
                boxShadow: [
                  BoxShadow(
                    color: Colors.black.withValues(alpha: 0.3),
                    blurRadius: 10,
                    offset: const Offset(0, -3),
                  ),
                ],
              ),
              child: SafeArea(
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        'المحدد: ${_selectedCardIds.length} كرت',
                        style: const TextStyle(
                          color: Colors.white,
                          fontWeight: FontWeight.bold,
                          fontSize: 12,
                        ),
                      ),
                    ),
                    ElevatedButton.icon(
                      style: ElevatedButton.styleFrom(
                        backgroundColor: const Color(0xFF10B981),
                        foregroundColor: Colors.white,
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
                        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                      ),
                      onPressed: (_isActivating || _isDisabling || _isDeleting) ? null : () => _handleBulkActivate(state.cards),
                      icon: _isActivating
                          ? const SizedBox(
                              width: 14,
                              height: 14,
                              child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                            )
                          : const Icon(Icons.bolt_rounded, size: 16),
                      label: Text(_isActivating ? 'جارٍ...' : 'تفعيل المحدد', style: const TextStyle(fontSize: 12)),
                    ),
                    const SizedBox(width: 6),
                    ElevatedButton.icon(
                      style: ElevatedButton.styleFrom(
                        backgroundColor: const Color(0xFFF59E0B),
                        foregroundColor: Colors.white,
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
                        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                      ),
                      onPressed: (_isActivating || _isDisabling || _isDeleting) ? null : () => _handleBulkDisable(state.cards),
                      icon: _isDisabling
                          ? const SizedBox(
                              width: 14,
                              height: 14,
                              child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                            )
                          : const Icon(Icons.block, size: 16),
                      label: Text(_isDisabling ? 'جارٍ...' : 'تعطيل', style: const TextStyle(fontSize: 12)),
                    ),
                    const SizedBox(width: 6),
                    ElevatedButton.icon(
                      style: ElevatedButton.styleFrom(
                        backgroundColor: const Color(0xFFEF4444),
                        foregroundColor: Colors.white,
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
                        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                      ),
                      onPressed: (_isActivating || _isDisabling || _isDeleting) ? null : () => _handleBulkDelete(state.cards),
                      icon: _isDeleting
                          ? const SizedBox(
                              width: 14,
                              height: 14,
                              child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                            )
                          : const Icon(Icons.delete_sweep, size: 16),
                      label: Text(_isDeleting ? 'جارٍ...' : 'حذف المحدد', style: const TextStyle(fontSize: 12)),
                    ),
                  ],
                ),
              ),
            )
          : null,
      body: RefreshIndicator(
        onRefresh: _handleRefresh,
        color: AppTheme.primary,
        backgroundColor: context.bgCard,
        child: Column(
          children: [
            // Search Input with Debounce & Clear
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 6),
              child: TextField(
                controller: _searchController,
                style: TextStyle(color: context.textPrimary, fontSize: 14),
                decoration: InputDecoration(
                  hintText: 'بحث بالرمز، الرقم التسلسلي، أو الباقة...',
                  hintStyle: TextStyle(color: context.textSecondary, fontSize: 13),
                  prefixIcon: const Icon(Icons.search, color: AppTheme.primary),
                  suffixIcon: _searchController.text.isNotEmpty
                      ? IconButton(
                          icon: Icon(Icons.clear, color: context.textSecondary, size: 18),
                          onPressed: _clearSearch,
                        )
                      : null,
                  filled: true,
                  fillColor: context.bgCard,
                  border: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(12),
                    borderSide: BorderSide(color: context.borderColor),
                  ),
                  enabledBorder: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(12),
                    borderSide: BorderSide(color: context.borderColor),
                  ),
                  focusedBorder: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(12),
                    borderSide: const BorderSide(color: AppTheme.primary),
                  ),
                  contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
                ),
                onChanged: _onSearchChanged,
              ),
            ),

            // Horizontal Status Filter Chips with Dynamic Counts
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
              child: Row(
                children: _statusFilters.map((f) {
                  final key = f['key']!;
                  final isSelected = _selectedStatus == key;

                  // Label with badge count
                  String countSuffix = '';
                  if (key == 'ALL') {
                    countSuffix = ' (${state.totalInventory})';
                  } else if (key == 'AVAILABLE') {
                    countSuffix = ' (${state.availableCount})';
                  } else if (key == 'SOLD') {
                    countSuffix = ' (${state.soldCount})';
                  } else if (key == 'ACTIVE') {
                    countSuffix = ' (${state.activeCount})';
                  } else if (key == 'DISABLED') {
                    countSuffix = ' (${state.disabledCount})';
                  } else if (key == 'ROUTER') {
                    final routerCount = ref.watch(routerCardsCountProvider);
                    countSuffix = ' ($routerCount)';
                  }

                  return Padding(
                    padding: const EdgeInsets.only(left: 8.0),
                    child: FilterChip(
                      label: Text('${f['label']!}$countSuffix'),
                      selected: isSelected,
                      selectedColor: AppTheme.primary,
                      backgroundColor: context.bgCard,
                      labelStyle: TextStyle(
                        color: isSelected ? Colors.white : context.textSecondary,
                        fontWeight: isSelected ? FontWeight.bold : FontWeight.normal,
                        fontSize: 12,
                      ),
                      onSelected: (_) => _onStatusChanged(key),
                    ),
                  );
                }).toList(),
              ),
            ),

            // Live Counters & Inventory Breakdown Strip (for DB tabs)
            if (_selectedStatus != 'ROUTER')
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
                child: Container(
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                  decoration: BoxDecoration(
                    color: context.bgCard,
                    borderRadius: BorderRadius.circular(10),
                    border: Border.all(color: context.borderColor, width: 0.8),
                  ),
                  child: Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      Row(
                        children: [
                          Icon(Icons.filter_list, size: 14, color: context.textSecondary),
                          const SizedBox(width: 4),
                          Text(
                            'عدد النتائج: ${state.totalMatching} كرت',
                            style: TextStyle(
                              color: context.textPrimary,
                              fontSize: 12,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ],
                      ),
                      Row(
                        children: [
                          const Icon(Icons.storage_rounded, size: 14, color: AppTheme.primary),
                          const SizedBox(width: 4),
                          Text(
                            'إجمالي الكروت: ${state.totalInventory} كرت',
                            style: const TextStyle(
                              color: AppTheme.primary,
                              fontSize: 12,
                              fontWeight: FontWeight.bold,
                            ),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
              ),

            // Smart Bulk Selection Banner across pages
            if (_isSelectionMode && _selectedCardIds.isNotEmpty && state.totalMatching > state.cards.length)
              Container(
                margin: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
                decoration: BoxDecoration(
                  color: AppTheme.primary.withValues(alpha: 0.3),
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: AppTheme.primary.withValues(alpha: 0.4)),
                ),
                child: Row(
                  children: [
                    const Icon(Icons.info_outline, color: AppTheme.primary, size: 16),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        _selectedCardIds.length >= state.totalMatching
                            ? 'تم تحديد جميع النتائج (${_selectedCardIds.length} كرت)'
                            : 'تم تحديد ${_selectedCardIds.length} كرت في هذه الصفحة',
                        style: const TextStyle(color: Colors.white, fontSize: 12),
                      ),
                    ),
                    if (_selectedCardIds.length < state.totalMatching)
                      TextButton(
                        onPressed: _isLoadingAllMatchingIds ? null : () => _selectAllMatchingCards(state),
                        child: _isLoadingAllMatchingIds
                            ? const SizedBox(
                                width: 14,
                                height: 14,
                                child: CircularProgressIndicator(strokeWidth: 2, color: AppTheme.primary),
                              )
                            : Text(
                                'تحديد جميع النتائج (${state.totalMatching})',
                                style: const TextStyle(
                                  color: AppTheme.primary,
                                  fontWeight: FontWeight.bold,
                                  fontSize: 12,
                                ),
                              ),
                      )
                    else
                      TextButton(
                        onPressed: () => setState(() => _selectedCardIds.clear()),
                        child: const Text(
                          'إلغاء التحديد',
                          style: TextStyle(color: Color(0xFFEF4444), fontSize: 12),
                        ),
                      ),
                  ],
                ),
              ),

            // Slim linear loading indicator for background searching
            if (state.isLoading && state.cards.isNotEmpty)
              LinearProgressIndicator(
                backgroundColor: context.bgCardAlt,
                valueColor: AlwaysStoppedAnimation<Color>(AppTheme.primary),
                minHeight: 2,
              ),

            // Main Content Area: Cards List or Specific States
            Expanded(
              child: _buildBody(state),
            ),

            // Pagination Controls (when more than 1 page exists on DB tabs)
            if (_selectedStatus != 'ROUTER' && state.totalPages > 1) _buildPaginationBar(state),
          ],
        ),
      ),
    );
  }

  Widget _buildBody(CardsInventoryState state) {
    // 0. Live MikroTik Router Cards view (independent of DB cards list state)
    if (_selectedStatus == 'ROUTER') {
      return _buildRouterCardsView();
    }

    // 1. Initial Full Loading State
    if (state.isLoading && state.cards.isEmpty) {
      return const Center(
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            CircularProgressIndicator(
              valueColor: AlwaysStoppedAnimation<Color>(AppTheme.primary),
            ),
            SizedBox(height: 16),
            Text(
              'جارٍ جلب الكروت الفعلية...',
              style: TextStyle(color: Color(0xFF94A3B8), fontSize: 13),
            ),
          ],
        ),
      );
    }

    // 2. Error State
    if (state.errorMessage != null && state.cards.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 24),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              const Icon(Icons.cloud_off_rounded, size: 54, color: Color(0xFFEF4444)),
              const SizedBox(height: 14),
              Text(
                'تعذر تحميل الكروت',
                style: TextStyle(color: context.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
              ),
              const SizedBox(height: 6),
              Text(
                state.errorMessage!,
                textAlign: TextAlign.center,
                style: const TextStyle(color: Color(0xFF94A3B8), fontSize: 13),
              ),
              const SizedBox(height: 18),
              ElevatedButton.icon(
                style: ElevatedButton.styleFrom(
                  backgroundColor: AppTheme.primary,
                  foregroundColor: Colors.white,
                  padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 10),
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                ),
                onPressed: () => ref.read(cardsInventoryProvider.notifier).loadInventory(),
                icon: const Icon(Icons.refresh, size: 18),
                label: const Text('إعادة المحاولة'),
              ),
            ],
          ),
        ),
      );
    }

    // 3. True Empty Inventory (No cards at all in the tenant DB)
    if (state.totalInventory == 0 && _searchController.text.isEmpty && _selectedStatus == 'ALL') {
      return Center(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 24),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Container(
                padding: const EdgeInsets.all(20),
                decoration: BoxDecoration(
                  color: context.bgCard,
                  shape: BoxShape.circle,
                  border: Border.all(color: context.borderColor),
                ),
                child: const Icon(Icons.inventory_2_outlined, size: 48, color: Color(0xFF64748B)),
              ),
              const SizedBox(height: 16),
              Text(
                'لا توجد كروت مسجلة في النظام حتى الآن',
                style: TextStyle(color: context.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
              ),
              const SizedBox(height: 8),
              const Text(
                'يمكنك البدء بتوليد دفعة كروت جديدة وتخصيص الباقات والثيمات عبر إنشاء كروت.',
                textAlign: TextAlign.center,
                style: TextStyle(color: Color(0xFF94A3B8), fontSize: 13),
              ),
              const SizedBox(height: 20),
              ElevatedButton.icon(
                style: ElevatedButton.styleFrom(
                  backgroundColor: const Color(0xFF10B981),
                  foregroundColor: Colors.white,
                  padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 12),
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                ),
                onPressed: () {
                  Navigator.push(
                    context,
                    MaterialPageRoute(builder: (_) => const CardStudioScreen()),
                  );
                },
                icon: const Icon(Icons.add_card, size: 18),
                label: const Text('الانتقال إلى إنشاء كروت'),
              ),
            ],
          ),
        ),
      );
    }

    // 4. Search Filter returned 0 results
    if (state.cards.isEmpty && _searchController.text.isNotEmpty) {
      return Center(
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const Icon(Icons.search_off_rounded, size: 52, color: Color(0xFF64748B)),
            const SizedBox(height: 12),
            Text(
              'لا توجد كروت مطابقة لمعايير البحث',
              style: TextStyle(color: context.textPrimary, fontSize: 15, fontWeight: FontWeight.bold),
            ),
            const SizedBox(height: 6),
            Text(
              'لم يتم العثور على نتائج تطابق "${_searchController.text.trim()}"',
              style: const TextStyle(color: Color(0xFF94A3B8), fontSize: 13),
            ),
            const SizedBox(height: 14),
            OutlinedButton.icon(
              style: OutlinedButton.styleFrom(
                foregroundColor: AppTheme.primary,
                side: const BorderSide(color: AppTheme.primary),
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
              ),
              onPressed: _clearSearch,
              icon: const Icon(Icons.clear, size: 16),
              label: const Text('مسح البحث'),
            ),
          ],
        ),
      );
    }

    // 5. Specific Status Filter returned 0 results
    if (state.cards.isEmpty && _selectedStatus != 'ALL') {
      final currentFilterLabel = _statusFilters
          .firstWhere((f) => f['key'] == _selectedStatus, orElse: () => {'label': 'المحددة'})['label'];

      return Center(
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const Icon(Icons.filter_alt_off_rounded, size: 52, color: Color(0xFF64748B)),
            const SizedBox(height: 12),
            Text(
              'لا توجد كروت بحالة ($currentFilterLabel)',
              style: TextStyle(color: context.textPrimary, fontSize: 15, fontWeight: FontWeight.bold),
            ),
            const SizedBox(height: 6),
            const Text(
              'جرّب التبديل إلى فلتر (الكل) لاستعراض جميع الكروت',
              style: TextStyle(color: Color(0xFF94A3B8), fontSize: 13),
            ),
            const SizedBox(height: 14),
            OutlinedButton(
              style: OutlinedButton.styleFrom(
                foregroundColor: AppTheme.primary,
                side: const BorderSide(color: AppTheme.primary),
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
              ),
              onPressed: () => _onStatusChanged('ALL'),
              child: const Text('عرض الكل'),
            ),
          ],
        ),
      );
    }

    // 6. Regular Cards List
    return ListView.builder(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
      itemCount: state.cards.length,
      itemBuilder: (ctx, idx) => _buildCardTile(state.cards[idx]),
    );
  }

  Widget _buildRouterCardsView() {
    final routerCardsAsync = ref.watch(routerHotspotCardsProvider);
    return routerCardsAsync.when(
      data: (rawRouterCards) {
        final rCards = rawRouterCards.where((c) => c['_placeholder'] != true).toList();
        if (rawRouterCards.isNotEmpty && rCards.isEmpty) {
          // Placeholder count-only items: trigger full load once instead of spinning forever
          Future.microtask(() => ref
              .read(routerHotspotCardsProvider.notifier)
              .refresh(showLoading: true, fullDetails: true));
          return const Center(child: CircularProgressIndicator());
        }
        final query = _searchController.text.trim().toLowerCase();
        final filtered = query.isEmpty
            ? rCards
            : rCards.where((c) {
                final name = (c['name'] ?? '').toString().toLowerCase();
                final prof = (c['profile'] ?? '').toString().toLowerCase();
                final comm = (c['comment'] ?? '').toString().toLowerCase();
                return name.contains(query) || prof.contains(query) || comm.contains(query);
              }).toList();

        if (filtered.isEmpty) {
          if (query.isNotEmpty) {
            return Center(
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  const Icon(Icons.search_off_rounded, size: 52, color: Color(0xFF64748B)),
                  const SizedBox(height: 12),
                  Text(
                    'لم يتم العثور على كروت في الراوتر تطابق "$query"',
                    style: const TextStyle(color: Color(0xFF94A3B8), fontSize: 13),
                  ),
                  const SizedBox(height: 14),
                  OutlinedButton.icon(
                    onPressed: _clearSearch,
                    icon: const Icon(Icons.clear, size: 16),
                    label: const Text('مسح البحث'),
                  ),
                ],
              ),
            );
          }
          return Center(
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                const Icon(Icons.memory_rounded, size: 52, color: Color(0xFF64748B)),
                const SizedBox(height: 12),
                Text(
                  'لا توجد كروت مسجلة في ذاكرة الراوتر حالياً',
                  style: TextStyle(color: context.textPrimary, fontSize: 15, fontWeight: FontWeight.bold),
                ),
                const SizedBox(height: 6),
                const Text(
                  'تأكد من اتصال الراوتر وتشغيل الهوتسبوت',
                  style: TextStyle(color: Color(0xFF94A3B8), fontSize: 13),
                ),
                const SizedBox(height: 14),
                ElevatedButton.icon(
                  onPressed: () => ref.read(routerHotspotCardsProvider.notifier).refresh(showLoading: true, fullDetails: true),
                  icon: const Icon(Icons.refresh, size: 16),
                  label: const Text('تحديث كروت الراوتر'),
                ),
              ],
            ),
          );
        }

        final totalRouterPages = (filtered.length / _routerPageSize).ceil().clamp(1, 9999);
        final safePage = _routerPage.clamp(1, totalRouterPages);
        final startIdx = (safePage - 1) * _routerPageSize;
        final endIdx = (startIdx + _routerPageSize) > filtered.length
            ? filtered.length
            : (startIdx + _routerPageSize);
        final pageCards = filtered.sublist(startIdx, endIdx);

        final appSyncedCount = rCards.where((c) => c['source'] == 'APP').length;
        final routerOnlyCount = rCards.where((c) => c['source'] == 'ROUTER_ONLY').length;
        final missingOnRouterCount = rCards.where((c) => c['syncState'] == 'DB_ONLY_MISSING_ON_ROUTER').length;
        final onlineCount = rCards.where((c) => c['isOnline'] == true).length;

        return Column(
          children: [
            Container(
              margin: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
              decoration: BoxDecoration(
                color: AppTheme.primary.withValues(alpha: 0.08),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: AppTheme.primary.withValues(alpha: 0.2)),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      const Icon(Icons.memory_rounded, size: 18, color: AppTheme.primary),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          'كروت الراوتر والمقارنة: ${filtered.length} كرت${query.isNotEmpty ? ' (نتائج البحث)' : ''}',
                          style: const TextStyle(fontSize: 12, fontWeight: FontWeight.bold, color: AppTheme.primary),
                        ),
                      ),
                      IconButton(
                        icon: const Icon(Icons.refresh, size: 18, color: AppTheme.primary),
                        tooltip: 'تحديث من الراوتر',
                        padding: EdgeInsets.zero,
                        constraints: const BoxConstraints(),
                        onPressed: () => ref.read(routerHotspotCardsProvider.notifier).refresh(showLoading: true, fullDetails: true),
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'من التطبيق: $appSyncedCount • خارجي: $routerOnlyCount • مفقود من الراوتر: $missingOnRouterCount • متصل: $onlineCount',
                    style: const TextStyle(fontSize: 11, color: Color(0xFF94A3B8)),
                  ),
                ],
              ),
            ),
            Expanded(
              child: ListView.builder(
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
                itemCount: pageCards.length,
                itemBuilder: (ctx, idx) {
                  final rCard = pageCards[idx];
                  final name = rCard['name']?.toString() ?? 'بدون اسم';
                  final prof = rCard['profile']?.toString() ?? 'default';
                  final comm = rCard['comment']?.toString() ?? '';
                  final email = rCard['email']?.toString() ?? '';
                  final disabled = rCard['disabled'] == true || rCard['disabled'] == 'true';
                  final isOnline = rCard['isOnline'] == true;
                  final source = rCard['source']?.toString() ?? 'ROUTER_ONLY';
                  final syncState = rCard['syncState']?.toString() ?? 'ROUTER_ONLY';
                  final dbStatus = rCard['dbStatus']?.toString();

                  String sourceLabel = 'من الراوتر فقط (خارجي)';
                  Color sourceColor = const Color(0xFFA855F7);
                  if (syncState == 'DB_ONLY_MISSING_ON_ROUTER') {
                    sourceLabel = 'في التطبيق فقط • مفقود من الراوتر';
                    sourceColor = const Color(0xFFEF4444);
                  } else if (source == 'APP') {
                    if (syncState == 'MISMATCH_STATUS') {
                      sourceLabel = 'تعارض حالة (القاعدة: ${dbStatus ?? '-'})';
                      sourceColor = Colors.amber;
                    } else if (syncState == 'MISMATCH_PROFILE') {
                      sourceLabel = 'تعارض بروفايل (${rCard['dbProfileName'] ?? '-'})';
                      sourceColor = Colors.amber;
                    } else {
                      sourceLabel = 'من التطبيق • متزامن';
                      sourceColor = const Color(0xFF3B82F6);
                    }
                  }

                  return Card(
                    margin: const EdgeInsets.only(bottom: 8),
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                    child: ListTile(
                      leading: CircleAvatar(
                        backgroundColor: disabled
                            ? Colors.red.withValues(alpha: 0.15)
                            : (isOnline ? const Color(0xFF10B981).withValues(alpha: 0.2) : Colors.green.withValues(alpha: 0.15)),
                        child: Icon(
                          isOnline ? Icons.wifi : Icons.memory_rounded,
                          color: disabled ? Colors.red : Colors.green,
                          size: 20,
                        ),
                      ),
                      title: Wrap(
                        spacing: 6,
                        runSpacing: 4,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: [
                          Text(name, style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 15)),
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                            decoration: BoxDecoration(
                              color: AppTheme.primary.withValues(alpha: 0.1),
                              borderRadius: BorderRadius.circular(6),
                            ),
                            child: Text(
                              prof,
                              style: const TextStyle(fontSize: 11, color: AppTheme.primary, fontWeight: FontWeight.bold),
                            ),
                          ),
                          if (isOnline)
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
                              decoration: BoxDecoration(
                                color: const Color(0xFF10B981).withValues(alpha: 0.15),
                                borderRadius: BorderRadius.circular(6),
                              ),
                              child: const Text(
                                'متصل الآن',
                                style: TextStyle(fontSize: 10, color: Color(0xFF10B981), fontWeight: FontWeight.bold),
                              ),
                            ),
                        ],
                      ),
                      subtitle: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          const SizedBox(height: 3),
                          Text(
                            sourceLabel,
                            style: TextStyle(fontSize: 11, color: sourceColor, fontWeight: FontWeight.w600),
                          ),
                          if (comm.isNotEmpty)
                            Text(
                              comm,
                              style: const TextStyle(fontSize: 11, color: Colors.grey),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            )
                          else if (email.isNotEmpty)
                            Text(email, style: const TextStyle(fontSize: 11, color: Colors.grey)),
                        ],
                      ),
                      trailing: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                        decoration: BoxDecoration(
                          color: disabled
                              ? Colors.red.withValues(alpha: 0.1)
                              : Colors.green.withValues(alpha: 0.1),
                          borderRadius: BorderRadius.circular(8),
                        ),
                        child: Text(
                          disabled ? 'معطل بالراوتر' : 'نشط بالراوتر',
                          style: TextStyle(
                            fontSize: 11,
                            color: disabled ? Colors.red : Colors.green,
                            fontWeight: FontWeight.bold,
                          ),
                        ),
                      ),
                    ),
                  );
                },
              ),
            ),
            if (totalRouterPages > 1)
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
                decoration: BoxDecoration(
                  color: context.bgCard,
                  border: Border(top: BorderSide(color: context.borderColor, width: 0.8)),
                ),
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    TextButton.icon(
                      onPressed: safePage > 1 ? () => setState(() => _routerPage = safePage - 1) : null,
                      icon: const Icon(Icons.chevron_right, size: 18),
                      label: const Text('السابق'),
                    ),
                    Text(
                      'صفحة $safePage من $totalRouterPages (${filtered.length} كرت)',
                      style: const TextStyle(color: Color(0xFF94A3B8), fontSize: 12, fontWeight: FontWeight.bold),
                    ),
                    TextButton.icon(
                      onPressed: safePage < totalRouterPages ? () => setState(() => _routerPage = safePage + 1) : null,
                      icon: const Icon(Icons.chevron_left, size: 18),
                      label: const Text('التالي'),
                    ),
                  ],
                ),
              ),
          ],
        );
      },
      loading: () => const Center(child: CircularProgressIndicator()),
      error: (err, _) => Center(
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const Icon(Icons.error_outline, size: 48, color: Colors.red),
            const SizedBox(height: 10),
            Text('تعذر جلب كروت الراوتر: $err', textAlign: TextAlign.center),
            const SizedBox(height: 12),
            ElevatedButton(
              onPressed: () => ref.read(routerHotspotCardsProvider.notifier).refresh(showLoading: true, fullDetails: true),
              child: const Text('إعادة المحاولة'),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildCardTile(CardModel card) {
    final statusColor = card.statusBadgeColor;
    final statusText = card.statusArabic;
    IconData statusIcon = Icons.help_outline;
    if (card.isExpired) {
      statusIcon = Icons.timer_off_outlined;
    } else if (card.isDisabled) {
      statusIcon = Icons.block;
    } else if (card.isNew) {
      statusIcon = Icons.fiber_new_rounded;
    } else if (card.isUsed) {
      statusIcon = Icons.verified_user_outlined;
    } else if (card.status == 'AVAILABLE') {
      statusIcon = Icons.check_circle_outline;
    } else if (card.status == 'SOLD') {
      statusIcon = Icons.shopping_bag_outlined;
    } else if (card.status == 'ACTIVE') {
      statusIcon = Icons.wifi;
    }

    final isSelected = _selectedCardIds.contains(card.id);

    return InkWell(
      onTap: _isSelectionMode ? () => _toggleCardSelection(card.id) : () => _showCardDetailsDialog(card),
      onLongPress: () {
        if (!_isSelectionMode) {
          setState(() {
            _isSelectionMode = true;
            _selectedCardIds.add(card.id);
          });
        }
      },
      borderRadius: BorderRadius.circular(12),
      child: Container(
        margin: const EdgeInsets.only(bottom: 8),
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: isSelected
              ? AppTheme.primary.withValues(alpha: 0.35)
              : context.bgCard,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(
            color: isSelected ? AppTheme.primary : context.borderColor,
            width: isSelected ? 1.5 : 1.0,
          ),
        ),
        child: Column(
          children: [
            Row(
              children: [
                if (_isSelectionMode) ...[
                  Checkbox(
                    value: isSelected,
                    onChanged: (_) => _toggleCardSelection(card.id),
                    activeColor: AppTheme.primary,
                    checkColor: context.bgScaffold,
                    side: BorderSide(color: context.borderColor),
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(4)),
                  ),
                  const SizedBox(width: 4),
                ],
                // QR Code Quick Viewer Button
                IconButton(
                  onPressed: () => _showCardDetailsDialog(card),
                  icon: const Icon(Icons.qr_code_2, color: AppTheme.primary, size: 28),
                  tooltip: 'عرض تفاصيل الكرت والـ QR',
                ),
                const SizedBox(width: 8),

                // Card Main Info
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Flexible(
                            child: Text(
                              card.username,
                              style: const TextStyle(
                                color: Colors.white,
                                fontWeight: FontWeight.bold,
                                fontSize: 14,
                                letterSpacing: 1,
                                fontFamily: 'monospace',
                              ),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          const SizedBox(width: 6),
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                            decoration: BoxDecoration(
                              color: statusColor.withValues(alpha: 0.15),
                              borderRadius: BorderRadius.circular(6),
                              border: Border.all(color: statusColor, width: 0.8),
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Icon(statusIcon, size: 10, color: statusColor),
                                const SizedBox(width: 3),
                                Text(
                                  statusText,
                                  style: TextStyle(
                                    color: statusColor,
                                    fontSize: 10,
                                    fontWeight: FontWeight.bold,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          if (card.isOnline == true) ...[
                            const SizedBox(width: 4),
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                              decoration: BoxDecoration(
                                color: const Color(0xFF10B981).withValues(alpha: 0.2),
                                borderRadius: BorderRadius.circular(4),
                              ),
                              child: const Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Icon(Icons.circle, size: 6, color: Color(0xFF10B981)),
                                  SizedBox(width: 3),
                                  Text(
                                    'متصل',
                                    style: TextStyle(color: Color(0xFF10B981), fontSize: 9, fontWeight: FontWeight.bold),
                                  ),
                                ],
                              ),
                            ),
                          ],
                        ],
                      ),
                      const SizedBox(height: 4),
                      Row(
                        children: [
                          Flexible(
                            child: Text(
                              card.profileName,
                              style: TextStyle(
                                color: context.textPrimary,
                                fontSize: 11,
                                fontWeight: FontWeight.w600,
                              ),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          if (card.isCustomQuota) ...[
                            const SizedBox(width: 4),
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
                              decoration: BoxDecoration(
                                color: const Color(0xFFF59E0B).withValues(alpha: 0.15),
                                borderRadius: BorderRadius.circular(4),
                              ),
                              child: const Text('مخصص', style: TextStyle(color: Color(0xFFF59E0B), fontSize: 9)),
                            ),
                          ],
                          const SizedBox(width: 6),
                          Text(
                            '• S/N: ${card.serialNumber}',
                            style: const TextStyle(color: Color(0xFF64748B), fontSize: 10),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),

                // Price & Quick Actions
                Column(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    Text(
                      '${card.price.toStringAsFixed(0)} SDG',
                      style: const TextStyle(
                        color: Color(0xFF10B981),
                        fontWeight: FontWeight.bold,
                        fontSize: 14,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        // Copy code button
                        IconButton(
                          padding: EdgeInsets.zero,
                          constraints: const BoxConstraints(),
                          onPressed: () {
                            Clipboard.setData(ClipboardData(text: card.username));
                            ScaffoldMessenger.of(context).showSnackBar(
                              const SnackBar(
                                content: Text('تم نسخ رمز الكرت إلى الحافظة'),
                                duration: Duration(seconds: 1),
                              ),
                            );
                          },
                          icon: const Icon(Icons.copy, size: 16, color: Color(0xFF64748B)),
                          tooltip: 'نسخ الكود',
                        ),
                        const SizedBox(width: 8),

                        // More actions popup menu
                        PopupMenuButton<String>(
                          padding: EdgeInsets.zero,
                          constraints: const BoxConstraints(),
                          icon: const Icon(Icons.more_vert, size: 18, color: Color(0xFF94A3B8)),
                          color: context.bgCard,
                          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                          onSelected: (val) {
                            if (val == 'details') {
                              _showCardDetailsDialog(card);
                            } else if (val == 'toggle_status') {
                              _toggleCardStatus(card);
                            } else if (val == 'delete_card') {
                              _handleDeleteSingleCard(card);
                            }
                          },
                          itemBuilder: (ctx) => [
                            const PopupMenuItem(
                              value: 'details',
                              child: Row(
                                children: [
                                  Icon(Icons.visibility_outlined, size: 16, color: AppTheme.primary),
                                  SizedBox(width: 8),
                                  Text('عرض التفاصيل والـ QR', style: TextStyle(color: Colors.white, fontSize: 12)),
                                ],
                              ),
                            ),
                            PopupMenuItem(
                              value: 'toggle_status',
                              child: Row(
                                children: [
                                  Icon(
                                    (card.status == 'DISABLED' || card.status == 'CANCELLED')
                                        ? Icons.check_circle_outline
                                        : Icons.block,
                                    size: 16,
                                    color: (card.status == 'DISABLED' || card.status == 'CANCELLED')
                                        ? const Color(0xFF10B981)
                                        : const Color(0xFFEF4444),
                                  ),
                                  const SizedBox(width: 8),
                                  Text(
                                    (card.status == 'DISABLED' || card.status == 'CANCELLED')
                                        ? 'إعادة تفعيل الكرت'
                                        : 'إلغاء وتعطيل الكرت',
                                    style: TextStyle(
                                      color: (card.status == 'DISABLED' || card.status == 'CANCELLED')
                                          ? const Color(0xFF10B981)
                                          : const Color(0xFFEF4444),
                                      fontSize: 12,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                            const PopupMenuItem(
                              value: 'delete_card',
                              child: Row(
                                children: [
                                  Icon(Icons.delete_outline, size: 16, color: Color(0xFFEF4444)),
                                  SizedBox(width: 8),
                                  Text('حذف الكرت نهائياً', style: TextStyle(color: Color(0xFFEF4444), fontSize: 12)),
                                ],
                              ),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ],
                ),
              ],
            ),

            // Card Metadata Chips (Speed, Quota, Validity, Router, Consumption)
            const SizedBox(height: 8),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
              decoration: BoxDecoration(
                color: context.bgCardAlt,
                borderRadius: BorderRadius.circular(8),
              ),
              child: Wrap(
                spacing: 10,
                runSpacing: 4,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  // Speed with correct direction
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Icon(Icons.speed_rounded, size: 12, color: AppTheme.primary),
                      const SizedBox(width: 3),
                      Text(
                        card.formattedSpeedLabel,
                        style: const TextStyle(color: Color(0xFFCBD5E1), fontSize: 10.5, fontWeight: FontWeight.w500),
                      ),
                    ],
                  ),
                  // Quota (MB/GB/مفتوح)
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Icon(Icons.cloud_download_outlined, size: 12, color: Color(0xFF10B981)),
                      const SizedBox(width: 3),
                      Text(
                        card.formattedDataQuota,
                        style: const TextStyle(color: Color(0xFFCBD5E1), fontSize: 10.5, fontWeight: FontWeight.w500),
                      ),
                    ],
                  ),
                  // Validity
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Icon(Icons.timer_outlined, size: 12, color: Color(0xFFFBBF24)),
                      const SizedBox(width: 3),
                      Text(
                        card.formattedValidity,
                        style: const TextStyle(color: Color(0xFFCBD5E1), fontSize: 10.5, fontWeight: FontWeight.w500),
                      ),
                    ],
                  ),
                  // Device / Router
                  if (card.deviceName != null)
                    Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        const Icon(Icons.router_outlined, size: 12, color: Color(0xFF94A3B8)),
                        const SizedBox(width: 3),
                        Text(
                          card.deviceName!,
                          style: const TextStyle(color: Color(0xFF94A3B8), fontSize: 10.5),
                        ),
                      ],
                    ),
                  // Consumed data if available
                  if (card.consumedBytes != null && card.consumedBytes! > 0)
                    Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        const Icon(Icons.data_usage_rounded, size: 12, color: Color(0xFFF59E0B)),
                        const SizedBox(width: 3),
                        Text(
                          'مستهلك: ${card.formattedConsumedBytes}',
                          style: const TextStyle(color: Color(0xFFF59E0B), fontSize: 10.5),
                        ),
                      ],
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildPaginationBar(CardsInventoryState state) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
      decoration: BoxDecoration(
        color: context.bgCard,
        border: Border(top: BorderSide(color: context.borderColor, width: 0.8)),
      ),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          TextButton.icon(
            onPressed: (!state.isLoading && state.page > 1) ? () => _onPageChanged(state.page - 1) : null,
            icon: const Icon(Icons.chevron_right, size: 18),
            label: const Text('السابق'),
            style: TextButton.styleFrom(
              foregroundColor: AppTheme.primary,
              disabledForegroundColor: const Color(0xFF64748B),
            ),
          ),
          Text(
            'صفحة ${state.page} من ${state.totalPages} (${state.totalMatching})',
            style: const TextStyle(color: Color(0xFF94A3B8), fontSize: 12, fontWeight: FontWeight.bold),
          ),
          TextButton.icon(
            onPressed: (!state.isLoading && state.page < state.totalPages) ? () => _onPageChanged(state.page + 1) : null,
            icon: const Icon(Icons.chevron_left, size: 18),
            label: const Text('التالي'),
            style: TextButton.styleFrom(
              foregroundColor: AppTheme.primary,
              disabledForegroundColor: const Color(0xFF64748B),
            ),
          ),
        ],
      ),
    );
  }
}

class _CardDetailsDialog extends ConsumerWidget {
  final CardModel card;

  const _CardDetailsDialog({required this.card});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return FutureBuilder<CardModel?>(
      future: ref.read(cardsInventoryProvider.notifier).fetchCardDetails(card.id),
      builder: (context, snapshot) {
        final c = snapshot.data ?? card;
        final isLoadingLive = snapshot.connectionState == ConnectionState.waiting;

        bool showCredentials = false;
        return StatefulBuilder(
          builder: (context, setDialogState) {
            return AlertDialog(
              backgroundColor: context.bgCard,
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
              titlePadding: const EdgeInsets.fromLTRB(16, 16, 16, 10),
              contentPadding: const EdgeInsets.symmetric(horizontal: 16),
              title: Row(
                children: [
                  Container(
                    padding: const EdgeInsets.all(8),
                    decoration: BoxDecoration(
                      color: AppTheme.primary.withValues(alpha: 0.15),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: const Icon(Icons.credit_card, color: AppTheme.primary, size: 20),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          'تفاصيل الكرت: ${c.username}',
                          style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 15),
                          overflow: TextOverflow.ellipsis,
                        ),
                        const SizedBox(height: 3),
                        Row(
                          children: [
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                              decoration: BoxDecoration(
                                color: c.statusBadgeColor.withValues(alpha: 0.15),
                                borderRadius: BorderRadius.circular(6),
                                border: Border.all(color: c.statusBadgeColor, width: 0.8),
                              ),
                              child: Text(
                                c.statusArabic,
                                style: TextStyle(color: c.statusBadgeColor, fontSize: 10, fontWeight: FontWeight.bold),
                              ),
                            ),
                            const SizedBox(width: 6),
                            if (c.isOnline != null)
                              Container(
                                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                                decoration: BoxDecoration(
                                  color: c.isOnline == true
                                      ? const Color(0xFF10B981).withValues(alpha: 0.15)
                                      : const Color(0xFF64748B).withValues(alpha: 0.15),
                                  borderRadius: BorderRadius.circular(6),
                                  border: Border.all(
                                    color: c.isOnline == true ? const Color(0xFF10B981) : const Color(0xFF64748B),
                                    width: 0.8,
                                  ),
                                ),
                                child: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    Icon(
                                      Icons.circle,
                                      size: 6,
                                      color: c.isOnline == true ? const Color(0xFF10B981) : const Color(0xFF94A3B8),
                                    ),
                                    const SizedBox(width: 4),
                                    Text(
                                      c.isOnline == true ? 'جلسة نشطة بالراوتر' : 'لا توجد جلسة نشطة',
                                      style: TextStyle(
                                        color: c.isOnline == true ? const Color(0xFF10B981) : const Color(0xFF94A3B8),
                                        fontSize: 9.5,
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                          ],
                        ),
                      ],
                    ),
                  ),
              if (isLoadingLive)
                const SizedBox(
                  width: 16,
                  height: 16,
                  child: CircularProgressIndicator(strokeWidth: 2, color: AppTheme.primary),
                ),
            ],
          ),
          content: SizedBox(
            width: double.maxFinite,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const SizedBox(height: 6),
                  // QR Code
                  Container(
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: Colors.white,
                      borderRadius: BorderRadius.circular(12),
                      boxShadow: [
                        BoxShadow(
                          color: Colors.black.withValues(alpha: 0.2),
                          blurRadius: 8,
                          offset: const Offset(0, 3),
                        ),
                      ],
                    ),
                    child: QrImageView(
                      data: c.loginUrl,
                      version: QrVersions.auto,
                      size: 140.0,
                    ),
                  ),
                  const SizedBox(height: 12),

                  // Section 1: بيانات الدخول والتعريف
                  _buildSectionHeader(
                    'بيانات الدخول والتعريف',
                    Icons.key_rounded,
                    action: InkWell(
                      onTap: () => setDialogState(() => showCredentials = !showCredentials),
                      borderRadius: BorderRadius.circular(4),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(
                              showCredentials ? Icons.visibility_off : Icons.visibility,
                              size: 14,
                              color: AppTheme.primary,
                            ),
                            const SizedBox(width: 4),
                            Text(
                              showCredentials ? 'إخفاء' : 'كشف الرموز',
                              style: const TextStyle(
                                color: AppTheme.primary,
                                fontSize: 10,
                                fontWeight: FontWeight.bold,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                  _buildCardSection(
                    context: context,
                    children: [
                      _buildDetailRow(
                        'اسم المستخدم / الرمز:',
                        c.username,
                        textColor: AppTheme.primary,
                        isMonospace: true,
                        canCopy: true,
                        context: context,
                      ),
                      if (c.clearPassword != null &&
                          c.clearPassword!.isNotEmpty &&
                          c.clearPassword != c.username) ...[
                        Divider(color: context.borderColor),
                        _buildDetailRow(
                          'كلمة المرور:',
                          showCredentials ? c.clearPassword! : '••••••••',
                          textColor: const Color(0xFFFBBF24),
                          isMonospace: true,
                          canCopy: showCredentials,
                          context: context,
                        ),
                      ],
                      if (c.pinCode != null && c.pinCode!.isNotEmpty) ...[
                        Divider(color: context.borderColor),
                        _buildDetailRow(
                          'رمز PIN:',
                          showCredentials ? c.pinCode! : '••••',
                          textColor: AppTheme.primary,
                          isMonospace: true,
                          canCopy: showCredentials,
                          context: context,
                        ),
                      ],
                      Divider(color: context.borderColor),
                      _buildDetailRow('الرقم التسلسلي:', c.serialNumber, canCopy: true, context: context),
                      if (c.batchNumber != null) ...[
                        Divider(color: context.borderColor),
                        _buildDetailRow('رقم الدفعة:', c.batchNumber!, context: context),
                      ],
                    ],
                  ),
                  const SizedBox(height: 10),

                  // Section 2: البروفايل والسرعات والحصص
                  _buildSectionHeader('الباقة والسرعات والحصص', Icons.speed_rounded),
                  _buildCardSection(
                    context: context,
                    children: [
                      _buildDetailRow('البروفايل:', c.profileName, context: context),
                      Divider(color: context.borderColor),
                      _buildDetailRow(
                        'مصدر الإعدادات:',
                        c.isCustomQuota ? 'إعدادات مخصصة للكرت (تتجاوز البروفايل)' : 'إعدادات البروفايل الافتراضية',
                        textColor: c.isCustomQuota ? const Color(0xFFF59E0B) : const Color(0xFF94A3B8),
                        context: context,
                      ),
                      Divider(color: context.borderColor),
                      _buildDetailRow(
                        'السرعة المطبقة:',
                        c.formattedSpeedLabel,
                        textColor: AppTheme.primary,
                        context: context,
                      ),
                      Divider(color: context.borderColor),
                      _buildDetailRow(
                        'حصة الإنترنت (Quota):',
                        c.formattedDataQuota,
                        textColor: c.isUnlimitedQuota ? const Color(0xFF10B981) : context.textPrimary,
                        context: context,
                      ),
                      Divider(color: context.borderColor),
                      _buildDetailRow(
                        'مدة الصلاحية:',
                        c.formattedValidity,
                        textColor: context.textPrimary,
                        context: context,
                      ),
                      if (c.effectiveTimeLimit != null && c.validityDays != null) ...[
                        Divider(color: context.borderColor),
                        _buildDetailRow(
                          'حد الجلسة بالراوتر:',
                          c.effectiveTimeLimit!,
                          textColor: const Color(0xFF94A3B8),
                          context: context,
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 10),

                  // Section 3: المحاسبة والاستهلاك اللحظي
                  _buildSectionHeader('المحاسبة والاستهلاك', Icons.analytics_outlined),
                  _buildCardSection(
                    context: context,
                    children: [
                      _buildDetailRow(
                        'البيانات المستهلكة:',
                        c.formattedConsumedBytes,
                        textColor: (c.consumedBytes != null && c.consumedBytes! > 0)
                            ? const Color(0xFFF59E0B)
                            : const Color(0xFF94A3B8),
                        context: context,
                      ),
                      Divider(color: context.borderColor),
                      _buildDetailRow(
                        'البيانات المتبقية:',
                        c.formattedRemainingBytes,
                        textColor: (c.remainingBytes != null && c.remainingBytes! > 0)
                            ? const Color(0xFF10B981)
                            : const Color(0xFF94A3B8),
                        context: context,
                      ),
                      if (c.consumptionPercentage != null) ...[
                        Divider(color: context.borderColor),
                        Padding(
                          padding: const EdgeInsets.symmetric(vertical: 4),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                                children: [
                                  const Text('نسبة استهلاك الحصة:', style: TextStyle(color: Color(0xFF94A3B8), fontSize: 11)),
                                  Text(
                                    '${c.consumptionPercentage!.toStringAsFixed(1)}%',
                                    style: const TextStyle(color: Colors.white, fontSize: 11, fontWeight: FontWeight.bold),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 4),
                              ClipRRect(
                                borderRadius: BorderRadius.circular(4),
                                child: LinearProgressIndicator(
                                  value: (c.consumptionPercentage! / 100).clamp(0.0, 1.0),
                                  minHeight: 6,
                                  backgroundColor: const Color(0xFF334155),
                                  valueColor: AlwaysStoppedAnimation<Color>(
                                    c.consumptionPercentage! > 90
                                        ? const Color(0xFFEF4444)
                                        : (c.consumptionPercentage! > 75 ? const Color(0xFFF59E0B) : const Color(0xFF10B981)),
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ),
                      ],
                      if (c.sessionUptime != null) ...[
                        Divider(color: context.borderColor),
                        _buildDetailRow(
                          'مدة الجلسة النشطة:',
                          c.sessionUptime!,
                          textColor: AppTheme.primary,
                          context: context,
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 10),

                  // Section 4: التواريخ ومعلومات الراوتر
                  _buildSectionHeader('الشبكة والتواريخ', Icons.calendar_month_outlined),
                  _buildCardSection(
                    context: context,
                    children: [
                      if (c.deviceName != null) ...[
                        _buildDetailRow('الراوتر المرتبط:', c.deviceName!, textColor: const Color(0xFF60A5FA), context: context),
                        Divider(color: context.borderColor),
                      ],
                      _buildDetailRow('السعر:', '${c.price.toStringAsFixed(0)} SDG', textColor: const Color(0xFF10B981), context: context),
                      Divider(color: context.borderColor),
                      _buildDetailRow(
                        'تاريخ التوليد:',
                        DateFormat('yyyy/MM/dd HH:mm').format(c.createdAt),
                        context: context,
                      ),
                      if (c.soldAt != null) ...[
                        Divider(color: context.borderColor),
                        _buildDetailRow(
                          'تاريخ البيع:',
                          DateFormat('yyyy/MM/dd HH:mm').format(c.soldAt!),
                          textColor: const Color(0xFF60A5FA),
                          context: context,
                        ),
                      ],
                      if (c.activatedAt != null) ...[
                        Divider(color: context.borderColor),
                        _buildDetailRow(
                          'تاريخ أول تفعيل:',
                          DateFormat('yyyy/MM/dd HH:mm').format(c.activatedAt!),
                          textColor: const Color(0xFF10B981),
                          context: context,
                        ),
                      ],
                      if (c.expiresAt != null) ...[
                        Divider(color: context.borderColor),
                        _buildDetailRow(
                          'تاريخ انتهاء الصلاحية:',
                          DateFormat('yyyy/MM/dd HH:mm').format(c.expiresAt!),
                          textColor: c.isExpired ? const Color(0xFFEF4444) : const Color(0xFFF59E0B),
                          context: context,
                        ),
                      ],
                    ],
                  ),
                ],
              ),
            ),
          ),
          actions: [
            Row(
              children: [
                IconButton(
                  onPressed: () {
                    final textToShare = '''
بطاقة هوتسبوت: ${c.profileName}
اسم المستخدم / الكود: ${c.username}
${c.clearPassword != null ? 'كلمة المرور: ${c.clearPassword}' : ''}
السرعة: ${c.formattedSpeedLabel}
الحصة: ${c.formattedDataQuota}
الصلاحية: ${c.formattedValidity}
السعر: ${c.price.toStringAsFixed(0)} SDG
الرقم التسلسلي: ${c.serialNumber}
رابط الدخول المباشر: ${c.loginUrl}
'''.trim();
                    Share.share(textToShare);
                  },
                  icon: const Icon(Icons.share, color: AppTheme.primary),
                  tooltip: 'مشاركة بيانات الكرت',
                ),
                const Spacer(),
                TextButton(
                  onPressed: () => Navigator.pop(context),
                  child: const Text('إغلاق', style: TextStyle(color: Color(0xFF94A3B8))),
                ),
              ],
            ),
          ],
        );
      },
    );
  },
);
}

  Widget _buildSectionHeader(String title, IconData icon, {Widget? action}) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 6, top: 4),
      child: Row(
        children: [
          Icon(icon, size: 14, color: AppTheme.primary),
          const SizedBox(width: 6),
          Text(
            title,
            style: const TextStyle(
              color: AppTheme.primary,
              fontSize: 11.5,
              fontWeight: FontWeight.bold,
            ),
          ),
          if (action != null) ...[
            const Spacer(),
            action,
          ],
        ],
      ),
    );
  }

  Widget _buildCardSection({required BuildContext context, required List<Widget> children}) {
    return Container(
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: context.bgCardAlt,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: context.borderColor),
      ),
      child: Column(children: children),
    );
  }

  Widget _buildDetailRow(
    String label,
    String value, {
    required BuildContext context,
    Color? textColor,
    bool isMonospace = false,
    bool canCopy = false,
  }) {
    final resolvedColor = textColor ?? context.textPrimary;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2.5),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          Text(
            label,
            style: TextStyle(color: context.textSecondary, fontSize: 11),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: [
                Flexible(
                  child: Text(
                    value,
                    style: TextStyle(
                      color: resolvedColor,
                      fontSize: 11,
                      fontWeight: isMonospace ? FontWeight.bold : FontWeight.w600,
                      fontFamily: isMonospace ? 'monospace' : null,
                    ),
                    overflow: TextOverflow.ellipsis,
                    textAlign: TextAlign.end,
                  ),
                ),
                if (canCopy) ...[
                  const SizedBox(width: 4),
                  GestureDetector(
                    onTap: () {
                      Clipboard.setData(ClipboardData(text: value));
                      ScaffoldMessenger.of(context).showSnackBar(
                        SnackBar(
                          content: Text('تم نسخ: $value'),
                          duration: const Duration(seconds: 1),
                        ),
                      );
                    },
                    child: const Icon(Icons.copy, size: 13, color: Color(0xFF64748B)),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}