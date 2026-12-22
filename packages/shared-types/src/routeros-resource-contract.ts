// =============================================================================
// ROUTEROS RESOURCE PARAMETER CONTRACT (single source of truth)
// =============================================================================
// WHY THIS EXISTS
//   Incident 2026-12-21: `/ip/hotspot/profile/add =comment=SudaFi-Profile` was
//   rejected by a customer router with `unknown parameter comment`, aborting
//   provisioning at HOTSPOT_PROFILE. The marker had been removed once
//   (4f81a6b "remove unsupported hotspot comments") and re-introduced later
//   (72053b1) while the regression test that guarded it was inverted.
//
//   The root problem was not the marker text: NOTHING in the system knew which
//   parameters a given RouterOS resource actually accepts, and every test mock
//   accepted anything. This module is that knowledge.
//
// NON-NEGOTIABLE RULES ENCODED HERE
//   1. Compatibility is declared PER RESOURCE and PER OPERATION. A parameter
//      accepted by one resource is never assumed to be accepted by another.
//   2. Every declaration carries an explicit evidence level. `UNVERIFIED` is a
//      statement of IGNORANCE, never a claim of support. There is deliberately
//      no default "supported" answer.
//   3. Version differences (v6/v7) are only declared when evidence establishes
//      them. Otherwise the absence of a declared difference is NOT evidence
//      that none exists.
//   4. Application metadata (ownership markers) is separate from RouterOS
//      resource configuration. Removing metadata must never remove business
//      configuration, and losing a REQUIRED parameter is a structured error —
//      never a silent drop.
//   5. Nothing here is a "universal schema". Entries exist only where the
//      project holds concrete evidence; everything else falls through to
//      UNVERIFIED and is reported as such.
// =============================================================================

/**
 * How a compatibility claim was established. Ordered strongest first.
 *
 * - `FIELD_REJECTED`   : a real RouterOS device rejected the parameter by name.
 * - `FIELD_ACCEPTED`   : a real RouterOS device accepted a command carrying the
 *                        parameter (inferred from a client execution stage log
 *                        whose planned command carried it).
 * - `PROJECT_EVIDENCE` : the project previously removed the parameter as
 *                        unsupported and holds no counter-evidence.
 * - `UNVERIFIED`       : never checked against hardware or official docs.
 */
export type RouterosCompatibilityEvidenceLevel =
  | 'FIELD_REJECTED'
  | 'FIELD_ACCEPTED'
  | 'PROJECT_EVIDENCE'
  | 'UNVERIFIED';

export type RouterosCommentSupport = 'SUPPORTED' | 'UNSUPPORTED' | 'UNVERIFIED';

export interface RouterosCompatibilityEvidence {
  level: RouterosCompatibilityEvidenceLevel;
  /** Short machine id pointing at the incident / commit / test that proves it. */
  ref: string;
  /** Human-readable, honest description of exactly what was (and was not) observed. */
  note: string;
}

export interface RouterosResourceParamContract {
  /** Exact RouterOS command path, e.g. `/ip/hotspot/profile/add`. */
  path: string;
  /** Human label of the resource family this path mutates. */
  resource: string;
  operation: 'add' | 'set';
  /**
   * Whether an application ownership `comment` may be attached to this path.
   * `UNVERIFIED` means "we do not know" — the value is still emitted (removing
   * it blindly would destroy identity keys used by reconciliation), but it is
   * reported as unverified everywhere it is asserted.
   */
  ownershipComment: RouterosCommentSupport;
  evidence: RouterosCompatibilityEvidence;
  /**
   * Business (non-metadata) parameters the plan MUST carry for this path.
   * Used to prove that stripping metadata never stripped configuration.
   */
  requiredParams: string[];
  /**
   * Only populated when evidence establishes a real v6/v7 divergence.
   * Empty/absent means "no difference established", NOT "identical".
   */
  versionEvidence?: string;
}

// ---------------------------------------------------------------------------
// Evidence records referenced by the contracts below.
// ---------------------------------------------------------------------------
const INCIDENT_2026_12_21: RouterosCompatibilityEvidence = {
  level: 'FIELD_REJECTED',
  ref: 'incident-2026-12-21-HOTSPOT_PROFILE',
  note:
    'راوتر عميل فعلي أعاد `unknown parameter comment` لأمر /ip/hotspot/profile/add ' +
    'أثناء تنفيذ التزويد المحلي (2026-12-21) — رفض صريح للمعامل بالاسم.',
};

const PROJECT_REMOVAL_4F81A6B: RouterosCompatibilityEvidence = {
  level: 'PROJECT_EVIDENCE',
  ref: 'commit-4f81a6b',
  note:
    'ال-commit 4f81a6b (2026-11-12) أزال تعليق الملكية من هذا المسار بعنوان ' +
    '"remove unsupported hotspot comments"؛ لا يوجد دليل معاكس على أنه مدعوم.',
};

/** Accepted-stage evidence from the 2026-12-21 client run (see notes per entry). */
function acceptedOnClient(path: string, stage: string): RouterosCompatibilityEvidence {
  return {
    level: 'FIELD_ACCEPTED',
    ref: `client-stage-2026-12-21-${stage}`,
    note:
      `مرحلة ${stage} في سجل تنفيذ العميل (2026-12-21) سُجّلت "مقبول"، والأمر المخطط ` +
      `لذلك المسار (${path}) يحمل معامل comment — قبول ميداني مستنتج من سجل المرحلة ` +
      'مع أمر الإنشاء المخطط؛ لم يُسجَّل نص الأمر المنفَّذ حرفياً في السجل.',
  };
}

const UNVERIFIED: RouterosCompatibilityEvidence = {
  level: 'UNVERIFIED',
  ref: 'no-evidence',
  note: 'لم يُتحقق من هذا المسار على راوتر فعلي ولا من التوثيق الرسمي — لا يُدّعى دعمه ولا رفضه.',
};

// ---------------------------------------------------------------------------
// The contract table. ONLY evidenced entries appear here.
// Paths absent from this table resolve to UNVERIFIED (see contractFor()).
// ---------------------------------------------------------------------------
const ENTRIES: RouterosResourceParamContract[] = [
  // ---- Hotspot Server Profile -------------------------------------------
  {
    path: '/ip/hotspot/profile/add',
    resource: 'Hotspot Server Profile',
    operation: 'add',
    ownershipComment: 'UNSUPPORTED',
    evidence: INCIDENT_2026_12_21,
    requiredParams: ['name', 'hotspot-address', 'dns-name', 'html-directory', 'login-by', 'use-radius'],
  },
  {
    path: '/ip/hotspot/profile/set',
    resource: 'Hotspot Server Profile',
    operation: 'set',
    ownershipComment: 'UNSUPPORTED',
    evidence: {
      level: 'PROJECT_EVIDENCE',
      ref: 'commit-4f81a6b + property-table-same-resource',
      note:
        'نفس جدول خصائص المورد مثل profile/add الذي رفضه الراوتر ميدانياً؛ ' +
        'لم يُختبر profile/set منفصلاً على راوتر فعلي.',
    },
    // A `set` is PARTIAL by design: RouterOS applies only the properties it
    // is given, so `html-directory`/`login-by` may legitimately be absent
    // (service safeguard `profile/set =name= =hotspot-address= =dns-name=`).
    // Only `add` carries creation requirements.
    requiredParams: [],
  },
  // ---- Hotspot Server ----------------------------------------------------
  {
    path: '/ip/hotspot/add',
    resource: 'Hotspot Server',
    operation: 'add',
    ownershipComment: 'UNSUPPORTED',
    evidence: PROJECT_REMOVAL_4F81A6B,
    requiredParams: ['name', 'interface', 'address-pool', 'profile', 'disabled'],
  },
  {
    path: '/ip/hotspot/set',
    resource: 'Hotspot Server',
    operation: 'set',
    ownershipComment: 'UNSUPPORTED',
    evidence: PROJECT_REMOVAL_4F81A6B,
    // Partial by design — see the note on `profile/set` above.
    requiredParams: [],
  },
  // ---- Hotspot User Profile ---------------------------------------------
  {
    path: '/ip/hotspot/user/profile/add',
    resource: 'Hotspot User Profile',
    operation: 'add',
    ownershipComment: 'UNSUPPORTED',
    evidence: PROJECT_REMOVAL_4F81A6B,
    requiredParams: ['name'],
  },
  {
    path: '/ip/hotspot/user/profile/set',
    resource: 'Hotspot User Profile',
    operation: 'set',
    ownershipComment: 'UNSUPPORTED',
    evidence: PROJECT_REMOVAL_4F81A6B,
    requiredParams: [],
  },
  // ---- Resources observed ACCEPTING a comment on the customer's router ---
  {
    path: '/interface/bridge/add',
    resource: 'Bridge',
    operation: 'add',
    ownershipComment: 'SUPPORTED',
    evidence: acceptedOnClient('/interface/bridge/add', 'BRIDGE_SETUP'),
    requiredParams: ['name'],
  },
  {
    path: '/ip/address/add',
    resource: 'IP Address',
    operation: 'add',
    ownershipComment: 'SUPPORTED',
    evidence: acceptedOnClient('/ip/address/add', 'LAN_IP'),
    requiredParams: ['address', 'interface'],
  },
  {
    path: '/interface/bridge/port/add',
    resource: 'Bridge Port',
    operation: 'add',
    ownershipComment: 'SUPPORTED',
    evidence: acceptedOnClient('/interface/bridge/port/add', 'BRIDGE_PORT'),
    requiredParams: ['bridge', 'interface'],
  },
  {
    path: '/ip/firewall/nat/add',
    resource: 'Firewall NAT',
    operation: 'add',
    ownershipComment: 'SUPPORTED',
    evidence: acceptedOnClient('/ip/firewall/nat/add', 'FIREWALL_NAT'),
    requiredParams: ['chain', 'action'],
  },
  {
    path: '/ip/pool/add',
    resource: 'IP Pool',
    operation: 'add',
    ownershipComment: 'SUPPORTED',
    evidence: acceptedOnClient('/ip/pool/add', 'DHCP_POOL'),
    requiredParams: ['name', 'ranges'],
  },
  {
    path: '/ip/dhcp-server/add',
    resource: 'DHCP Server',
    operation: 'add',
    ownershipComment: 'SUPPORTED',
    evidence: acceptedOnClient('/ip/dhcp-server/add', 'DHCP_SERVER'),
    requiredParams: ['name', 'interface', 'address-pool'],
  },
  {
    path: '/ip/dhcp-server/network/add',
    resource: 'DHCP Network',
    operation: 'add',
    ownershipComment: 'SUPPORTED',
    evidence: acceptedOnClient('/ip/dhcp-server/network/add', 'DHCP_NETWORK'),
    requiredParams: ['address'],
  },
];

const BY_PATH = new Map<string, RouterosResourceParamContract>(ENTRIES.map((e) => [e.path, e]));

const UNVERIFIED_CONTRACT: RouterosResourceParamContract = {
  path: '',
  resource: 'unknown',
  operation: 'add',
  ownershipComment: 'UNVERIFIED',
  evidence: UNVERIFIED,
  requiredParams: [],
};

/** Contract for an exact RouterOS command path; never guesses. */
export function contractFor(path: string): RouterosResourceParamContract {
  const hit = BY_PATH.get(path);
  if (hit) return hit;
  return { ...UNVERIFIED_CONTRACT, path };
}

/** True when the path is explicitly registered (i.e. evidence exists). */
export function hasContract(path: string): boolean {
  return BY_PATH.has(path);
}

/** Every registered contract — used by audits and by the strict simulator. */
export function listResourceContracts(): RouterosResourceParamContract[] {
  return ENTRIES.map((e) => ({ ...e }));
}

/**
 * True when a compatibility claim is backed by an actual observation rather
 * than by silence. Used to keep `UNVERIFIED` rows out of "verified" reports.
 */
export function isEvidenceBacked(support: RouterosCommentSupport): boolean {
  return support === 'SUPPORTED' || support === 'UNSUPPORTED';
}

// ---------------------------------------------------------------------------
// Command parsing — mirrors the re-assembly semantics of BOTH executors
// (api `commandStringToWords` and flutter `parseCliToBinaryWords`): a bare
// token following an attribute word is stitched back into it, so unquoted
// multi-word values such as `=comment=SudaFi Hotspot Bridge` stay one word.
// ---------------------------------------------------------------------------

export interface ParsedRouterosCommand {
  path: string;
  /** `[path, =key=value, ...]` */
  words: string[];
}

export function splitRouterosCliCommand(cli: string): ParsedRouterosCommand {
  const trimmed = (cli ?? '').trim();
  if (!trimmed) return { path: '', words: [] };

  const tokens: string[] = [];
  let buffer = '';
  let inQuotes = false;
  let quoteChar = '';

  for (let i = 0; i < trimmed.length; i++) {
    const char = trimmed[i];
    if ((char === '"' || char === "'") && !inQuotes) {
      inQuotes = true;
      quoteChar = char;
    } else if (char === quoteChar && inQuotes) {
      inQuotes = false;
      quoteChar = '';
    } else if (/\s/.test(char) && !inQuotes) {
      if (buffer.length > 0) {
        tokens.push(buffer);
        buffer = '';
      }
    } else {
      buffer += char;
    }
  }
  if (buffer.length > 0) tokens.push(buffer);
  if (tokens.length === 0) return { path: '', words: [] };

  const words: string[] = [];
  for (const token of tokens) {
    if (words.length === 0) {
      words.push(token);
      continue;
    }
    if (token.startsWith('=') || token.startsWith('?')) {
      words.push(token);
    } else if (token.startsWith('/')) {
      words.push(token);
    } else if (words.length > 0 && words[words.length - 1].startsWith('=')) {
      words[words.length - 1] = `${words[words.length - 1]} ${token}`;
    } else {
      words.push(token);
    }
  }

  return { path: words[0] ?? '', words };
}

/** Splits `=key=value` into its parts (value may contain spaces). */
export function splitAttributeWord(word: string): { key: string; value: string } | null {
  if (!word || !word.startsWith('=')) return null;
  const eq = word.indexOf('=', 1);
  if (eq < 0) return { key: word.slice(1), value: '' };
  return { key: word.slice(1, eq), value: word.slice(eq + 1) };
}

// ---------------------------------------------------------------------------
// Lint — the single enforcement point every planner runs its commands through.
// ---------------------------------------------------------------------------

export interface RouterosOwnershipMarkerViolation {
  path: string;
  param: string;
  value: string;
  support: 'UNSUPPORTED';
  evidence: RouterosCompatibilityEvidence;
  /** Arabic, actionable: what was removed and on what proof. */
  reason: string;
}

export interface RouterosCommandLintResult {
  path: string;
  /** Sanitized words (ownership metadata removed when unsupported). */
  words: string[];
  /** True when the input carried a parameter this resource rejects. */
  changed: boolean;
  /** Ownership metadata stripped because the resource does not accept it. */
  removedOwnershipMarkers: RouterosOwnershipMarkerViolation[];
  /**
   * REQUIRED business parameters that are absent. Non-empty means the command
   * cannot be represented faithfully and must not be silently forwarded.
   */
  missingRequiredParams: string[];
  /** `UNVERIFIED` parameters actually present — surfaced, never claimed safe. */
  unverifiedParams: string[];
}

/**
 * Validates ONE command against the resource contract.
 *
 * Only application metadata (`comment`) is ever removed, and only when the
 * resource is proven to reject it. Business parameters are never removed;
 * if a required one is missing the result reports it so the caller can fail
 * closed instead of shipping a hollow command.
 */
export function lintRouterosWords(inputWords: string[]): RouterosCommandLintResult {
  const words = [...(inputWords ?? [])];
  const path = words[0] ?? '';
  const contract = contractFor(path);

  const removedOwnershipMarkers: RouterosOwnershipMarkerViolation[] = [];
  const unverifiedParams: string[] = [];

  const kept: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (i === 0 || !word.startsWith('=')) {
      kept.push(word);
      continue;
    }
    const attr = splitAttributeWord(word);
    if (!attr) {
      kept.push(word);
      continue;
    }

    if (attr.key === 'comment') {
      if (contract.ownershipComment === 'UNSUPPORTED') {
        removedOwnershipMarkers.push({
          path,
          param: 'comment',
          value: attr.value,
          support: 'UNSUPPORTED',
          evidence: contract.evidence,
          reason:
            `المعامل =comment= أُزيل قبل الإرسال: مورد "${contract.resource}" ` +
            `(${path}) لا يقبله وفق الدليل (${contract.evidence.level}: ${contract.evidence.ref}). ` +
            'إثبات الملكية يُحفظ عبر سجلات قاعدة البيانات بدل تعليق الراوتر.',
        });
        continue; // drop
      }
      if (contract.ownershipComment === 'UNVERIFIED') {
        unverifiedParams.push(`comment=${attr.value}`);
      }
    }
    kept.push(word);
  }

  const present = new Set<string>();
  for (const word of kept) {
    const attr = splitAttributeWord(word);
    if (attr) present.add(attr.key);
  }
  const missingRequiredParams = contract.requiredParams.filter((p) => !present.has(p));

  return {
    path,
    words: kept,
    changed: kept.length !== words.length,
    removedOwnershipMarkers,
    missingRequiredParams,
    unverifiedParams,
  };
}

export interface RouterosCliLintResult extends RouterosCommandLintResult {
  /** Sanitized CLI string, ready to be re-tokenized by an executor. */
  cli: string;
}

export function lintRouterosCliCommand(cli: string): RouterosCliLintResult {
  const parsed = splitRouterosCliCommand(cli);
  const result = lintRouterosWords(parsed.words);
  return { ...result, cli: result.words.join(' ') };
}
