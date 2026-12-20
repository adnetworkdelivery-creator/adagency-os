import { useRef, useState } from 'react';
import { api } from '../api.ts';
import { useLoad } from '../ui.tsx';
import type { Media } from '../Media.tsx';
import { clipEnd, docDuration, subtitleClips, suggestSfx, VOICES, type Segment, type TextClip, type Track, type VideoDoc } from '../../../shared/timeline.ts';

type Speech = { voiceover: boolean; subtitles: boolean; aiScript: boolean; languages: Record<string, string> };
type Task = { status: 'queued' | 'working' | 'ready' | 'failed'; error: string | null; result: any };
const uid = () => `c${Math.random().toString(36).slice(2, 10)}`;

async function waitFor(id: string): Promise<Task> {
  for (let i = 0; i < 800; i++) {
    const t = await api<Task>('GET', `/speech-tasks/${id}`);
    if (t.status === 'ready') return t;
    if (t.status === 'failed') throw new Error(t.error ?? 'Failed');
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error('Still working; check again later');
}

/** Voiceover, automatic subtitles and sound-effect suggestions. Results land on new tracks through `commit`, so Undo removes them. */
export function AudioTools({ doc, commit, businessId, time, media, reloadMedia, font }: {
  doc: VideoDoc; commit: (d: VideoDoc) => void; businessId: string; time: number; media: Media[]; reloadMedia: () => void; font: string;
}) {
  const speech = useLoad<Speech>('/speech').data;
  const latest = useRef(doc); latest.current = doc; // jobs finish later; apply to the document as it is then
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [lang, setLang] = useState('');
  const [script, setScript] = useState('');
  const [voice, setVoice] = useState<string>(VOICES[0].id);
  const [speed, setSpeed] = useState(1);
  const byId = new Map(media.map((m) => [m.id, m]));

  const addTrack = (kind: Track['kind'], clips: Track['clips']) => {
    const d = latest.current, tracks = structuredClone(d.tracks), t: Track = { id: uid(), kind, muted: false, hidden: false, clips };
    if (kind === 'audio') tracks.push(t); else tracks.splice(tracks.filter((x) => x.kind !== 'audio').length, 0, t);
    commit({ ...d, tracks });
  };
  const run = async (label: string, fn: () => Promise<string>) => {
    setBusy(label); setMsg(null);
    try { setMsg(await fn()); } catch (e) { setMsg((e as Error).message); } finally { setBusy(null); }
  };

  const subtitles = () => run('Transcribing…', async () => {
    const ids = [...new Set(doc.tracks.filter((t) => !t.muted).flatMap((t) => t.clips.flatMap((c) => (c.type === 'video' || c.type === 'audio') && c.volume > 0 && byId.get(c.mediaId!)?.hasAudio && byId.get(c.mediaId!)?.purpose !== 'music' && byId.get(c.mediaId!)?.purpose !== 'sound_effect' ? [c.mediaId!] : [])))];
    if (!ids.length) return 'No speech to subtitle: add clips or a voiceover with sound first (music and sound effects are skipped).';
    const task = await waitFor((await api<{ id: string }>('POST', `/businesses/${businessId}/transcriptions`, { mediaIds: ids, language: lang })).id);
    const vertical = latest.current.height > latest.current.width;
    const style: Omit<TextClip, 'id' | 'start' | 'duration' | 'text' | 'type'> = { font, bold: true, size: vertical ? 54 : 46, color: '#FFFFFF', background: '#000000B3', x: 0.5, y: vertical ? 0.72 : 0.86, align: 'center', animation: 'none' };
    const clips = subtitleClips(latest.current, task.result.transcripts as Record<string, Segment[]>, style).map((c) => ({ ...c, id: uid() }));
    if (!clips.length) return 'No speech was recognised in the clips on the timeline.';
    addTrack('text', clips);
    return `Added ${clips.length} subtitles on a new text track${task.result.languages.length ? ` (${task.result.languages.join(', ')})` : ''}. Check the wording: automatic transcripts can mishear names and numbers.`;
  });

  const writeScript = () => run('Writing…', async () => {
    const seconds = Math.max(5, Math.min(120, Math.round(docDuration(doc)) || 15));
    const v = VOICES.find((x) => x.id === voice)!;
    const r = await api<{ script: string; costUsd: number }>('POST', `/businesses/${businessId}/voiceover-script`, { seconds, language: v.label.split(' ·')[0] });
    setScript(r.script);
    return `Script for ${seconds} s written by AI (cost $${r.costUsd.toFixed(4)}). Edit it before generating the voice.`;
  });

  const voiceover = () => run('Generating voice…', async () => {
    const task = await waitFor((await api<{ id: string }>('POST', `/businesses/${businessId}/voiceovers`, { text: script, voice, speed })).id);
    reloadMedia();
    const d = latest.current;
    const at = Math.round(time * 1000) / 1000;
    const free = d.tracks.find((t) => t.kind === 'audio' && !t.clips.some((c) => clipEnd(c) > at && c.start < at + task.result.seconds));
    const clip = { id: uid(), type: 'audio' as const, mediaId: task.result.mediaId, start: at, in: 0, out: task.result.seconds, volume: 1, fadeIn: 0, fadeOut: 0 };
    if (free) commit({ ...d, tracks: d.tracks.map((t) => (t === free ? { ...t, clips: [...t.clips, clip] } : t)) });
    else addTrack('audio', [clip]);
    return `Voiceover added at ${at.toFixed(1)} s (${task.result.seconds} s) and saved to the Media Library. Lower the music volume under it if needed.`;
  });

  const sfx = () => {
    const lib = media.filter((m) => m.purpose === 'sound_effect' && m.status === 'ready').map((m) => ({ id: m.id, title: m.title, duration: m.duration }));
    const clips = suggestSfx(doc, lib).map((c) => ({ ...c, id: uid() }));
    if (!clips.length) { setMsg(lib.length ? 'No matching cuts or animated text, or no sound effect titled like “whoosh” or “pop”.' : 'Upload sound effects (your own, licensed or royalty-free) in the Media Library first, with titles such as “Whoosh” or “Pop”.'); return; }
    addTrack('audio', clips);
    setMsg(`Added ${clips.length} sound effects on a new audio track: swooshes on cuts and transitions, pops on animated text.`);
  };

  if (!speech) return null;
  return (
    <div className="ve-insp audio-tools">
      <h3>Voice, subtitles & sound</h3>
      {(busy || msg) && <p className="small tool-status" role="status">{busy ?? msg}</p>}

      <h4>Voiceover</h4>
      {!speech.voiceover ? <p className="muted small">Voice models are not installed on the server (<code>npm run models:audio</code>).</p> : <>
        <label>Script<textarea rows={4} maxLength={2000} value={script} onChange={(e) => setScript(e.target.value)} placeholder="Words to speak. About 2.5 words per second." /></label>
        <div className="grid-2c">
          <label>Voice<select value={voice} onChange={(e) => setVoice(e.target.value)}>{VOICES.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}</select></label>
          <label>Speed<select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>{[0.8, 0.9, 1, 1.1, 1.2].map((s) => <option key={s} value={s}>{s}×</option>)}</select></label>
        </div>
        <div className="row">
          <button className="btn primary" disabled={!!busy || !script.trim()} onClick={voiceover}>Generate voice</button>
          {speech.aiScript && <button className="btn" disabled={!!busy} onClick={writeScript} title="Uses Claude; costs a few cents">Write script with AI</button>}
        </div>
        <p className="muted small">Free and local (Kokoro, Apache-2.0). Placed at the playhead.</p>
      </>}

      <h4>Subtitles</h4>
      {!speech.subtitles ? <p className="muted small">Speech recognition models are not installed on the server (<code>npm run models:audio</code>).</p> : <>
        <label>Spoken language<select value={lang} onChange={(e) => setLang(e.target.value)}>{Object.entries(speech.languages).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        <button className="btn" disabled={!!busy} onClick={subtitles}>Generate subtitles</button>
        <p className="muted small">Transcribes speech in the clips and voiceovers on the timeline (free, local Whisper) and adds editable captions.</p>
      </>}

      <h4>Sound effects</h4>
      <button className="btn" disabled={!!busy} onClick={sfx}>Suggest sound effects</button>
    </div>
  );
}
