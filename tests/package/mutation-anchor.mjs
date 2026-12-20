// Count overlapping occurrences too. A missing or ambiguous anchor cannot
// identify the edit a mutant intends to make.
export function anchorCount(text, from) {
  if (typeof from !== 'string' || from.length === 0) return 0;
  let count = 0;
  for (let at = text.indexOf(from); at !== -1; at = text.indexOf(from, at + 1)) count++;
  return count;
}

export function replaceUnique(text, from, to) {
  const count = anchorCount(text, from);
  return { count, text: count === 1 ? text.replace(from, () => to) : null };
}
