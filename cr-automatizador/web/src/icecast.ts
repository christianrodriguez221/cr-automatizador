export type IceState = 'off' | 'connecting' | 'live' | 'retry' | 'error';

export interface IceSettings {
  host: string;
  port: number;
  mount: string;
  user: string;
  password: string;
  name: string;
}

/**
 * Transmisión a Icecast: codifica el programa en Opus con MediaRecorder y lo envía al servidor
 * Rust por WebSocket. Si cualquiera de los dos enlaces (navegador-servidor o servidor-Icecast)
 * se cae, se reconecta solo; tras cada reconexión se reinicia el codificador para que Icecast
 * reciba un stream completo desde su cabecera.
 */
export class IceStream {
  private ws: WebSocket | null = null;
  private rec: MediaRecorder | null = null;
  private cfg: IceSettings | null = null;
  private mime = '';
  private wanted = false;
  private retry = 0;
  private timer: number | undefined;
  private first = false;
  private title = '';
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private stream: () => MediaStream,
    private onStatus: (s: IceState, detail: string) => void,
  ) {}

  start(cfg: IceSettings): void {
    const mime = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus'].find(
      (m) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m),
    );
    if (!mime) {
      this.onStatus('error', 'Este navegador no puede codificar Opus. Usa Chrome, Edge o Firefox.');
      return;
    }
    this.mime = mime;
    this.cfg = cfg;
    this.wanted = true;
    this.retry = 0;
    this.open();
  }

  stop(): void {
    this.wanted = false;
    window.clearTimeout(this.timer);
    this.stopRecorder();
    this.ws?.close();
    this.ws = null;
    this.onStatus('off', 'Desconectado');
  }

  sendMeta(title: string): void {
    this.title = title;
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'meta', title }));
  }

  private open(): void {
    this.onStatus('connecting', 'Conectando');
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/stream/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      ws.send(JSON.stringify({ ...this.cfg, contentType: this.mime.split(';')[0] }));
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;
      const m = JSON.parse(e.data) as { type: string; state?: IceState; detail?: string };
      if (m.type === 'need_header') {
        this.restartRecorder();
      } else if (m.type === 'status' && m.state) {
        if (m.state === 'error') this.wanted = false; // error definitivo: no se reintenta
        if (m.state === 'live' && this.title) this.sendMeta(this.title);
        this.onStatus(m.state, m.detail ?? '');
      }
    };
    ws.onclose = () => {
      this.stopRecorder();
      if (this.ws === ws) this.ws = null;
      if (!this.wanted) return;
      const wait = Math.min(30, 2 ** this.retry++); // 1, 2, 4... hasta 30 s
      this.onStatus('retry', `Se perdió la conexión con el servidor. Reintentando en ${wait} s`);
      this.timer = window.setTimeout(() => this.open(), wait * 1000);
    };
  }

  private restartRecorder(): void {
    this.stopRecorder();
    const rec = new MediaRecorder(this.stream(), { mimeType: this.mime, audioBitsPerSecond: 128_000 });
    this.first = true;
    rec.ondataavailable = (e) => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN || !e.data.size) return;
      if (ws.bufferedAmount > 1_000_000) { ws.close(); return; } // red atascada: reconectar con cabecera nueva
      const head = this.first ? 1 : 0; // 1 = este trozo contiene la cabecera del stream
      this.first = false;
      this.chain = this.chain.then(async () => {
        const body = new Uint8Array(await e.data.arrayBuffer());
        const out = new Uint8Array(body.length + 1);
        out[0] = head;
        out.set(body, 1);
        if (ws.readyState === WebSocket.OPEN) ws.send(out);
      });
    };
    rec.start(250);
    this.rec = rec;
  }

  private stopRecorder(): void {
    if (!this.rec) return;
    this.rec.ondataavailable = null;
    if (this.rec.state !== 'inactive') this.rec.stop();
    this.rec = null;
  }
}
