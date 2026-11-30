/** Preserve pending admin edits when another device changes the shared installation index. */
export function rebaseShared(before: any, pending: any, remote: any) {
  if (!pending) return remote;
  const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const result = { ...remote };
  for (const [name, key] of [
    ['sources', 'id'],
    ['backups', 'source_id'],
    ['repositories', 'url']
  ]) {
    const base = new Map<string, any>((before?.[name] ?? []).map((v: any) => [v[key], v]));
    const local = new Map<string, any>((pending[name] ?? []).map((v: any) => [v[key], v]));
    const merged = new Map<string, any>((remote?.[name] ?? []).map((v: any) => [v[key], v]));
    for (const id of new Set([...base.keys(), ...local.keys()])) {
      const old = base.get(id),
        proposal = local.get(id),
        latest = merged.get(id);
      if (equal(old, proposal)) continue;
      if (equal(old, latest) || equal(proposal, latest)) {
        if (proposal) merged.set(id, proposal);
        else merged.delete(id);
      } else if (old && latest && proposal) {
        const row = { ...latest };
        for (const field of Object.keys(proposal)) {
          if (equal(proposal[field], old[field])) continue;
          if (!equal(latest[field], old[field]) && !equal(latest[field], proposal[field]))
            throw new Error('shared-settings-conflict');
          row[field] = proposal[field];
        }
        merged.set(id, row);
      } else throw new Error('shared-settings-conflict');
    }
    result[name] = [...merged.values()];
  }
  if (!equal(before?.navigation ?? null, pending.navigation ?? null)) result.navigation = pending.navigation;
  return result;
}
