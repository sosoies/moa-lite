import { useLayoutEffect, useRef, useState } from 'react';
import type { Settings } from '@moa/shared';
import { currentProfileId } from '../lib/api';

type Patch = Partial<Settings>;
type Field = keyof Settings;
type Failure = { field: Field; group: string; patch: Patch; origin: HTMLElement | null; pending: boolean; profile: string | null };

/** Retry just the last failed edit to a field. Other controls can still be changed. */
export function useSettingSaveFeedback(write: (patch: Patch) => Promise<void>) {
  const profile = currentProfileId(), latest = useRef(new Map<Field, Patch>());
  const [failures, setFailures] = useState<Failure[]>([]);

  const persist = async (patch: Patch, group: string, origin: HTMLElement | null, retrying: boolean) => {
    const fields = Object.keys(patch) as Field[];
    for (const field of fields) latest.current.set(field, patch);
    setFailures(old => old.flatMap(item => item.profile !== profile || !fields.includes(item.field)
      ? [item] : retrying ? [{ ...item, pending: true }] : []));
    let saved = true;
    try { await write(patch); } catch { saved = false; }
    if (currentProfileId() !== profile) return false;
    const active = fields.filter(field => latest.current.get(field) === patch);
    if (active.length && (!saved || retrying)) setFailures(old => [
      ...old.filter(item => item.profile !== profile || !active.includes(item.field)),
      ...(!saved ? active.map(field => ({field, group, patch, origin, pending: false, profile})) : [])
    ]);
    return saved;
  };
  const save = (patch: Patch, group = Object.keys(patch)[0]) =>
    persist(patch, group, document.activeElement instanceof HTMLElement ? document.activeElement : null, false);
  const feedback = (group: string) => {
    const failed = failures.filter(item => item.profile === profile && item.group === group);
    if (!failed.length) return null;
    const retry = () => {
      const patch = Object.fromEntries(failed.map(item => [item.field, item.patch[item.field]]));
      return persist(patch, group, failed[0].origin, true);
    };
    return <SettingSaveError origin={failed[0].origin} pending={failed.some(item => item.pending)} retry={retry} />;
  };
  return { save, feedback };
}

function SettingSaveError({ origin, pending, retry }: { origin: HTMLElement | null; pending: boolean; retry: () => Promise<boolean> }) {
  const button = useRef<HTMLButtonElement>(null), busy = useRef(false);
  useLayoutEffect(() => {
    const node = button.current;
    return () => { if (node === document.activeElement && origin?.isConnected) origin.focus(); };
  }, [origin]);
  return <p className="settings-error" role="alert" aria-busy={pending || undefined}>
    {pending ? '저장 중…' : '설정을 저장하지 못했어요.'} <button ref={button} type="button" className="text-btn" aria-disabled={pending || undefined}
      onClick={async () => { if (busy.current || pending) return; busy.current = true; try { await retry(); } finally { busy.current = false; } }}>다시 시도</button>
  </p>;
}
