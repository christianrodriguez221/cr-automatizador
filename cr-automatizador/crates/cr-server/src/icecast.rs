//! Puente WebSocket -> Icecast con reconexión automática.
//!
//! El navegador envía audio Opus (WebM u Ogg) por WebSocket. Este módulo lo reenvía
//! a Icecast como cliente "source" (HTTP PUT) y se encarga de la conexión:
//! - reintenta con espera creciente (1, 2, 4... hasta 30 s) si Icecast cae o rechaza;
//! - detecta conexiones muertas (cierre remoto o escritura bloqueada más de 10 s);
//! - tras cada (re)conexión pide al navegador una cabecera de stream nueva, para que
//!   Icecast reciba siempre un flujo válido desde el principio;
//! - actualiza el título de la canción en curso (/admin/metadata).
use std::time::Duration;

use axum::{
    extract::ws::{Message, WebSocket, WebSocketUpgrade},
    response::Response,
};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{
        tcp::{OwnedReadHalf, OwnedWriteHalf},
        TcpStream,
    },
    time::{sleep_until, timeout, Instant},
};

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct IceConfig {
    host: String,
    port: u16,
    mount: String,
    user: String,
    password: String,
    content_type: String,
    name: String,
}

impl IceConfig {
    /// Rechaza valores con saltos de línea u otros caracteres que permitan inyectar cabeceras HTTP.
    fn validate(&self) -> Result<(), &'static str> {
        let only = |s: &str, extra: &str| s.chars().all(|c| c.is_ascii_alphanumeric() || extra.contains(c));
        if self.host.is_empty() || !only(&self.host, ".-") {
            return Err("servidor no válido");
        }
        if self.port == 0 {
            return Err("puerto no válido");
        }
        if !self.mount.starts_with('/') || self.mount.len() < 2 || !only(&self.mount, "/._-") {
            return Err("punto de montaje no válido");
        }
        if self.user.is_empty()
            || self.user.chars().any(|c| c.is_control() || c == ':')
            || self.password.chars().any(|c| c.is_control())
        {
            return Err("credenciales no válidas");
        }
        if !self.content_type.starts_with("audio/") || !only(&self.content_type, "/.-+") {
            return Err("tipo de audio no válido");
        }
        if self.name.len() > 100 || self.name.chars().any(|c| c.is_control()) {
            return Err("nombre no válido");
        }
        Ok(())
    }

    fn auth(&self) -> String {
        base64(format!("{}:{}", self.user, self.password).as_bytes())
    }
}

fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for c in data.chunks(3) {
        let n = ((c[0] as u32) << 16) | ((*c.get(1).unwrap_or(&0) as u32) << 8) | (*c.get(2).unwrap_or(&0) as u32);
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

fn pct(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{:02X}", b)
            }
        })
        .collect()
}

fn backoff(attempt: u32) -> Duration {
    Duration::from_secs((1u64 << attempt.saturating_sub(1).min(5)).min(30))
}

enum ConnErr {
    Retry(String), // se reintenta con espera creciente
    Fatal(String), // no tiene sentido reintentar (credenciales incorrectas)
}

type Halves = (OwnedReadHalf, OwnedWriteHalf);

async fn connect(c: &IceConfig) -> Result<Halves, ConnErr> {
    let mut s = timeout(Duration::from_secs(8), TcpStream::connect((c.host.as_str(), c.port)))
        .await
        .map_err(|_| ConnErr::Retry("tiempo de espera agotado".into()))?
        .map_err(|e| ConnErr::Retry(e.to_string()))?;
    let _ = s.set_nodelay(true);

    let req = format!(
        "PUT {} HTTP/1.1\r\nHost: {}:{}\r\nAuthorization: Basic {}\r\nUser-Agent: CR-Automatizador/0.1\r\n\
         Content-Type: {}\r\nIce-Name: {}\r\nIce-Public: 0\r\nExpect: 100-continue\r\n\r\n",
        c.mount, c.host, c.port, c.auth(), c.content_type, c.name
    );
    s.write_all(req.as_bytes()).await.map_err(|e| ConnErr::Retry(e.to_string()))?;

    let mut buf = [0u8; 512];
    let n = timeout(Duration::from_secs(8), s.read(&mut buf))
        .await
        .map_err(|_| ConnErr::Retry("Icecast no respondió".into()))?
        .map_err(|e| ConnErr::Retry(e.to_string()))?;
    let head = String::from_utf8_lossy(&buf[..n]).to_string();
    let code: u16 = head.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
    match code {
        100 | 200 => Ok(s.into_split()),
        401 => Err(ConnErr::Fatal("usuario o contraseña incorrectos".into())),
        403 => Err(ConnErr::Retry("el punto de montaje sigue ocupado".into())),
        c => Err(ConnErr::Retry(format!("Icecast respondió con el código {}", c))),
    }
}

async fn update_meta(c: IceConfig, title: String) {
    let req = format!(
        "GET /admin/metadata?mode=updinfo&mount={}&song={} HTTP/1.0\r\nHost: {}:{}\r\nAuthorization: Basic {}\r\n\
         User-Agent: CR-Automatizador/0.1\r\n\r\n",
        pct(&c.mount), pct(&title), c.host, c.port, c.auth()
    );
    let _ = timeout(Duration::from_secs(5), async {
        if let Ok(mut s) = TcpStream::connect((c.host.as_str(), c.port)).await {
            let _ = s.write_all(req.as_bytes()).await;
            let mut sink = Vec::new();
            let _ = s.read_to_end(&mut sink).await;
        }
    })
    .await;
}

async fn send_json(ws: &mut WebSocket, v: Value) -> bool {
    ws.send(Message::Text(v.to_string())).await.is_ok()
}

async fn status(ws: &mut WebSocket, state: &str, detail: &str) -> bool {
    send_json(ws, json!({ "type": "status", "state": state, "detail": detail })).await
}

/// Marca la conexión como perdida y programa el siguiente intento.
async fn lost(
    ws: &mut WebSocket,
    conn: &mut Option<Halves>,
    attempt: &mut u32,
    next_try: &mut Instant,
    reason: &str,
) -> bool {
    *conn = None;
    *attempt = 1;
    let wait = backoff(*attempt);
    *next_try = Instant::now() + wait;
    status(ws, "retry", &format!("{}. Reintentando en {} s", reason, wait.as_secs())).await
}

pub async fn ws_handler(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(session)
}

async fn session(mut ws: WebSocket) {
    let cfg: IceConfig = match ws.recv().await {
        Some(Ok(Message::Text(t))) => match serde_json::from_str(&t) {
            Ok(c) => c,
            Err(_) => {
                status(&mut ws, "error", "configuración no válida").await;
                return;
            }
        },
        _ => return,
    };
    if let Err(e) = cfg.validate() {
        status(&mut ws, "error", e).await;
        return;
    }

    let mut conn: Option<Halves> = None;
    let mut attempt: u32 = 0;
    let mut next_try = Instant::now();
    let mut wait_header = true; // descarta audio hasta recibir un trozo con cabecera

    loop {
        if conn.is_none() && Instant::now() >= next_try {
            if !status(&mut ws, "connecting", "Conectando con Icecast").await {
                return;
            }
            match connect(&cfg).await {
                Ok(h) => {
                    conn = Some(h);
                    attempt = 0;
                    wait_header = true;
                    if !send_json(&mut ws, json!({ "type": "need_header" })).await
                        || !status(&mut ws, "live", "En vivo").await
                    {
                        return;
                    }
                }
                Err(ConnErr::Fatal(e)) => {
                    status(&mut ws, "error", &e).await;
                    return;
                }
                Err(ConnErr::Retry(e)) => {
                    attempt += 1;
                    let wait = backoff(attempt);
                    next_try = Instant::now() + wait;
                    if !status(&mut ws, "retry", &format!("{}. Reintentando en {} s", e, wait.as_secs())).await {
                        return;
                    }
                }
            }
            continue;
        }

        let waiting = conn.is_none();
        let read = async {
            match conn.as_mut() {
                Some((rd, _)) => {
                    let mut b = [0u8; 256];
                    rd.read(&mut b).await
                }
                None => std::future::pending::<std::io::Result<usize>>().await,
            }
        };
        let wake = async {
            if waiting {
                sleep_until(next_try).await
            } else {
                std::future::pending::<()>().await
            }
        };

        tokio::select! {
            msg = ws.recv() => match msg {
                Some(Ok(Message::Binary(data))) => {
                    // Primer byte: 1 = el trozo empieza con la cabecera del stream, 0 = continuación
                    if data.len() < 2 { continue; }
                    let Some((_, wr)) = conn.as_mut() else { continue };
                    if wait_header {
                        if data[0] != 1 { continue; }
                        wait_header = false;
                    }
                    let ok = matches!(timeout(Duration::from_secs(10), wr.write_all(&data[1..])).await, Ok(Ok(())));
                    if !ok && !lost(&mut ws, &mut conn, &mut attempt, &mut next_try, "Se perdió la conexión con Icecast").await {
                        return;
                    }
                }
                Some(Ok(Message::Text(t))) => {
                    if let Ok(v) = serde_json::from_str::<Value>(&t) {
                        if v["type"] == "meta" {
                            if let Some(title) = v["title"].as_str() {
                                let title: String = title.chars().filter(|c| !c.is_control()).take(200).collect();
                                tokio::spawn(update_meta(cfg.clone(), title));
                            }
                        }
                    }
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return,
                _ => {}
            },
            r = read => {
                if matches!(r, Ok(0) | Err(_))
                    && !lost(&mut ws, &mut conn, &mut attempt, &mut next_try, "Icecast cerró la conexión").await
                {
                    return;
                }
            }
            _ = wake => {}
        }
    }
}
