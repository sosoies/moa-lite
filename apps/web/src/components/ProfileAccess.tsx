import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Navigate } from 'react-router-dom';
import { api, currentProfileId } from '../lib/api';

export type PinStatus = { protectedProfiles: string[]; unlocked: {profile:string; expires:number} | null };
export const pinStatusKey = ['profile-pins'] as const;
export const readPinStatus = () => api<PinStatus>('/lite/profile-pins/status');
export function ProfileEntry({children}: {children:React.ReactNode}) {
  const profile = currentProfileId();
  const state = useQuery({ queryKey:pinStatusKey, queryFn:readPinStatus, staleTime:0, refetchOnMount:'always', refetchOnWindowFocus:'always', retry:false });
  const [,tick] = useState(0);
  const expires = state.data?.unlocked?.expires;
  useEffect(() => {
    if (!expires || expires <= Date.now()) return;
    const timer = setTimeout(() => tick(v => v+1),expires-Date.now()+1);
    return () => clearTimeout(timer);
  },[expires]);
  if (state.isError) return <p className="form-error" role="alert">프로필 잠금 상태를 확인하지 못했어요. <button onClick={() => void state.refetch()}>다시 시도</button></p>;
  if (!state.data || !state.isFetchedAfterMount && state.isFetching) return null;
  const {protectedProfiles,unlocked} = state.data;
  if (!profile || protectedProfiles.includes(profile) && (unlocked?.profile !== profile || unlocked.expires <= Date.now())) return <Navigate to="/profiles" replace />;
  return <>{children}</>;
}
