import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { MediaCard, MediaDetail } from '@moa/shared';
import { api } from '../lib/api';

export function EndRecommendation({mediaId}: {mediaId: string}) {
  const navigate = useNavigate();
  const [round, setRound] = useState(0), [request, setRequest] = useState(0);
  const [cards, setCards] = useState<MediaCard[]>();
  const [error, setError] = useState(''), [opening, setOpening] = useState(false);
  const playback = useRef<AbortController | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    setCards(undefined); setError(''); setRound(0);
    void api<MediaCard[]>('/discovery/random?exclude=' + encodeURIComponent(mediaId), {signal: stop.signal})
      .then(list => { if (!stop.signal.aborted) setCards(list); })
      .catch(() => { if (!stop.signal.aborted) setError('추천 작품을 불러오지 못했어요.'); });
    return () => { stop.abort(); playback.current?.abort(); };
  }, [mediaId, request]);
  const card = cards?.[round];
  const play = async () => {
    if (!card || opening) return;
    const stop = new AbortController();
    playback.current = stop; setOpening(true); setError('');
    try {
      const detail = await api<MediaDetail>('/media/' + encodeURIComponent(card.id),{signal: stop.signal});
      if (stop.signal.aborted) return;
      const target = detail.playTarget;
      navigate(target ? '/watch/' + encodeURIComponent(target.episodeId) : '/title/' + encodeURIComponent(card.id));
    } catch { if (!stop.signal.aborted) setError('추천 작품을 열지 못했어요.'); }
    finally { if (!stop.signal.aborted) setOpening(false); }
  };
  return <div className="end-recommendation">
    {card && <button onClick={() => void play()} disabled={opening}>추천 작품 · {card.title} 재생</button>}
    {cards && cards.length > 1 && <button disabled={opening} onClick={() => { setError(''); setRound((round+1)%cards.length); }}>다른 추천</button>}
    {error && <span role="status">{error} {!card && <button onClick={() => setRequest(current => current + 1)}>다시 찾기</button>}</span>}
  </div>;
}
