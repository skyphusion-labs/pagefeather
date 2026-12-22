// Control characters, line separators, direction marks and zero-width characters. A printed value cannot hide or move text.
export const HIDDEN = /[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/g;

// The audit lines of "status". now: verify() of the whole trail. then: verify() to the kept count.
export function auditLines(now, then, keep) {
  const lines = [];
  const line = (good, text) => lines.push({ good, text });
  if (now.ok) line(true, `audit: count ${now.count}, full ${now.full ?? 'none'}`);
  else line(false, `audit: RED. Row ${now.seq} is not as it was written (${now.reason}).`);
  if (!keep) {
    line(true, 'Keep count and full away from this service, and give them to a later "status" with --audit-count and --audit-full.');
  } else if (then.ok && then.count === keep.count && then.full === keep.full) {
    line(true, `audit: the first ${keep.count} rows are the rows of the kept pair`);
  } else {
    line(false, `audit: RED. The first ${keep.count} rows are NOT the rows of the kept pair.`);
  }
  return lines;
}

// One tenant in "tenant list" and "status".
export const tenantLine = row => `tenant ${row.id}: sites ${row.sites}, enrolled ${row.enrolled}, principals ${row.principals}, ` +
  `enabled passkeys ${row.passkeys}, live tokens ${row.tokens}`;
