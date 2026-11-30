import { pluginPackage, pluginUrl } from '../../../packages/shared/src/plugin-package.js';
import { safeZipPath } from '../../../packages/subtitles-ko/src/archive-path.js';
import { importZip } from './subtitle-zip';
export const officialPlugins = [
  ['anime-schedule', '요일별 신작'],
  ['trending-titles', '인기 작품'],
  ['title-people', '출연진·제작진'],
  ['release-calendar', '한국 개봉·방영 일정'],
  ['watchlist-news', '찜한 작품 소식'],
  ['korean-boxoffice', '국내 극장 박스오피스'],
  ['title-reviews', '작품 리뷰']
] as const;
const decoder = new TextDecoder('utf-8', { fatal: true });
type Part = { name: string; content: string };
export function unpackPlugin(input: { files?: Part[]; archive?: string }) {
  let files = input.files;
  if (input.archive && !files) {
    if (input.archive.length > Math.ceil(4194304 / 3) * 4) throw new Error('ZIP은 최대 4MB예요.');
    const raw = Uint8Array.from(atob(input.archive), (c) => c.charCodeAt(0));
    files = importZip(raw, 'plugin').map((f) => ({ name: f.name, content: decoder.decode(f.content) }));
  }
  if (
    !files?.length ||
    files.length > 256 ||
    new Set(files.map((f) => f.name)).size !== files.length ||
    files.some(
      (f) =>
        !safeZipPath(f.name) ||
        f.name.includes('\\') ||
        f.name.length > 512 ||
        typeof f.content !== 'string' ||
        new TextEncoder().encode(f.content).length > 262144
    )
  )
    throw new Error('플러그인 파일을 확인해 주세요.');
  if (files.length === 1 && /\.json$/i.test(files[0].name) && !/(?:^|\/)manifest\.json$/i.test(files[0].name))
    return pluginPackage(JSON.parse(files[0].content.replace(/^\uFEFF/, '')));
  const candidates = files.filter((f) => /(?:^|\/)manifest\.json$/i.test(f.name));
  if (!candidates.length) candidates.push(...files.filter((f) => /\.moa-plugin\.json$/i.test(f.name)));
  candidates.sort((a, b) => a.name.split('/').length - b.name.split('/').length);
  const file = candidates[0];
  if (!file || file.name.split('/').length === candidates[1]?.name.split('/').length)
    throw new Error('설치할 매니페스트를 하나로 지정해 주세요.');
  const manifest = JSON.parse(file.content.replace(/^\uFEFF/, ''));
  if (manifest.script === undefined && manifest.html === undefined) {
    const root = file.name.slice(0, file.name.lastIndexOf('/') + 1);
    const entries = files.filter((f) => f.name === root + 'plugin.js' || f.name === root + 'index.html');
    if (entries.length !== 1) throw new Error('실행 파일이 하나 필요해요.');
    manifest[entries[0].name.endsWith('.js') ? 'script' : 'html'] = entries[0].content;
  }
  return pluginPackage(manifest);
}
export async function readPluginUrl(raw: string, limit: number, signal?: AbortSignal, install = false) {
  const url = pluginUrl(raw);
  if (new URL(url).origin === location.origin) throw new Error('외부 HTTPS 주소를 입력해 주세요.');
  let response: Response;
  try {
    response = await fetch(url, {
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: install ? 'follow' : 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000)
    });
  } catch (error) {
    if (!install || !(error instanceof TypeError) || signal?.aborted) throw error;
    const { connectorAvailable, connectorHttp } = await import('./connector');
    if (!(await connectorAvailable()))
      throw new Error(
        '이 링크는 브라우저에서 열 수 없어요. 패키지 파일을 선택하거나 허용된 PC 연결 확장으로 열어 주세요.'
      );
    const result = await connectorHttp({ url, method: 'GET', options: { followRedirects: true } }, signal);
    if (
      result.statusCode !== 200 ||
      typeof result.bytes !== 'string' ||
      result.bytes.length > Math.ceil(limit / 3) * 4
    )
      throw new Error('플러그인 다운로드에 실패했어요.');
    return Uint8Array.from(atob(result.bytes), (c) => c.charCodeAt(0));
  }
  if (response.redirected) pluginUrl(response.url);
  if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > limit)
    throw new Error('파일을 가져올 수 없어요.');
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > limit) {
        await reader.cancel();
        throw new Error('파일이 너무 커요.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}
export function base64(bytes: Uint8Array) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}
export async function previewPlugin(input: any, signal?: AbortSignal) {
  if (input.official && officialPlugins.some(([id]) => id === input.official)) {
    const response = await fetch('/runtime/official/' + input.official + '.json', {
      signal,
      credentials: 'omit'
    });
    if (!response.ok) throw new Error('공식 플러그인 파일을 읽지 못했어요.');
    return pluginPackage(await response.json());
  }
  if (!input.url) return unpackPlugin(input);
  const bytes = await readPluginUrl(input.url, 4194304, signal, true);
  const p =
    bytes[0] === 0x50 && bytes[1] === 0x4b
      ? unpackPlugin({ archive: base64(bytes) })
      : pluginPackage(JSON.parse(decoder.decode(bytes)));
  return { ...p, updateUrl: pluginUrl(input.url) };
}
