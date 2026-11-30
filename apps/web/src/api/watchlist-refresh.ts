import {useEffect} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {api,currentProfileId} from '../lib/api';

// Each short request releases the account lock before the next title is considered.
export function useWatchlistRefresh(enabled:boolean) {
  const profile=currentProfileId(), client=useQueryClient();
  useEffect(()=>{
    if (!enabled || !profile || document.hidden || import.meta.env.VITE_MOA_LITE!=='1') return;
    const controller=new AbortController();
    const hide=()=>{if(document.hidden) controller.abort();};
    document.addEventListener('visibilitychange',hide);
    let timer=window.setTimeout(()=>void refresh(2),1500);
    async function refresh(left:number) {
      if (controller.signal.aborted || currentProfileId()!==profile) return;
      try {
        const result=await api<{checked:boolean}>('/watchlist/refresh-one',{signal:controller.signal});
        if (!result.checked || controller.signal.aborted) return;
        await client.invalidateQueries({queryKey:['watchlist']});
        if (left>1 && !controller.signal.aborted) timer=window.setTimeout(()=>void refresh(left-1),1000);
      } catch { /* User can still refresh the title directly. */ }
    }
    return ()=>{clearTimeout(timer);controller.abort();document.removeEventListener('visibilitychange',hide);};
  },[enabled,profile,client]);
}
