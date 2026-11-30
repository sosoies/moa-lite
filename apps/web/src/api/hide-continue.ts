import { useQueryClient } from '@tanstack/react-query';
import type { MediaCard } from '@moa/shared';
import { api, currentProfileId } from '../lib/api';

export function useHideContinue() {
  const client = useQueryClient();
  const profile = currentProfileId();
  return async (card: MediaCard) => {
    if (!card.continueAsOf || profile !== currentProfileId()) throw new DOMException('Home changed', 'AbortError');
    const query = new URLSearchParams({ asOf: card.continueAsOf });
    if (card.groupId) {
      query.set('groupId', card.groupId);
      query.set('resumeMediaId', card.resumeMediaId ?? card.id);
    }
    try {
      await api(`/home/continue/${encodeURIComponent(card.id)}/hidden?${query}`, { method: 'PUT' });
    } finally {
      // Read the latest snapshot: a delayed hide may already have been superseded by playback.
      if (profile === currentProfileId()) await client.invalidateQueries({ queryKey: ['home'] });
    }
  };
}
