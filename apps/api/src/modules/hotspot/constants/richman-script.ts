export type OnLoginMode = 'NONE' | 'RICHMAN' | 'CUSTOM';

/**
 * RichMan Hotspot Profile On-Login Script (RouterOS v6 & v7 compatible).
 *
 * Behavior:
 * - Locates the logged-in user in `/ip hotspot user` by `name=$user`.
 * - Checks `email`: if non-empty, preserves it (does not overwrite first-login date).
 * - Formats `/system clock get date` into `mmm-dd-yyyy` (e.g. `sep-16-2026`):
 *   - RouterOS v6 returns `sep/16/2026` (slash-separated).
 *   - RouterOS v7 returns `2026-09-16` (ISO dash-separated).
 * - Writes the formatted date into the user's `email` field.
 */
export const RICHMAN_ON_LOGIN_SCRIPT = [
  ':local uid [/ip hotspot user find name=$user];',
  ':if ([:len $uid] > 0) do={',
  '  :local curEmail [/ip hotspot user get $uid email];',
  '  :if ([:len $curEmail] = 0) do={',
  '    :local d [/system clock get date];',
  '    :local months ("jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec");',
  '    :local formatted "";',
  '    :if ([:typeof [:find $d "/"]] = "num") do={',
  '      :local m [:pick $d 0 3];',
  '      :local day [:pick $d 4 6];',
  '      :local yr [:pick $d 7 11];',
  '      :set formatted ($m . "-" . $day . "-" . $yr);',
  '    } else={',
  '      :local yr [:pick $d 0 4];',
  '      :local mIdx ([:tonum [:pick $d 5 7]] - 1);',
  '      :local m [:pick $months $mIdx];',
  '      :local day [:pick $d 8 10];',
  '      :set formatted ($m . "-" . $day . "-" . $yr);',
  '    }',
  '    /ip hotspot user set $uid email=$formatted;',
  '  }',
  '}',
].join(' ');
