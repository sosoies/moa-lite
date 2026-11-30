import { useMutation } from '@tanstack/react-query';
import type {Settings} from '@moa/shared';
import { useResetDismissals } from '../api/recommendations';
import { Button, Toggle } from './ui';

export function RecommendationSettings({settings,save}:{settings:Settings;save:(patch:Partial<Settings>)=>void}) {
  const reset = useMutation({mutationFn:useResetDismissals()});
  return <section className="settings-group"><h2>취향 기반 추천</h2><div className="settings-card">
    <div className="setting"><div><b>홈에서 추천 보기</b><small>최근 시청한 작품과 내 목록을 기반으로 추천해요.</small></div>
      <Toggle label="홈에서 추천 보기" checked={settings.recommendationsEnabled!==false} onChange={value=>save({recommendationsEnabled:value})}/></div>
    <div className="setting"><div><b>AniList 애니 추천</b><small>원제·연도·형식이 일치한 애니메이션의 추천을 보충해요.</small></div>
      <Toggle label="AniList 애니 추천" checked={settings.anilistRecommendationsEnabled===true} onChange={value=>save({anilistRecommendationsEnabled:value})}/></div>
    <div className="setting"><span>관심 없음으로 숨긴 추천</span><Button disabled={reset.isPending} onClick={()=>reset.mutate()}>모두 복원</Button></div>
    {reset.isError && <p role="alert">복원하지 못했어요. 다시 시도해 주세요.</p>}
  </div></section>;
}
