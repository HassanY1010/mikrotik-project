# SUDAFAI — إصلاح جذري: عدم ظهور صفحة تسجيل الدخول رغم رسالة النجاح (تقرير نهائي)

**التاريخ:** 2026-12-12
**النطاق:** إصلاح مسار نشر portal Hotspot عبر Server/Profile Resolution موحّد + Provisioning مشروط + نشر بتحقق مرحلي + توحيد المسارات (API/Agent/Flutter/Web) + إصلاح "النجاح الوهمي".
**قيد صارم:** لا أي وصول للراوتر `192.168.1.114`، لا تعديل أي راوتر آخر، لا اعتبار Build/رفع الملفات دليلاً على الحل.

---

## 1. الخلاصة التنفيذية (التصنيف)

| المجال | التصنيف | الدليل |
|---|---|---|
| عقد التوحيد (`resolveHotspotTarget` + التحقق المرحلي) | **PASS** (unit) | `shared-types build` + 31/31 اختبار عقد |
| مسار API للنشر | **PASS** (unit) | `api type-check` + 52/52 portal + 851/851 كامل الباكدج |
| مسار Agent للنشر | **PASS** (unit) | `agent build` + 108/108 كامل الباكدج |
| مسار Flutter للنشر المحلي | **PASS** (unit) | `flutter analyze` نظيف + اختبارات حالات النشر الـ11 ناجحة + مرآة العقد ناجحة |
| مسار Web (Admin) | **PASS** (compile) | `admin type-check` + `admin build` ناجح |
| Provisioning (مشروط، Backup/Rollback) | **PASS** (unit) | 134/134 `router-provisioning.spec.ts` |
| اختبار ميداني على `192.168.1.114` (رفع/تبديل/HTTP/مصادقة PAP-CHAP-Voucher) | **NOT VERIFIED** | الراوتر غير قابل للوصول من بيئة التنفيذ (tracert يموت عند `10.44.30.1`) |
| وجود Hotspot Server فعلي + Redirect + تسجيل دخول حقيقي | **NOT VERIFIED** | يتطلب جهازاً على شبكة الراوتر |
| Regression: Flutter الكامل | **PASS (صفر regression)** | 506 ناجح / 16 فاشل — الفشلات الـ16 كلها موجودة مسبقاً عند `HEAD` النظيف (مطابقة 1:1 على worktree baseline) — راجع §7 |
| Regression: Backend/Agent | **PASS** | 851/851 و 108/108 |

**الحالة الكلية: PARTIAL** — الإصلاح الكامل مُنفَّذ ومُختبَر على مستوى الوحدات عبر المسارات الأربعة بنجاح، وكل ما يتطلب الراوتر الحقيقي مصنّف **NOT VERIFIED** مع خطة تحقق ميداني في §8.

---

## 2. الجذر الذي أُصلح (المشكلة الفعلية)

رسالة "تم النشر بنجاح" كانت تصدر من مسار النشر المحلي في الهاتف بعد **رفع ملفات + التحقق من الأحجام فقط**، دون أي فحص لـ:
1. وجود **Hotspot Server نشط** (البروفايل الموجود ≠ خدمة تعمل).
2. ارتباط البروفايل بخادم نشط (ربط صحيح بالواجهة).
3. تبديل `html-directory` فعلياً وقراءته بعد الكتابة.
4. تقديم صفحة الدخول عبر HTTP فعلياً.

النتيجة: نشر "ناجح" على ملفات لا يخدمها أي خادم ⇒ المستخدم لا يرى صفحة الدخول إطلاقاً.

---

## 3. ما نُفِّذ (بالملفات والأسطر)

### 3.1 العقد الموحّد — مصدر وحيد للحقيقة
| ملف | المحتوى |
|---|---|
| `packages/shared-types/src/hotspot-target-resolution.ts` (جديد، 337 سطراً) | `resolveHotspotTarget()` + أكواد الفشل السبعة (`ROUTER_READ_FAILED`, `NO_HOTSPOT_SERVER`, `NO_BOUND_HOTSPOT_SERVER`, `REQUESTED_PROFILE_NOT_FOUND`, `PROFILE_NOT_BOUND_TO_SERVER`, `AMBIGUOUS_SERVER`, `INTERFACE_NOT_SERVED`) + `HotspotPublishVerification` (7 مراحل) + `notTestedStage()` + `pendingPublishVerification()` + `isPortalFullyOperational()` |
| `packages/shared-types/src/index.ts` (سطر 575–672) | `clientInterface` في `HotspotPortalPublishPayload`، `profileResolution: 'requested' \| 'bound-server'`، `verification` في النتيجة، `export *` للعقد |

القواعد المفروضة: فشل القراءة = فشل صريح؛ وجود بروفايل ≠ خدمة؛ المعطّل متجاهل؛ تعدّد بروفايلات مرتبطة ببروفايلات مختلفة = رفض (`AMBIGUOUS_SERVER`) إلا بـ`clientInterface`؛ تعدّد خوادم على **نفس** البروفايل = مسموح مع إبلاغ (`serverAmbiguous` بلا اختيار أول عنصر)؛ طلب اسم غير موجود = `REQUESTED_PROFILE_NOT_FOUND` بدل الاستبدال الصامت.

### 3.2 مسار API
| ملف | التغيير |
|---|---|
| `apps/api/src/modules/portal/portal.service.ts` | سطر **747**: كتلة تحديد الهدف عبر `resolveHotspotTarget` (بدلاً من منطق القديم)؛ سطر **60**: حقن `HOTSPOT_PAGE_PROBE` عبر `@Optional()`؛ سطر **1093**: كائن `verification` المرحلي؛ السطور **666 / 1204 / 1227**: `pendingPublishVerification()` في مسارات PENDING/LOCAL_DEPLOY_REQUIRED؛ قراءة محتوى الملف بعد الرفع ومقارنته (تطابق تام، غياب السمة = `NOT_TESTED` لا نجاح، اختلاف = `PORTAL_CONTENT_MISMATCH` fail-closed) |
| `apps/api/src/modules/portal/hotspot-page-probe.ts` (جديد) | `HttpHotspotPageProbe`: طلب HTTP لصفحة الدخول — PASS/FAIL/NOT_TESTED، **لا يفشل النشر أبداً** |
| `apps/api/src/modules/portal/portal.module.ts` | تسجيل مزوّد `HOTSPOT_PAGE_PROBE` |
| `apps/api/src/modules/portal/dto/publish-portal.dto.ts` | حقل `clientInterface` (اتركه فارغاً = اكتشاف) |
| `apps/api/src/modules/devices/services/router-provisioning.service.ts` | إصلاحات B: DNS مشروط على قراءة مثبتة، `user/profile/set` للـdefault مشروط على فرق مقروء (لا `.id=*0` مخمّن)، Walled Garden مشروط على اكتشاف مسبق، مطابقة خادم الهوتسبوت بالاسم فقط مع `CONFLICT` صريح، وسيلة أخيرة عند `commands.length===0` = أمر قراءة `/ip/hotspot/profile/print` لا تغييرات عمياء |
| `apps/api/src/modules/devices/interfaces/provisioning.interface.ts` | `walledGarden` + `keepaliveTimeout` |

### 3.3 مسار Agent (الوكيل على شبكة الراوتر)
| ملف | التغيير |
|---|---|
| `apps/agent/src/router/routeros-worker.ts` | كتلة تحديد موحّدة (يرمي `[hotspot-resolution:<CODE>]` قبل أي كتابة)؛ قراءة `contents` بعد الرفع؛ بناء `verification` (السطور 1169–1191)؛ حقن `pageProbe` (السطر 62، النداء 1157)؛ رسالة نجاح صادقة (السطر 1231) تنص على أن النجاح يغطي الرفع وتفعيل المسار **فقط** ما لم تثبت كل المراحل |
| `apps/agent/src/router/page-probe.ts` (جديد) | مجس HTTP من موقع الراوتر نفسه (المكان الوحيد الذي يستطيع إثبات تقدي الصفحة) |
| `apps/agent/src/router/mock-router-worker.ts` | Mock يعيد `bound-server` + `verification` |
| `apps/agent/src/executor/command-executor.ts` | تمرير `clientInterface` |

### 3.4 مسار Flutter (النشر المحلي عبر Wi-Fi)
| ملف | التغيير |
|---|---|
| `apps/mobile/lib/core/services/hotspot_target_resolution.dart` (جديد، 346 أسطر) | مرآة خط-لخط للعقد + `HotspotPublishVerification` + `fullyOperational` |
| `apps/mobile/lib/core/services/mikrotik_discovery_service.dart` | سطر **3111** `publishPortalLocally` بـ`clientInterface`؛ السطور **3157–3195**: كتلة تحديد موحّدة + لفّ قراءتي القائمتين في `try/catch` يرمي `PortalPublishException(code: 'ROUTER_READ_FAILED')` (جديد — كان الخطأ العام يمر بلا كود صريح)؛ السطر **3509** كائن `verification`؛ السطر **3592** `_probeHotspotPage` (dart:io HttpClient، لا يفشل النشر) |
| `apps/mobile/lib/features/portal/presentation/hotspot_portal_designer_screen.dart` | إزالة `applyToProfile:'hsprof1'` المكتوب حرفاً (payload + نداء النشر) ⇒ حقل فارغ = اكتشاف |

### 3.5 مسار Web (Admin)
| ملف | التغيير |
|---|---|
| `apps/admin/src/modules/portal/HotspotPortalDesignerView.tsx` | سطر **91**: `applyToProfile` يبدأ فارغاً؛ سطر **382**: `applyToProfile \|\| undefined`؛ سطر **887**: placeholder "اتركه فارغاً للاكتشاف التلقائي" |

---

## 4. فصل الحالات السبع — الحالة الدقيقة

كل الحالات مغطاة باختبارات وحدة على المسارات الثلاثة (API/Agent/Flutter) عبر Mock RouterOS. الحالة الميدانية على الراوتر الحقيقي = **NOT VERIFIED**.

| # | الحالة | السلوك المُثبَّت (unit) | ميدانياً |
|---|---|---|---|
| 1 | لا يوجد Server إطلاقاً | رفض `NO_HOTSPOT_SERVER` قبل أي كتابة (3 مسارات) | NOT VERIFIED |
| 2 | Server موجود لكن معطّل | تجاهله ⇒ `NO_HOTSPOT_SERVER` | NOT VERIFIED |
| 3 | Server نشط مرتبط ببروفايل موجود | نجاح `resolution='bound-server'` + تحقق مرحلي | NOT VERIFIED |
| 4 | تعدّد Servers (نفس البروفايل / بروفايلات مختلفة) | نفس البروفايل: نجاح + `serverAmbiguous=true` بلا خيار أول؛ مختلفة: رفض `AMBIGUOUS_SERVER`؛ بـ`clientInterface`: تحديد صحيح | NOT VERIFIED |
| 5 | Profile غير مرتبط بأي خادم | رفض `PROFILE_NOT_BOUND_TO_SERVER` (وجود البروفايل وحده ليس دليلاً) | NOT VERIFIED |
| 6 | Profile مرتبط بخادم آخر/غير موجود | طلب غير موجود ⇒ `REQUESTED_PROFILE_NOT_FOUND` بدل الاستبدال؛ موجود غير مرتبط ⇒ `PROFILE_NOT_BOUND_TO_SERVER` | NOT VERIFIED |
| 7 | واجهة خاطئة / فشل قراءة API | `INTERFACE_NOT_SERVED` / `ROUTER_READ_FAILED` (صريح، بلا fallback) | NOT VERIFIED |

حالات النشر الإضافية (كلها مغطاة): فشل رفع (`PORTAL_FILE_NOT_FOUND_IN_TARGET_DIR`/`SIZE_MISMATCH`/`SIZE_MISSING`)، اختلاف Hash/محتوى (`PORTAL_CONTENT_MISMATCH`، محتوى ناقص = `NOT_TESTED` لا نجاح)، فشل تبديل `html-directory` + Rollback مُتحقق بقراءة بعد الاستعادة (`rollbackVerified` صادق)، PAP/CHAP (فحص login.html المُصرَّف يدعم CHAP+PAP + MD5 مطابق لـNode)، دخول صحيح/خاطئ (ميداني فقط)، غياب النجاح الوهمي (`isPortalFullyOperational=false` ما لم تثبت كل المراحل).

**توافق المصادقة دون تغيير بيانات اعتماد (شرط F):** لم يُمس أي من `users`/`passwords`/`RADIUS`/بيانات القسائم في أي تعديل (لا أمر `user/add|set` جديد في مسار النشر، ولا تغيير لبيانات `login.html` المُصرَّف عدا ما يخص العنونة/الحقل). وضع Voucher (حامل كلمة المرور المخفي في `portal-compiler.service.ts:69`) مغطى باختبارات المُصرِّف داخل باكدج API (851 اختباراً ناجحاً). التحقق الفعلي من قسائم/دخول PAP-CHAP حقيقي = **NOT VERIFIED** ميدانياً (§8).

---

## 5. أوامر التشغيل ونتائجها

```bash
pnpm --filter @mikrotik-saas/shared-types build        # PASS (tsc)
pnpm --filter @mikrotik-saas/api type-check            # PASS (tsc --noEmit)
pnpm --filter @mikrotik-saas/api test                  # PASS 52/52 suites, 851/851 tests
pnpm --filter @mikrotik-saas/agent build               # PASS (tsc)
pnpm --filter @mikrotik-saas/agent test                # PASS 11/11 suites, 108/108 tests
pnpm --filter @mikrotik-saas/admin type-check          # PASS (tsc --noEmit)
pnpm --filter @mikrotik-saas/admin build               # PASS (vite build, 1m26s — تحذيرات حجم chunks غير مانعة)

# apps/mobile
& C:\src\flutter\bin\flutter.bat analyze <الملفات المعدّلة>   # PASS: No issues found
& C:\src\flutter\bin\flutter.bat test test\hotspot_target_resolution_test.dart `
    test\hotspot_portal_designer_test.dart test\router_connectivity_end_to_end_test.dart
                                                           # +76 -1 (الفشل 1 مُثبت مسبقاً، انظر §7)
& C:\src\flutter\bin\flutter.bat test                       # +506 -16 (كل الـ16 مُثبتة مسبقاً على HEAD — انظر §7)

# إثبات أن فشلات Flutter الـ16 موجودة مسبقاً (baseline نظيف):
#   git worktree add <temp> HEAD  →  flutter pub get  →  flutter test <same 10 files>
#   النتيجة: نفس الفشلات الـ16 بالاسم ⇒ صفر regression  (أُلغي worktree بعد الفحص)
```

ملفات الاختبار الجديدة/المحدَّثة:
- `apps/api/src/modules/portal/hotspot-target-resolution.spec.ts` — **جديد، 31/31 PASS** (الحالات السبع + `pendingPublishVerification` + `isPortalFullyOperational`).
- `apps/api/src/modules/portal/portal.service.spec.ts` — **52/52 PASS** (يشمل `PORTAL_CONTENT_MISMATCH`، "لا نجاح وهمي"، CHAP/PAP في login.html).
- `apps/api/src/modules/devices/services/router-provisioning.spec.ts` — **134/134 PASS**.
- `apps/agent/src/router/routeros-worker-portal.spec.ts` — **31/31 PASS** (يشمل: لا server، معطّل، غير مرتبط، تعدّد + `clientInterface`، فشل قراءة ×2، تقرير `verification` مرحلي، مجس FAIL/NOT_TESTED لا يفشل النشر، `PORTAL_CONTENT` mismatch، غياب `contents` = NOT_TESTED).
- `apps/mobile/test/hotspot_target_resolution_test.dart` — **جديد**، مرآة الحالات السبع + عقد التحقق.
- `apps/mobile/test/router_connectivity_end_to_end_test.dart` — Mock يضيف `/ip/hotspot/print` (+ أعلام `hideHotspotServers`/`hotspotServerDisabled`/`failHotspotServerRead`/`extraHotspotServers`) + **11 اختباراً جديداً** للحالات الإلزامية.

---

## 6. المخاطر المتبقية

1. **كل ما يتطلب الراوتر = NOT VERIFIED** (لا وصول للشبكة الهدف من بيئة التنفيذ). لا يُدعى أي فشل أو نجاح ميداني.
2. مجس HTTP في API يعمل من خادم SaaS (قد لا يصل لعنوان خاص خلف NAT) — لذلك مجس الـAgent هو الدليل الأساسي؛ كلاهما يصنّف `NOT_TESTED` بدل ادعاء النجاح.
3. اختبار Flutter الكامل يظهر 16 فشلاً — **كلها مُثبت أنها موجودة مسبقاً عند `HEAD` النظيف (مطابقة 1:1 للفشلات الـ16 نفسها على worktree baseline)** وليست ناتج هذا الإصلاح (نموذج/داشبورد/ثيمات). راجع §7.
4. لم تُكتب أي كلمة مرور/مفتاح في المخرجات؛ لم تُنفَّذ أي أمر راوتر؛ لم تُلمس قاعدة البيانات؛ كل التعديلات **uncommitted**.
5. `walledGarden`/DNS/`user/profile/set` في Provisioning مشروطة الآن على إثبات مقروء — أي سلوك قديم "أعمى" اختفى، لكن أثره الميداني غير مُختبَر (NOT VERIFIED).

---

## 7. Regression — التصنيف

| الباكدج | النتيجة | التصنيف |
|---|---|---|
| Backend API | 52/52 suite، 851/851 test | PASS |
| Agent | 11/11 suite، 108/108 test | PASS |
| Shared-types | build ناجح | PASS |
| Admin Web | type-check + build ناجحان | PASS |
| Flutter (ملفات الإصلاح الثلاثة) | +76 / -1 | الفشل الوحيد `router_connectivity_end_to_end_test.dart:796` (رفع local-telemetry) — **مُثبت مسبقاً**: أُعيد إنتاجه بنفس الرسالة على worktree نظيف عند `HEAD` (349dee8) قبل أي تعديل، وعند تعطيل كل تعديلاتي في الملف |
| Flutter (الكامل) | +506 / -16 | **مُصنَّف:16/16 موجودة مسبقاً — صفر Regression.** أُعيد تشغيل نفس الملفات العشرة على worktree نظيف عند `HEAD` (349dee8) فظهر **نفس الفشلات الـ16 بالاسم نفسه**؛ والقائمة مُدرجة أدناه |

**قائمة الفشلات الـ16 في `flutter test` الكامل (بالترتيب):**

| # | الملف/الاختبار | المنطقة |
|---|---|---|
| 1–2 | `hotspot_3gb_package_creation_test.dart` (إنشاء باقة 3GB + SnackBar خطأ) | نموذج إنشاء باقة Hotspot |
| 3–5 | `hotspot_data_limit_units_acceptance_test.dart` (1GB / 500MB / بطاقة مفتوحة) | نموذج إنشاء باقة |
| 6–7 | `hotspot_profile_creation_fix_test.dart` (payload + إنشاء ناجح) | نموذج إنشاء بروفايل |
| 8–9 | `hotspot_quota_type_acceptance_test.dart` (مفتوحة / محددة 5GB) | نموذج إنشاء باقة |
| 10 | `hotspot_validity_acceptance_test.dart` (صيغة الصلاحية الموحدة) | نموذج إنشاء باقة |
| 11 | `router_connectivity_end_to_end_test.dart:796` (رفع local-telemetry) | **مُثبت مسبقاً على HEAD النظيف** (أُعيد إنتاجه على worktree `349dee8` وعند تعطيل كل تعديلاتي) |
| 12 | `router_provisioning_acceptance_test.dart` (زرار «برمجة المايكروتيك») | داشبورد |
| 13 | `remediation_mobile_test.dart` (مصادقة Binary API loopback) | ROS7 loopback |
| 14–15 | `session_and_router_recovery_acceptance_test.dart` (عرض 4 راوترات / لا راوترات) | داشبورد |
| 16 | `theme_system_test.dart` (الوضع الداكن الافتراضي) | ثيمات |

لا يوجد أي فشل في: `hotspot_target_resolution_test.dart`، `hotspot_portal_designer_test.dart`، ومسار النشر في `router_connectivity_end_to_end_test.dart` (كل اختبارات resolution الـ11 + الـ16 السابقة للنشر ناجحة).

---

## 8. خطة التحقق الميداني (قراءة فقط على `192.168.1.114` — تنفَّذ من جهاز على شبكة الراوتر)

> ممنوع: تعديل أي إعدادات راوتر آخر أو خلطه مع `192.168.88.1` (CHR — جهاز مختلف).

**أ. قراءات تمهيدية (RouterOS CLI أو API، قراءة فقط):**
```
/ip/hotspot/print detail          # هل يوجد Server نشط؟ ما واجهته وبروفايله؟ disabled؟
/ip/hotspot/profile/print detail  # html-directory و html-directory-override لكل بروفايل
/file/print where name~"hotspot"  # وجود الملفات المرفوعة + أحجامها
```
**ب. عبر الواجهة (نشر فعلي):** اترك حقل البروفايل **فارغاً** في مصمم الـportal ⇒ يجب أن يُكتشف البروفايل عبر الخادم النشط ويظهر في الرسالة `bound-server`، ثم:
- تحقق مرحلي: `filesUploaded` و`filesVerifiedBySize` و`filesVerifiedByContent` و`profileBoundToServer` و`htmlDirectorySwitch` = PASS، و`pageServedOverHttp` و`authentication` = NOT_TESTED/FAIL ما لم يُختبَر ميدانياً.
- إن ظهر `NO_HOTSPOT_SERVER`/`PROFILE_NOT_BOUND_TO_SERVER`/`AMBIGUOUS_SERVER` ⇒ هذا هو التشخيص الصحيح (لا نشر).

**ج. سلامة التسلسل من جهاز عميل (هاتف/لابتوب على شبكة الـHotspot):**
```
1) Wi-Fi متصل والعنوان 10.x/192.168.x صحيح (ipconfig/ifconfig)
2) DHCP: حصول على IP + DNS (ipconfig /all)
3) Gateway يستجيب (ping الـgateway)
4) DNS يعمل (nslookup example.com)
5) Hotspot: فتح http://example.com يجب أن يعيد 302 إلى صفحة الدخول (curl -I --max-redirs 0)
6) Redirect يشير إلى صفحة تسجيل دخول فعلية (المتصفح يعرضها)
7) Login: مستخدم صحيح ⇒ نجاح وصول الإنترنت؛ مستخدم خاطئ ⇒ رفض واضح (جرّب PAP وCHAP حسب إعداد profile)
8) Voucher: قسيمة صحيحة تعمل، مستهلكة/منتهية تُرفض
```
**د. فحص دون إعادة كتابة الصفحة:** `curl -s http://<hotspot-address>/login.html | head` والتأكدمن أن المحتوى هو المنشور (أو عبر قراءة `contents` من `/file/print ?name=`).

**هـ. معايير القبول:** وجود Server نشط مرتبط بالبروفايل المنشور + `html-directory` = المجلد المنشور بعد القراءة + إعادة توجيه 302 لصفحة الدخول + نجاح دخول حقيقي. أي بند غير مُختبَر = **NOT VERIFIED** في التقرير الميداني.

---

## 9. ملخص الأوامر السريعة لإعادة الفحص
```bash
pnpm --filter @mikrotik-saas/shared-types build
pnpm --filter @mikrotik-saas/api type-check && pnpm --filter @mikrotik-saas/api test
pnpm --filter @mikrotik-saas/agent build && pnpm --filter @mikrotik-saas/agent test
pnpm --filter @mikrotik-saas/admin type-check && pnpm --filter @mikrotik-saas/admin build
cd apps/mobile && C:\src\flutter\bin\flutter.bat analyze && C:\src\flutter\bin\flutter.bat test
```
