import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/localization/app_localizations.dart';
import '../../../core/models/models.dart';
import '../../../core/providers.dart';
import '../../../core/theme/app_theme.dart';
import '../../../core/widgets/sudafi_state_views.dart';
import 'create_hotspot_profile_screen.dart';
import '../../../core/utils/validity_helper.dart';

class HotspotProfilesScreen extends ConsumerStatefulWidget {
  const HotspotProfilesScreen({super.key});

  @override
  ConsumerState<HotspotProfilesScreen> createState() => _HotspotProfilesScreenState();
}

class _HotspotProfilesScreenState extends ConsumerState<HotspotProfilesScreen> {
  final TextEditingController _searchController = TextEditingController();
  String _searchQuery = '';
  String? _selectedRouterFilter;
  bool _isSyncing = false;

  @override
  void dispose() {
    _searchController.dispose();
    super.dispose();
  }

  void _handleSyncRouter(List<RouterDeviceModel> routers) async {
    final l10n = AppLocalizations.of(context);
    if (routers.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.text('profNoRoutersSync'))),
      );
      return;
    }

    final selectedRouter = await showDialog<RouterDeviceModel>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: context.bgCard,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
        title: Text(l10n.text('profSelectRouterSync'), style: TextStyle(color: context.textPrimary, fontSize: 16)),
        content: SizedBox(
          width: double.maxFinite,
          child: ListView.builder(
            shrinkWrap: true,
            itemCount: routers.length,
            itemBuilder: (ctx, idx) {
              final r = routers[idx];
              return ListTile(
                leading: Icon(Icons.router, color: r.isOnline ? const Color(0xFF10B981) : const Color(0xFFEF4444)),
                title: Text(r.name, style: TextStyle(color: context.textPrimary)),
                subtitle: Text(r.host, style: TextStyle(color: context.textSecondary)),
                onTap: () => Navigator.pop(ctx, r),
              );
            },
          ),
        ),
      ),
    );

    if (selectedRouter != null) {
      setState(() => _isSyncing = true);
      final res = await ref.read(profilesProvider.notifier).syncProfilesWithRouter(selectedRouter.id);
      setState(() => _isSyncing = false);
      if (!mounted) return;

      if (res['success'] == true) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(l10n.text('profSyncSuccess')), backgroundColor: const Color(0xFF10B981)),
        );
      } else {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(res['message']?.toString() ?? l10n.text('profSyncFail')), backgroundColor: const Color(0xFFEF4444)),
        );
      }
    }
  }

  void _handleDelete(HotspotProfileModel p) async {
    final l10n = AppLocalizations.of(context);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: context.bgCard,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
        title: Text(l10n.text('profDeleteTitle'), style: TextStyle(color: context.textPrimary, fontSize: 16)),
        content: Text(
          '${l10n.text('profDeleteConfirm')} (${p.displayName ?? p.name})',
          style: TextStyle(color: context.textSecondary),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(l10n.text('cancel'), style: const TextStyle(color: Color(0xFF94A3B8)))),
          ElevatedButton(
            onPressed: () => Navigator.pop(ctx, true),
            style: ElevatedButton.styleFrom(backgroundColor: const Color(0xFFDC2626)),
            child: Text(l10n.text('profDeleteBtn'), style: const TextStyle(color: Colors.white)),
          ),
        ],
      ),
    );

    if (confirmed == true) {
      final res = await ref.read(profilesProvider.notifier).deleteProfile(
        p.id,
        profileName: p.name,
        deviceId: p.deviceId,
      );
      if (!mounted) return;
      if (res['success'] == true) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(res['message']?.toString() ?? l10n.text('profDeleteSuccess')),
            backgroundColor: const Color(0xFF10B981),
          ),
        );
      } else {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(res['message']?.toString() ?? l10n.text('profDeleteFail')),
            backgroundColor: const Color(0xFFEF4444),
            duration: const Duration(seconds: 4),
          ),
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final profiles = ref.watch(profilesProvider);
    final routersAsync = ref.watch(routersProvider);
    final routers = routersAsync.value ?? [];

    final filtered = profiles.where((p) {
      final matchSearch = _searchQuery.isEmpty ||
          p.name.toLowerCase().contains(_searchQuery.toLowerCase()) ||
          (p.displayName ?? '').toLowerCase().contains(_searchQuery.toLowerCase());
      final matchRouter = _selectedRouterFilter == null || p.deviceId == _selectedRouterFilter;
      return matchSearch && matchRouter;
    }).toList();

    return Scaffold(
      backgroundColor: context.bgScaffold,
      appBar: AppBar(
        backgroundColor: context.bgCard,
        elevation: 0,
        title: Text(
          AppLocalizations.of(context).text('profTitle'),
          style: TextStyle(fontWeight: FontWeight.bold, fontSize: 18, color: context.textPrimary),
        ),
        actions: [
          IconButton(
            icon: _isSyncing
                ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                : const Icon(Icons.sync_rounded),
            tooltip: 'مزامنة من الراوتر',
            onPressed: _isSyncing ? null : () => _handleSyncRouter(routers),
          ),
          IconButton(
            icon: const Icon(Icons.refresh),
            tooltip: 'تحديث',
            onPressed: () => ref.read(profilesProvider.notifier).fetchProfiles(),
          ),
        ],
      ),
      body: Column(
        children: [
          // Top Bar with Actions & Search
          Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: context.bgCard,
              border: Border(bottom: BorderSide(color: context.borderColor)),
            ),
            child: Column(
              children: [
                Row(
                  children: [
                    Expanded(
                      child: ElevatedButton.icon(
                        onPressed: () async {
                          final created = await Navigator.push<dynamic>(
                            context,
                            MaterialPageRoute(builder: (_) => const CreateHotspotProfileScreen()),
                          );
                          if (created != null && created != false) {
                            ref.read(profilesProvider.notifier).fetchProfiles();
                          }
                        },
                        icon: const Icon(Icons.add, size: 18),
                        label: Text(AppLocalizations.of(context).text('profCreateNew')),
                        style: ElevatedButton.styleFrom(
                          backgroundColor: AppTheme.primary,
                          foregroundColor: Colors.white,
                          padding: const EdgeInsets.symmetric(vertical: 12),
                          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    OutlinedButton.icon(
                      onPressed: _isSyncing ? null : () => _handleSyncRouter(routers),
                      icon: const Icon(Icons.download_rounded, size: 18, color: AppTheme.primary),
                      label: Text(AppLocalizations.of(context).text('profSyncRouter'), style: const TextStyle(color: AppTheme.primary)),
                      style: OutlinedButton.styleFrom(
                        side: const BorderSide(color: AppTheme.primary),
                        padding: const EdgeInsets.symmetric(vertical: 12, horizontal: 14),
                        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 12),

                // Search Bar
                TextField(
                  controller: _searchController,
                  cursorColor: context.textPrimary,
                  style: TextStyle(color: context.textPrimary),
                  decoration: InputDecoration(
                    hintText: AppLocalizations.of(context).text('profSearchHint'),
                    hintStyle: const TextStyle(color: Color(0xFF64748B), fontSize: 13),
                    prefixIcon: const Icon(Icons.search, color: Color(0xFF64748B), size: 20),
                    suffixIcon: _searchQuery.isNotEmpty
                        ? IconButton(
                            icon: const Icon(Icons.clear, color: Color(0xFF64748B), size: 18),
                            onPressed: () {
                              _searchController.clear();
                              setState(() => _searchQuery = '');
                            },
                          )
                        : null,
                    filled: true,
                    fillColor: context.bgScaffold,
                    contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                    border: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide(color: context.borderColor)),
                    enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide(color: context.borderColor)),
                    focusedBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: const BorderSide(color: AppTheme.primary)),
                  ),
                  onChanged: (v) => setState(() => _searchQuery = v.trim()),
                ),
              ],
            ),
          ),

          // Profiles List
          Expanded(
            child: filtered.isEmpty
                ? Center(
                    child: Padding(
                      padding: const EdgeInsets.all(32),
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          SudaFiEmptyView(
                            title: AppLocalizations.of(context).text('profEmptyTitle'),
                            subtitle: AppLocalizations.of(context).text('profEmptySub'),
                            icon: Icons.wifi_tethering_off,
                          ),
                        ],
                      ),
                    ),
                  )
                : ListView.builder(
                    padding: const EdgeInsets.all(14),
                    itemCount: filtered.length,
                    itemBuilder: (ctx, idx) {
                      final p = filtered[idx];

                      return Container(
                        margin: const EdgeInsets.only(bottom: 12),
                        decoration: BoxDecoration(
                          color: context.bgCard,
                          borderRadius: BorderRadius.circular(16),
                          border: Border.all(color: AppTheme.primary.withValues(alpha: 0.22)),
                          boxShadow: [
                            BoxShadow(
                              color: AppTheme.primary.withValues(alpha: 0.06),
                              blurRadius: 10,
                              offset: const Offset(0, 3),
                            ),
                          ],
                        ),
                        child: Column(
                          children: [
                            Padding(
                              padding: const EdgeInsets.all(14),
                              child: Row(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  // Icon Badge
                                  Container(
                                    width: 44,
                                    height: 44,
                                    decoration: BoxDecoration(
                                      color: AppTheme.primary.withValues(alpha: 0.2),
                                      borderRadius: BorderRadius.circular(12),
                                      border: Border.all(color: AppTheme.primary.withValues(alpha: 0.2)),
                                    ),
                                    child: const Icon(Icons.speed, color: AppTheme.primary, size: 22),
                                  ),
                                  const SizedBox(width: 12),

                                  // Profile Details
                                  Expanded(
                                    child: Column(
                                      crossAxisAlignment: CrossAxisAlignment.start,
                                      children: [
                                        Row(
                                          mainAxisAlignment: MainAxisAlignment.spaceBetween,
                                          children: [
                                            Expanded(
                                              child: Text(
                                                p.displayName ?? p.name,
                                                style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 15),
                                                overflow: TextOverflow.ellipsis,
                                              ),
                                            ),
                                            Container(
                                              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
                                              decoration: BoxDecoration(
                                                color: context.amberColor.withValues(alpha: 0.15),
                                                borderRadius: BorderRadius.circular(12),
                                                border: Border.all(color: context.amberColor.withValues(alpha: 0.4)),
                                              ),
                                              child: Text(
                                                '${p.price.toStringAsFixed(0)} SDG',
                                                style: TextStyle(color: context.amberColor, fontWeight: FontWeight.bold, fontSize: 12),
                                              ),
                                            ),
                                          ],
                                        ),
                                        const SizedBox(height: 6),
                                        Text(
                                          'المعرف في الراوتر: ${p.name}',
                                          style: TextStyle(color: context.textSecondary, fontSize: 11, fontFamily: 'monospace'),
                                        ),
                                        const SizedBox(height: 8),

                                        // Badges Row
                                        Wrap(
                                          spacing: 6,
                                          runSpacing: 6,
                                          children: [
                                            if (p.isOpenCard)
                                              _buildBadge('♾️ كرت مفتوح (بدون حد/مدة)', const Color(0xFF10B981))
                                            else if (p.isUnlimited)
                                              _buildBadge('🌐 باقة مفتوحة البيانات', const Color(0xFF10B981))
                                            else
                                              _buildBadge(
                                                '📦 ${p.formattedDataLimit}',
                                                const Color(0xFFEC4899),
                                              ),
                                            if (p.rateLimit != null)
                                              _buildBadge('⚡ ${p.rateLimit}', AppTheme.primary),
                                            if (p.validity != null && !p.isOpenCard)
                                              _buildBadge('⏳ ${formatValidityArabic(p.validity)}', const Color(0xFF10B981)),
                                            _buildBadge('🎟️ كروت جاهزة: ${p.availableCards}', AppTheme.primary),
                                            if (p.deviceName != null)
                                              _buildBadge('📡 ${p.deviceName}', const Color(0xFFF97316)),
                                          ],
                                        ),
                                      ],
                                    ),
                                  ),
                                ],
                              ),
                            ),

                            Divider(color: context.borderColor, height: 1),

                            // Actions
                            Padding(
                              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                              child: Row(
                                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                                children: [
                                  TextButton.icon(
                                    onPressed: () async {
                                      final updated = await Navigator.push<dynamic>(
                                        context,
                                        MaterialPageRoute(
                                          builder: (_) => CreateHotspotProfileScreen(editProfile: p),
                                        ),
                                      );
                                      if (updated != null && updated != false) {
                                        ref.read(profilesProvider.notifier).fetchProfiles();
                                      }
                                    },
                                    icon: Icon(Icons.edit_outlined, size: 16, color: context.skyColor),
                                    label: Text('تعديل الباقة', style: TextStyle(color: context.skyColor, fontSize: 12)),
                                  ),
                                  IconButton(
                                    icon: const Icon(Icons.delete_outline, size: 18, color: Color(0xFFEF4444)),
                                    tooltip: 'حذف',
                                    onPressed: () => _handleDelete(p),
                                  ),
                                ],
                              ),
                            ),
                          ],
                        ),
                      );
                    },
                  ),
          ),
        ],
      ),
    );
  }

  Widget _buildBadge(String text, Color color) {
    final textColor = context.isDarkMode
        ? color
        : (color == AppTheme.primary
            ? AppTheme.primary
            : color == const Color(0xFF10B981)
                ? const Color(0xFF047857)
                : color == AppTheme.primary
                    ? const Color(0xFF6D28D9)
                    : color == const Color(0xFFF97316)
                        ? const Color(0xFFC2410C)
                        : color == const Color(0xFFEC4899)
                            ? const Color(0xFFBE185D)
                            : color);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(
        color: context.isDarkMode ? color.withValues(alpha: 0.2) : color.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: color.withValues(alpha: context.isDarkMode ? 0.3 : 0.25)),
      ),
      child: Text(
        text,
        style: TextStyle(color: textColor, fontSize: 10, fontWeight: FontWeight.w600),
      ),
    );
  }
}
