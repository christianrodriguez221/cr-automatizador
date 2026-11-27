export interface Track {
  id: string;
  title: string;
  ext: string;
  duration: number; // segundos
  start: number;    // primer audio audible
  end: number;      // último audio audible
  mix: number;      // punto donde entra la siguiente pista
  gain: number;     // ganancia lineal de normalización
  peak: number;
  waveform: number[];
  url?: string;     // presente cuando el servidor ya guardó el archivo
}

export interface RadioEvent {
  id: string;
  time: string; // "HH:MM"
  trackId: string;
  mode: 'next' | 'now';
  lastRun?: string;
}

export interface AppState {
  tracks: Track[];
  queue: string[]; // ids de pistas, en orden de salida
  events: RadioEvent[];
}
