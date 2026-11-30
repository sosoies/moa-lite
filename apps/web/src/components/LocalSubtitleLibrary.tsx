import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, currentProfileId } from '../lib/api';
import { cachedUpload, localUploadShelf, removeLocalUpload } from '../player/subtitle-file-cache';
import { saveSubtitleBlob } from '../player/subtitle-files';
import { Button, ConfirmDialog } from './ui';

interface Row {id: string; source: 'online' | 'translation' | 'upload'; label: string; title?: string; episodeTitle?: string; episodeId?: string}
const path = (row: Row) => '/subtitle-library/' + row.source + '/' + encodeURIComponent(row.id);

export function LocalSubtitleLibrary() {
  const profile = currentProfileId();
  const [memory, setMemory] = useState<{days:number; count:number}>();
  const [days, setDays] = useState('');
  const [clearing, setClearing] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [version, reload] = useState(0), [query, filter] = useState('');
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [deleting, setDeleting] = useState<Row>();
  useEffect(() => {
    const stop = new AbortController();
    setRows([]); setError('');
    Promise.all([api<Row[]>('/subtitle-library',{signal:stop.signal}),localUploadShelf(),
      api<{days:number; count:number}>('/subtitle-memory',{signal:stop.signal})]).then(([saved, uploads, memory]) => {
      if (!stop.signal.aborted) { setMemory(memory); setDays(String(memory.days)); }
      if (!stop.signal.aborted) setRows([...saved,...uploads.map(row => ({...row,source:'upload' as const}))]);
    }).catch(() => { if (!stop.signal.aborted) setError('저장한 자막을 읽지 못했어요.'); });
    return () => stop.abort();
  }, [profile,version]);
  const updateMemory = async (method: 'PATCH' | 'DELETE') => {
    if (busy || profile !== currentProfileId()) return;
    setBusy(true); setError('');
    try {
      const next = await api<{days:number; count:number}>('/subtitle-memory',{method,...(method === 'PATCH' && {body:{days:Number(days)}})});
      setMemory(next); setDays(String(next.days)); setClearing(false);
    } catch { setError('선택 기억을 변경하지 못했어요.'); }
    finally { setBusy(false); }
  };
  const download = async (row: Row) => {
    setError('');
    try {
      if (row.source === 'upload') {
        const track = await cachedUpload(row.id,new AbortController().signal);
        if (!track) throw new Error();
        try { const blob = await (await fetch(track.url)).blob(); if (profile === currentProfileId()) saveSubtitleBlob(blob,row.label,track.format); }
        finally { URL.revokeObjectURL(track.url); }
      } else {
        const result = await api<{content: string; format: 'vtt'|'ass'}>(path(row));
        if (profile === currentProfileId()) saveSubtitleBlob(new Blob([result.content],{type:result.format === 'ass' ? 'text/plain' : 'text/vtt'}),[row.title,row.episodeTitle,row.label].filter(Boolean).join(' · '),result.format);
      }
    } catch { setError('자막 파일을 내보내지 못했어요.'); }
  };
  const remove = async () => {
    if (!deleting || busy || profile !== currentProfileId()) return;
    setBusy(true);
    try {
      if (deleting.source === 'upload') await removeLocalUpload(deleting.id);
      else await api(path(deleting),{method:'DELETE'});
      setDeleting(undefined); reload(v => v+1);
    } catch { setError('자막을 삭제하지 못했어요. 번역 중인 자막은 작업이 끝난 뒤 삭제해 주세요.'); setDeleting(undefined); }
    finally { setBusy(false); }
  };
  const shown = rows.filter(row => [row.label,row.title,row.episodeTitle].join(' ').toLowerCase().includes(query.toLowerCase().trim()));
  return <section className="settings-group"><h2>자막 선택 기억</h2>
    <div className="settings-card"><div className="setting"><div><b>선택 보관 기간</b><small>이 프로필의 자막 선택과 끄기를 {memory?.count ?? 0}개 기억해요.</small></div>
      <label><input aria-label="자막 선택 보관 기간" className="setting-input" type="number" min="1" max="3650" value={days} onChange={e=>setDays(e.target.value)} /> 일</label>
      <Button disabled={busy || !memory || Number(days)===memory.days || !Number.isInteger(Number(days)) || Number(days)<1 || Number(days)>3650} onClick={() => void updateMemory('PATCH')}>저장</Button>
    </div><div className="setting"><span>이 프로필의 선택 기억 지우기</span><Button disabled={busy || !memory} onClick={() => setClearing(true)}>기억 지우기</Button></div></div>
    {clearing && <ConfirmDialog title="이 프로필의 자막 선택 기억을 지울까요?" busy={busy} confirmLabel="기억 지우기" onConfirm={() => void updateMemory('DELETE')} onClose={() => setClearing(false)}>다른 기기에도 반영돼요. 저장한 자막 파일은 계속 사용할 수 있어요.</ConfirmDialog>}
    <h2>저장한 자막 · 이 기기</h2><div className="settings-card">
    <div className="setting"><input aria-label="저장한 자막 검색" placeholder="작품·자막 검색" value={query} onChange={e=>filter(e.target.value)} /></div>
    {shown.map(row => <div className="setting" key={path(row)}>
      <div><b>{row.label}</b>{row.episodeId && <small><Link to={'/watch/'+encodeURIComponent(row.episodeId)}>{[row.title,row.episodeTitle].filter(Boolean).join(' · ') || '회차 재생'}</Link></small>}</div>
      <Button onClick={() => void download(row)}>내보내기</Button><Button onClick={() => setDeleting(row)}>삭제</Button>
    </div>)}
    {!shown.length && <p className="settings-hint">표시할 자막이 없어요.</p>}
    {error && <p role="alert">{error} <button onClick={() => reload(v=>v+1)}>다시 읽기</button></p>}
  </div>{deleting && <ConfirmDialog title="기기에 저장한 자막을 삭제할까요?" busy={busy} onConfirm={() => void remove()} onClose={() => setDeleting(undefined)} confirmLabel="삭제">{deleting.label}</ConfirmDialog>}</section>;
}
