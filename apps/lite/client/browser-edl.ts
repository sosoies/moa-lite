import type { BrowserEdlStream } from '@moa/shared';
import { Buffer } from 'buffer';

type EdlStream = BrowserEdlStream;
const fail = (code = 'unsupported-edl') => { throw new Error(code); };
/** mpv length quoting counts UTF-8 bytes, not JavaScript characters. */
function parseEdl(input: string): EdlStream[] {
  if (!input.startsWith('edl://') || Buffer.byteLength(input) > 2 * 1024 * 1024) return fail('invalid-edl');
  const data = Buffer.from(input.slice(6)), streams: EdlStream[] = [{ segments: [] }];
  let pos = 0;
  while (pos < data.length) {
    if ([10, 59].includes(data[pos])) { pos++; continue; }
    const fields: string[] = [];
    do {
      let prefix = '';
      const begin = pos;
      while (pos < data.length && ![44, 59, 10].includes(data[pos])) {
        if (data[pos] === 37 && (pos === begin || /^(file|start|length)=$/.test(data.subarray(begin,pos).toString()))) break;
        pos++;
      }
      prefix = data.subarray(begin, pos).toString();
      if (data[pos] === 37) {
        if (prefix && !prefix.endsWith('=')) return fail('invalid-edl');
        const end = data.indexOf(37, pos + 1), raw = data.subarray(pos + 1, end).toString();
        if (end < 0 || !/^\d+$/.test(raw)) return fail('invalid-edl');
        const length = Number(raw); pos = end + 1;
        if (!Number.isSafeInteger(length) || length < 1 || pos + length > data.length) return fail('invalid-edl');
        prefix += data.subarray(pos, pos + length).toString('utf8'); pos += length;
        if (pos < data.length && ![44, 59, 10].includes(data[pos])) return fail('invalid-edl');
      }
      fields.push(prefix);
      if (data[pos] !== 44) break;
      pos++;
    } while (pos <= data.length);
    let stream = streams[streams.length - 1];
    if (fields[0].startsWith('!')) {
      if (fields[0] === '!new_stream' && fields.length === 1) {
        if (stream.segments.length) streams.push({ segments: [] });
      } else if (fields[0] === '!delay_open' && !stream.segments.length && !stream.type) {
        const values = Object.fromEntries(fields.slice(1).map(f => f.split('=')));
        if (!['video','audio'].includes(values.media_type) || fields.slice(1).some(f => !/^(media_type|codec)=/.test(f))) return fail();
        if (values.codec && !['h264','hevc','aac','mp3'].includes(values.codec)) return fail('unsupported-edl-codec');
        stream.type = values.media_type as EdlStream['type'];
      } else return fail('unsupported-edl-header');
      continue;
    }
    const values: Record<string,string> = {};
    fields.forEach((f, i) => {
      const named = /^(file|start|length)=(.*)$/s.exec(f), name = named?.[1] || ['file','start','length'][i];
      if (!name || name in values || !named && i > 0 && f.includes('=')) return fail();
      values[name] = named ? named[2] : f;
    });
    let url: URL;
    try { url = new URL(values.file); } catch { return fail('unsupported-edl-url'); }
    if (url.protocol !== 'https:' || url.username || url.password || /[\r\n]/.test(values.file)) return fail('unsupported-edl-url');
    const start = Number(values.start || 0), length = Number(values.length);
    if (!Number.isFinite(start) || start < 0 || values.length !== undefined && (!Number.isFinite(length) || length <= 0 || length > 86400)) return fail('unsupported-edl-timing');
    stream.segments.push({ url: url.href, start, ...(values.length !== undefined && {length}) });
    if (stream.segments.length > 256 || streams.length > 16) return fail('edl-limit');
  }
  if (streams.some(s => !s.segments.length)) return fail('invalid-edl');
  return streams;
}

const playlist = (url: string) => /\.m3u8(?:[?#]|$)/i.test(url);
const mp4 = (url: string) => /\.(?:mp4|m4[av]|m4s)(?:[?#]|$)/i.test(url);

export function browserEdl(raw: string, audios?: Array<{file: string; label: string}>) {
  try {
    const streams: EdlStream[] = raw.startsWith('edl://') ? parseEdl(raw) : [];
    if (audios?.length) {
      if (streams.length || audios.length > 15) return;
      for (const [i, entry] of [{file: raw, label: ''}, ...audios].entries()) {
        const url = new URL(entry.file);
        if (url.protocol !== 'https:' || url.username || url.password) return;
        streams.push({type: i ? 'audio' : 'video', label: entry.label, segments: [{url: url.href, start: 0}]});
      }
    }
    if (!streams.length || streams.length > 1 && (streams.filter(s => s.type === 'video').length !== 1 || streams.some(s => !s.type))) return;
    if (streams.length === 1 && streams[0].type === 'audio') return;
    if (streams.length > 1 && streams.every(s => s.segments.length === 1 && !s.segments[0].start && s.segments[0].length === undefined && playlist(s.segments[0].url)))
      return {kind: 'hls' as const, streams};
    if (streams.length > 1 && streams.every(s => s.segments.length === 1 && !s.segments[0].start && s.segments[0].length === undefined && mp4(s.segments[0].url)))
      return {kind: 'separate' as const, streams};
    if (streams.every(s => s.segments.every(part => mp4(part.url) && part.length !== undefined))) {
      const durations = streams.map(s => s.segments.reduce((total, part) => total + part.length!, 0));
      if (Math.max(...durations) > 86400 || Math.max(...durations) - Math.min(...durations) > 0.25) return;
      return {kind: 'fragments' as const, streams};
    }
  } catch { /* Other candidate streams can still be played. */ }
}
