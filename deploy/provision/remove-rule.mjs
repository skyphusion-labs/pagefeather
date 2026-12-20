// The one remove rule (pagefeather#3156, design docs/engineering/cli-unification.md section 3.2, Remove).
//
// Every edge asks this module what a remove means, BEFORE its first network request or spawn:
//   * exactly one of --keep-data or --delete-data (an edge that has no safe default says so; see noFlag);
//   * --delete-data also needs --confirm <site>, and the value must be the site's own name;
//   * an edge that cannot delete its data refuses --delete-data with a plain message.
// An old spelling is an ALIAS of a new flag. The caller turns it into `keep` or `del` and passes it here; an alias
// never adds --delete-data or --confirm on the user's behalf, so an old spelling of deletion with no --confirm is refused
// and the message gives the new spelling.
//
// decideRemove is pure: it takes the parsed flags and returns 'keep' or 'delete', or calls `refuse(message)` (which throws).

/**
 * @param {object} p
 * @param {string} p.label        what the user ran, for the message ("Bunny remove", "worker remove my-blog")
 * @param {string} p.site         the name --confirm must carry; null when the edge checks the value itself
 * @param {boolean} p.keep        --keep-data (or an alias of it) was given
 * @param {boolean} p.del         --delete-data (or an alias of it) was given
 * @param {string|undefined} p.confirm  the --confirm value
 * @param {boolean} [p.canDelete=true]  false: the edge cannot delete its data
 * @param {'keep'|'refuse'} [p.noFlag='refuse']  what a remove with neither flag means
 * @param {string} p.example      the full new spelling of a delete, shown when --confirm is missing
 * @param {boolean} [p.confirmAlways=false]  the edge's installer needs --confirm on a keep as well (Wasmer)
 * @param {string} [p.siteHint]   what to call the --confirm value when `site` is null (Wasmer: <owner/app>)
 * @param {string} [p.keepExample]  the full spelling of a keep, shown when --confirm is missing and confirmAlways is set
 * @param {() => void} [p.warn]   called once when neither flag is given and noFlag is 'keep' (the caller prints NO_FLAG_NOTE)
 * @param {(message: string) => never} p.refuse
 * @returns {'keep'|'delete'}
 */
// What a remove with no data flag prints on edges where no flag still keeps data (pagefeather#3156, #3159 makes it a refusal).
export const NO_FLAG_NOTE = 'note: you gave no data flag, so the data was kept. Say so with --keep-data, or delete it with --delete-data --confirm <site>. A later release refuses a remove with neither flag.';

export function decideRemove({ label, site, keep, del, confirm, canDelete = true, noFlag = 'refuse', example, confirmAlways = false, siteHint = '<site>', keepExample = example, warn = () => {}, refuse }) {
  if (keep && del) refuse(`${label}: --keep-data and --delete-data are opposites. Give one. Nothing was changed.`);
  if (!keep && !del && noFlag === 'refuse') {
    refuse(canDelete
      ? `${label} requires exactly one of --keep-data or --delete-data.`
      : `${label} requires --keep-data: this edge cannot delete its data.`);
  }
  if (!keep && !del && noFlag === 'keep') warn();
  if (del && site === '') refuse(`${label}: the site name is empty, so --confirm cannot name it. Nothing was changed.`);
  if (del && !canDelete) refuse(`${label}: this edge cannot delete its data, so --delete-data is not available. Use --keep-data. Nothing was changed.`);
  if (del) {
    if (confirm === undefined || confirm === '') refuse(`${label}: --delete-data also needs --confirm ${site ?? siteHint}. Use: ${example}. Nothing was changed.`);
    if (site !== null && confirm !== site) refuse(`${label}: --confirm names "${confirm}", but this site is "${site}". Nothing was changed.`);
  } else if (confirm !== undefined && !confirmAlways) {
    refuse(`${label}: --confirm goes only with --delete-data. Nothing was changed.`);
  }
  if (confirmAlways && (confirm === undefined || confirm === '')) refuse(`${label}: needs --confirm ${site ?? siteHint}. Use: ${keepExample}. Nothing was changed.`);
  return del ? 'delete' : 'keep';
}
