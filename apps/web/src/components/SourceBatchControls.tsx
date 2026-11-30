import {useEffect,useRef,useState} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import type {VideoSource} from '@moa/shared';
import {api} from '../lib/api';
import {Button} from './ui';

type Action = 'enable'|'disable'|'prefetch';
export function SourceBatchControls({sources,select,onRemove}:{sources:VideoSource[]; select:(ids:string[])=>void; onRemove:()=>void}) {
  const client = useQueryClient(), run = useRef<AbortController|null>(null);
  const [progress,setProgress] = useState(''),[busy,setBusy] = useState(false);
  useEffect(()=>()=>run.current?.abort(),[]);
  async function start(action:Action) {
    if (run.current || !sources.length) return;
    const control = new AbortController(), candidates = sources.filter(s=>action!=='prefetch'||s.enabled&&!s.live);
    run.current = control; setBusy(true);
    const pending = new Set(sources.map(s=>s.id)), until = Date.now()+45_000;
    let completed = 0, failed = 0;
    const stopOnHide = () => { if (document.hidden) control.abort(); };
    document.addEventListener('visibilitychange',stopOnHide);
    try {
      for (const source of candidates) {
        if (control.signal.aborted || document.hidden || action==='prefetch' && (Date.now()>=until || completed+failed>=6)) break;
        const path = '/sources/'+encodeURIComponent(source.id);
        setProgress(`${completed+failed+1}/${candidates.length} · ${source.name}`);
        try {
          if (action==='prefetch') await api(path+'/prefetch',{signal:control.signal});
          else await api(path,{method:'PATCH',body:{enabled:action==='enable'},signal:control.signal});
          completed++; pending.delete(source.id);
        } catch { if(control.signal.aborted) break; failed++; }
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      setProgress(`완료 ${completed}개 · 실패 ${failed}개 · 남은 선택 ${pending.size}개`);
      select([...pending]);
      await client.invalidateQueries({queryKey:['sources']});
    } finally {document.removeEventListener('visibilitychange',stopOnHide);run.current=null;setBusy(false);}
  }
  return <div className="source-bulk"><span>선택 {sources.length}개</span>
    <Button disabled={busy||!sources.length} onClick={()=>void start('enable')}>사용</Button>
    <Button disabled={busy||!sources.length} onClick={()=>void start('disable')}>중지</Button>
    <Button disabled={busy||!sources.some(s=>s.enabled&&!s.live)} onClick={()=>void start('prefetch')}>인기 목록 미리 받기</Button>
    <Button disabled={busy||!sources.length} onClick={onRemove}>삭제</Button>
    {busy && <Button onClick={()=>run.current?.abort()}>남은 작업 취소</Button>}
    <span role="status">{progress}</span></div>;
}
