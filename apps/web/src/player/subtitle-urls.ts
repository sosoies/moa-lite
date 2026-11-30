type LocalTrack = {id: string; format: string; __content: string};
type FileUrl = {key: string; scope: string; url: string; sessions: number; readers: number};
type Session = {scope: string; tracks: Map<string,FileUrl>};

export function subtitleScope(account: string, profile: string | null, episode?: string) {
  return JSON.stringify([account,profile,episode ?? null]);
}

/** Live sessions own their tracks. Only unclaimed URLs compete for the short-lived reuse cache. */
export class SubtitleUrls {
  private readonly sessions = new Map<string,Session>();
  private readonly entries = new Map<string,FileUrl>();
  private readonly byUrl = new Map<string,FileUrl>();
  private readonly recent = new Map<string,FileUrl>();

  open(session: string, scope: string) {
    if (!this.sessions.has(session)) this.sessions.set(session,{scope,tracks:new Map()});
  }

  get(scope: string, track: LocalTrack, ownerSessionId?: string) {
    const key = JSON.stringify([scope,track.id,track.format,track.__content]);
    let file = this.entries.get(key);
    if (!file) {
      const url = URL.createObjectURL(new Blob([track.__content],{type:track.format === 'ass' ? 'text/x-ssa' : 'text/vtt'}));
      file = {key,scope,url,sessions:0,readers:0};
      this.entries.set(key,file); this.byUrl.set(url,file);
    }
    this.recent.delete(key);
    for (const [id, session] of this.sessions) {
      if (session.scope !== scope || (ownerSessionId && ownerSessionId !== id)) continue;
      const previous = session.tracks.get(track.id);
      if (previous === file) continue;
      session.tracks.set(track.id,file);
      file.sessions++;
      if (previous && --previous.sessions === 0) this.recent.set(previous.key,previous);
    }
    if (!file.sessions) this.recent.set(key,file);
    while (this.recent.size > 64) this.retire(this.recent.values().next().value!);
    return file.url;
  }

  /** A displayed track or one carried to another edition may still be reading a retired revision. */
  hold(url?: string) {
    const file = url && this.byUrl.get(url);
    if (!file) return;
    file.readers++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--file.readers === 0 && this.entries.get(file.key) !== file) this.revoke(file);
    };
  }

  close(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    for (const file of session.tracks.values()) if (--file.sessions === 0) this.retire(file);
    if (![...this.sessions.values()].some(other => other.scope === session.scope))
      for (const file of this.recent.values()) if (file.scope === session.scope) this.retire(file);
  }

  clear() {
    for (const file of this.byUrl.values()) URL.revokeObjectURL(file.url);
    this.sessions.clear(); this.entries.clear(); this.byUrl.clear(); this.recent.clear();
  }

  private retire(file: FileUrl) {
    this.entries.delete(file.key); this.recent.delete(file.key);
    if (!file.readers) this.revoke(file);
  }

  private revoke(file: FileUrl) {
    if (this.byUrl.delete(file.url)) URL.revokeObjectURL(file.url);
  }
}

export const subtitleUrls = new SubtitleUrls();
