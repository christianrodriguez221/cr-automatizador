import { analyze, Engine, extOf, loadWasm } from './engine.js';
import { emptyState, loadState, saveState, uploadFile } from './api.js';
import { IceStream, type IceState } from './icecast.js';
import type { AppState, RadioEvent, Track } from './types.js';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const notify = (text: string) => { $('notice').textContent = text; };

let state: AppState = emptyState();
const byId = (id: string) => state.tracks.find((t) => t.id === id);

const engine = new Engine({
  peek: () => byId(state.queue[0] ?? ''),
  started: (t) => { if (state.queue[0] === t.id) state.queue.shift(); ice.sendMeta(t.title); persist(); render(); },
  idle: () => render(),
  failed: (t, e) => {
    state.queue = state.queue.filter((id) => id !== t.id);
    notify(`No se pudo reproducir «${t.title}»: ${msg(e)}`);
    persist(); render();
  },
});

/** Solo se guardan las pistas que el servidor ya almacenó. */
function persist(): void {
  const tracks = state.tracks.filter((t) => t.url);
  const ids = new Set(tracks.map((t) => t.id));
  saveState(
    { tracks, queue: state.queue.filter((i) => ids.has(i)), events: state.events.filter((e) => ids.has(e.trackId)) },
    () => notify('Sin conexión con el servidor: los cambios no se guardarán.'),
  );
}

function playNow(t: Track, xf = engine.crossfade): void {
  engine.unlock();
  engine.start(t, xf).catch((e) => notify(`No se pudo reproducir «${t.title}»: ${msg(e)}`));
}

// ---------- Subir archivos ----------
const ready = loadWasm();

async function addFiles(files: File[]): Promise<void> {
  const audio = files.filter((f) => f.type.startsWith('audio/') || /\.(mp3|ogg|oga|flac|wav|m4a|aac)$/i.test(f.name));
  if (!audio.length) { notify('Selecciona archivos de audio (MP3, OGG, FLAC, WAV, M4A o AAC).'); return; }
  try { await ready; } catch { notify('No se pudo cargar el motor de audio. Ejecuta npm run build.'); return; }

  let added = 0, failed = 0;
  for (const [i, f] of audio.entries()) {
    notify(`Analizando ${i + 1} de ${audio.length}: ${f.name}`);
    try {
      const ext = extOf(f.name);
      const a = analyze(new Uint8Array(await f.arrayBuffer()), ext);
      const t: Track = { id: crypto.randomUUID(), title: f.name.replace(/\.[^.]+$/, ''), ext, ...a };
      engine.files.set(t.id, f);
      state.tracks.push(t);
      added++;
      render();
      uploadFile(f)
        .then((url) => { t.url = url; persist(); render(); })
        .catch(() => notify('No se pudo guardar en el servidor: la pista sonará, pero se perderá al recargar.'));
    } catch (e) {
      failed++;
      notify(`«${f.name}» no se pudo analizar: ${msg(e)}`);
    }
  }
  if (!failed) notify(added === 1 ? '1 archivo agregado.' : `${added} archivos agregados.`);
}

$('upload-btn').addEventListener('click', () => { engine.unlock(); $<HTMLInputElement>('file-input').click(); });
$<HTMLInputElement>('file-input').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  void addFiles(Array.from(input.files ?? []));
  input.value = '';
});
const panel = $('library-panel');
panel.addEventListener('dragover', (e) => { e.preventDefault(); panel.classList.add('drag'); });
panel.addEventListener('dragleave', () => panel.classList.remove('drag'));
panel.addEventListener('drop', (e) => {
  e.preventDefault(); panel.classList.remove('drag');
  void addFiles(Array.from(e.dataTransfer?.files ?? []));
});
document.addEventListener('pointerdown', () => engine.unlock());

// ---------- Render ----------
function wavePath(w: number[]): string {
  let d = '';
  for (let i = 0; i < 80; i++) {
    const h = Math.max(0.6, (w[Math.floor((i * w.length) / 80)] ?? 0) * 11);
    d += `M${i + 0.5} ${12 - h}V${12 + h}`;
  }
  return d;
}

function render(): void {
  $('library').innerHTML = state.tracks.length
    ? state.tracks.map((t) => `<li class="track" data-id="${t.id}">
        <svg class="wave" viewBox="0 0 80 24" aria-hidden="true"><path d="${wavePath(t.waveform)}"/></svg>
        <div class="meta"><strong>${esc(t.title)}</strong>
          <span>${fmt(t.duration)}, mezcla en ${fmt(t.mix)}${t.url ? '' : ', sin guardar'}</span></div>
        <button data-act="queue" type="button">A la cola</button>
        <button data-act="play" type="button">Al aire</button></li>`).join('')
    : '<li class="empty">Aún no hay música. Pulsa «Subir archivos» o arrastra audios aquí.</li>';

  $('queue').innerHTML = state.queue.length
    ? state.queue.map((id, i) => `<li data-i="${i}"><span class="queue-t">${esc(byId(id)?.title ?? '')}</span>
        <button data-act="up" type="button">Subir</button><button data-act="remove" type="button">Quitar</button></li>`).join('')
    : '<li class="empty">La cola está vacía. Agrega pistas desde la biblioteca.</li>';

  $('events').innerHTML = state.events.length
    ? state.events.map((ev) => `<li data-id="${ev.id}"><span class="ev-time">${ev.time}</span>
        <span class="queue-t">${ev.mode === 'now' ? 'Al aire: ' : 'Siguiente: '}${esc(byId(ev.trackId)?.title ?? 'pista no disponible')}</span>
        <button data-act="del-ev" type="button">Quitar</button></li>`).join('')
    : '<li class="empty">Sin eventos. Programa una pista para una hora fija.</li>';

  const sel = $<HTMLSelectElement>('ev-track'), prev = sel.value;
  sel.innerHTML = state.tracks.map((t) => `<option value="${t.id}">${esc(t.title)}</option>`).join('');
  if (prev) sel.value = prev;
}

// ---------- Acciones ----------
$('library').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button'), li = (e.target as HTMLElement).closest('li');
  const t = li?.dataset.id ? byId(li.dataset.id) : undefined;
  if (!b || !t) return;
  if (b.dataset.act === 'queue') { state.queue.push(t.id); persist(); render(); }
  if (b.dataset.act === 'play') playNow(t);
});

$('queue').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button'), li = (e.target as HTMLElement).closest('li');
  if (!b || !li?.dataset.i) return;
  const i = Number(li.dataset.i);
  if (b.dataset.act === 'remove') state.queue.splice(i, 1);
  if (b.dataset.act === 'up' && i > 0) [state.queue[i - 1], state.queue[i]] = [state.queue[i], state.queue[i - 1]];
  persist(); render();
});

$('events').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button'), li = (e.target as HTMLElement).closest('li');
  if (b?.dataset.act !== 'del-ev' || !li) return;
  state.events = state.events.filter((ev) => ev.id !== li.dataset.id);
  persist(); render();
});

$('event-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const time = $<HTMLInputElement>('ev-time').value, trackId = $<HTMLSelectElement>('ev-track').value;
  if (!time || !byId(trackId)) { notify('Sube una pista y elige la hora del evento.'); return; }
  const ev: RadioEvent = { id: crypto.randomUUID(), time, trackId, mode: $<HTMLSelectElement>('ev-mode').value as RadioEvent['mode'] };
  state.events.push(ev);
  state.events.sort((a, b) => a.time.localeCompare(b.time));
  persist(); render();
});

$('btn-play').addEventListener('click', () => {
  if (engine.now) return;
  const t = byId(state.queue[0] ?? '') ?? state.tracks[0];
  if (t) playNow(t); else notify('Sube música para empezar a emitir.');
});
$('btn-skip').addEventListener('click', () => {
  const next = byId(state.queue[0] ?? '');
  if (next) playNow(next, 1.5); else notify('No hay otra pista en la cola.');
});
$('btn-stop').addEventListener('click', () => engine.stop());
$<HTMLInputElement>('auto').addEventListener('change', (e) => { engine.auto = (e.target as HTMLInputElement).checked; });
$<HTMLInputElement>('xf').addEventListener('input', (e) => {
  engine.crossfade = Number((e.target as HTMLInputElement).value);
  $('xf-val').textContent = String(engine.crossfade);
});
$<HTMLInputElement>('vol').addEventListener('input', (e) => engine.setVolume(Number((e.target as HTMLInputElement).value)));

// ---------- Reloj y programador de eventos ----------
window.setInterval(() => {
  const d = new Date(), hhmm = d.toTimeString().slice(0, 5), key = d.toDateString() + hhmm;
  $('clock').textContent = d.toTimeString().slice(0, 8);
  for (const ev of state.events) {
    if (ev.time !== hhmm || ev.lastRun === key) continue;
    ev.lastRun = key;
    const t = byId(ev.trackId);
    if (!t) continue;
    if (ev.mode === 'now') playNow(t); else state.queue.unshift(t.id);
    notify(`Evento de las ${ev.time}: ${t.title}`);
    persist(); render();
  }
}, 1000);

// ---------- Medidor y progreso ----------
let vu = 0;
function frame(): void {
  const n = engine.now, next = byId(state.queue[0] ?? '');
  $('now-title').textContent = n ? n.track.title : 'Sin emisión';
  $('now-time').textContent = n ? `${fmt(n.pos)} de ${fmt(n.track.duration)}` : '\u00a0';
  $('now-bar').style.setProperty('--p', String(n ? Math.min(1, n.pos / n.track.duration) : 0));
  $('now-bar').style.setProperty('--m', String(n ? n.track.mix / n.track.duration : 1));
  vu = Math.max(Math.min(1, Math.sqrt(engine.level() * 2.5)), vu - 0.02);
  $('vu').style.setProperty('--lvl', vu.toFixed(3));
  $('on-air').classList.toggle('live', !!n);
  $('next-title').textContent = next ? next.title : 'Cola vacía';
  requestAnimationFrame(frame);
}

// ---------- Transmisión Icecast ----------
let iceOn = false;
const ice = new IceStream(
  () => engine.captureStream(),
  (s: IceState, detail: string) => {
    iceOn = s !== 'off' && s !== 'error';
    const el = $('ice-status');
    el.dataset.state = s;
    el.textContent = detail;
    $('ice-btn').textContent = iceOn ? 'Desconectar' : 'Conectar';
  },
);
const val = (id: string) => $<HTMLInputElement>(id).value;
try {
  const saved = JSON.parse(localStorage.getItem('cr-ice') ?? 'null') as Record<string, string | number> | null;
  if (saved) for (const k of ['host', 'port', 'mount', 'user']) $<HTMLInputElement>(`ice-${k}`).value = String(saved[k] ?? '');
} catch { /* sin almacenamiento local */ }

$('ice-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (iceOn) { ice.stop(); return; }
  engine.unlock();
  const cfg = { host: val('ice-host').trim(), port: Number(val('ice-port')), mount: val('ice-mount').trim(),
    user: val('ice-user').trim(), password: val('ice-pass'), name: 'CR Automatizador' };
  try { // la contraseña no se guarda
    localStorage.setItem('cr-ice', JSON.stringify({ host: cfg.host, port: cfg.port, mount: cfg.mount, user: cfg.user }));
  } catch { /* sin almacenamiento local */ }
  ice.start(cfg);
});

// ---------- Arranque ----------
(async () => {
  const saved = await loadState();
  if (saved) {
    state = saved;
    const ids = new Set(state.tracks.map((t) => t.id));
    state.queue = state.queue.filter((id) => ids.has(id));
  } else {
    notify('Servidor no disponible: puedes probar la app, pero la biblioteca no se guardará.');
  }
  render();
  frame();
})();
