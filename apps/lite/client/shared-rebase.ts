type Row = Record<string, any>;
// Redis and SQLite can return the same JSON object with different field order.
function equal(a: any, b: any): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
}
const by = (rows: Row[] = [], field: string) => new Map(rows.map(row => [row[field], row]));

/** Only the editable source flags are independent of the installed package and its rollback. */
const flags = ['enabled', 'type', 'live'];
function installation(row: Row | undefined, backup: Row | undefined) {
  if (!row) return undefined;
  const {enabled, type, live, ...file} = row;
  return {file, backup};
}

/** On overlap the committed change wins. Keep disjoint edits without blocking account synchronization. */
export function rebaseShared(before: any, pending: any, remote: any, onConflict?: () => void) {
  if (!pending) return remote;
  function choose<T>(old: T, draft: T, current: T): T {
    if (equal(old, draft) || equal(draft, current)) return current;
    if (equal(old, current)) return draft;
    onConflict?.();
    return current;
  }

  const [base, local, latest] = [before, pending, remote].map(value => ({
    sources: by(value?.sources, 'id'),
    backups: by(value?.backups, 'source_id'),
    repos: by(value?.repositories, 'url')
  }));
  const sources = new Map(latest.sources), backups = new Map(latest.backups);
  for (const id of new Set([...base.sources.keys(), ...local.sources.keys()])) {
    const old = base.sources.get(id), draft = local.sources.get(id), current = latest.sources.get(id);
    if (!old || !draft || !current) {
      // Concurrent installation/removal must also account for edits made to the live flags.
      const states = [base, local, latest].map(state => [state.sources.get(id), state.backups.get(id)] as const);
      const [row, backup] = choose(states[0], states[1], states[2]);
      if (row) sources.set(id, row); else sources.delete(id);
      if (row && backup) backups.set(id, backup); else backups.delete(id);
      continue;
    }
    const bundles = [base, local, latest].map(state => installation(state.sources.get(id), state.backups.get(id)));
    const result = choose(bundles[0], bundles[1], bundles[2])!;
    const row: Row = {...result.file};
    for (const field of flags) {
      if (field in old || field in draft || field in current) row[field] = choose(old[field], draft[field], current[field]);
    }
    sources.set(id, row);
    if (result.backup) backups.set(id, result.backup); else backups.delete(id);
  }

  const repositories = new Map(latest.repos);
  for (const url of new Set([...base.repos.keys(), ...local.repos.keys()])) {
    const row = choose(base.repos.get(url), local.repos.get(url), latest.repos.get(url));
    if (row) repositories.set(url, row); else repositories.delete(url);
  }
  // Compare only edited columns before uploading a rebased snapshot.
  const result = {...remote, sources: [...sources.values()], backups: [...backups.values()], repositories: [...repositories.values()]};
  const navigation = choose(before?.navigation ?? null, pending.navigation ?? null, remote?.navigation ?? null);
  if (navigation !== (remote?.navigation ?? null)) result.navigation = navigation;
  if (equal(result.sources, remote?.sources ?? []) && equal(result.backups, remote?.backups ?? []) &&
      equal(result.repositories, remote?.repositories ?? []) && equal(navigation, remote?.navigation ?? null)) return remote;
  return result;
}
