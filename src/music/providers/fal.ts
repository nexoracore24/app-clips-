import { PlatformError } from '../../core/errors.ts';
import { download } from '../../core/http.ts';
import { falPoll, falStart } from '../../video/providers/fal.ts';
import { tagged, type MusicProvider } from './types.ts';

// MiniMax Music en fal.ai. Contrato tomado del SDK oficial @fal-ai/client 1.11 (MinimaxMusicV25Input).
const TAGS: [RegExp, string][] = [[/intro/i, 'Intro'], [/pre/i, 'Pre Chorus'], [/estribillo|chorus|coro/i, 'Chorus'], [/puente|bridge/i, 'Bridge'], [/final|outro|cierre/i, 'Outro'], [/instrumental|solo/i, 'Inst']];
export const fal: MusicProvider = {
  id: 'fal', label: 'MiniMax (fal.ai)', env: 'FAL_KEY', configured: () => !!process.env.FAL_KEY,
  models: [{ id: 'fal-ai/minimax-music/v2.6', label: 'Music 2.6', maxSeconds: 300, usdSong: 0.15, exact: false }],
  async start(r) {
    const lyrics = tagged(r.sections.map((s) => ({ ...s, name: TAGS.find(([re]) => re.test(s.name))?.[1] ?? 'Verse' })));
    if (lyrics.length > 3500) throw new PlatformError('permanent', 'lyrics_long', 'La letra es demasiado larga para este modelo (máximo 3.500 letras). Acórtala.');
    const prompt = `${r.style}. ${r.language ? `Sung in ${r.language}. ` : ''}About ${r.seconds} seconds long.`.slice(0, 2000);
    return falStart(r.model, r.instrumental ? { prompt, is_instrumental: true } : { prompt, lyrics });
  },
  async poll(id) {
    const r = await falPoll(id); if (!r) return null;
    if (!r.audio?.url) throw new PlatformError('permanent', 'fal_empty', 'fal.ai terminó sin entregar ninguna canción.');
    return download(r.audio.url);
  },
};
