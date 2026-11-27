import type { AppState } from './types.js';

export const emptyState = (): AppState => ({ tracks: [], queue: [], events: [] });

export async function loadState(): Promise<AppState | null> {
  try {
    const r = await fetch('/api/state');
    if (!r.ok) return null;
    return { ...emptyState(), ...(await r.json()) };
  } catch {
    return null;
  }
}

let timer: number | undefined;

/** Guarda el estado con un pequeño retraso para agrupar cambios seguidos. */
export function saveState(state: AppState, onFail: () => void): void {
  window.clearTimeout(timer);
  timer = window.setTimeout(async () => {
    try {
      const r = await fetch('/api/state', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state),
      });
      if (!r.ok) throw new Error(String(r.status));
    } catch {
      onFail();
    }
  }, 400);
}

export async function uploadFile(file: File): Promise<string> {
  const r = await fetch('/api/upload?name=' + encodeURIComponent(file.name), { method: 'POST', body: file });
  if (!r.ok) throw new Error(await r.text());
  return ((await r.json()) as { url: string }).url;
}
