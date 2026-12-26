// Characters that a terminal does not show, or that move the text around them: control and format
// characters, line separators, each character that Unicode says to ignore, each space but the plain
// one, the blank Braille cell and a lone surrogate. A printed value cannot hide or move text.
export const HIDDEN = /(?! )[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Zs}\p{Default_Ignorable_Code_Point}\u2800]/gu;

// One value for a shell command that a person copies.
export const quoted = value => `'${String(value).replaceAll("'", `'\\''`)}'`;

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
