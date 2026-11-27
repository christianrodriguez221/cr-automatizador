//! Servidor de CR Automatizador: sirve la web, guarda el estado (biblioteca,
//! cola, eventos) y almacena los audios subidos. Ejecutar desde la raíz del proyecto.
mod icecast;

use std::{
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Query},
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tower_http::services::ServeDir;

/// Carpeta de datos (estado y audios). Se puede cambiar con CR_DATA_DIR.
fn data() -> String {
    std::env::var("CR_DATA_DIR").unwrap_or_else(|_| "data".into())
}

/// Carpeta de la web. Se puede cambiar con CR_WEB_DIR.
fn web_dir() -> String {
    std::env::var("CR_WEB_DIR").unwrap_or_else(|_| "web".into())
}
const AUDIO_EXT: [&str; 8] = ["mp3", "ogg", "oga", "flac", "wav", "m4a", "aac", "mp4"];
static COUNTER: AtomicU64 = AtomicU64::new(0);

type ApiError = (StatusCode, String);

fn internal(e: std::io::Error) -> ApiError {
    (StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
}

fn empty_state() -> Value {
    json!({ "tracks": [], "queue": [], "events": [] })
}

async fn get_state() -> Json<Value> {
    let path = format!("{}/state.json", data());
    let value = match tokio::fs::read_to_string(&path).await {
        Ok(s) => serde_json::from_str(&s).unwrap_or_else(|_| empty_state()),
        Err(_) => empty_state(),
    };
    Json(value)
}

async fn put_state(Json(v): Json<Value>) -> Result<StatusCode, ApiError> {
    let tmp = format!("{}/state.json.tmp", data());
    let body = serde_json::to_vec_pretty(&v).map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?;
    tokio::fs::write(&tmp, body).await.map_err(internal)?;
    tokio::fs::rename(&tmp, format!("{}/state.json", data())).await.map_err(internal)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct UploadQuery {
    name: String,
}

#[derive(Serialize)]
struct Uploaded {
    url: String,
}

async fn upload(Query(q): Query<UploadQuery>, body: Bytes) -> Result<Json<Uploaded>, ApiError> {
    if body.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "archivo vacío".into()));
    }
    // Solo extensiones de audio: evita servir HTML u otros tipos desde /media
    let ext = q
        .name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .filter(|e| AUDIO_EXT.contains(&e.as_str()))
        .ok_or((StatusCode::UNSUPPORTED_MEDIA_TYPE, "formato de audio no permitido".to_string()))?;

    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let file = format!("{:x}{:x}.{}", nanos, COUNTER.fetch_add(1, Ordering::Relaxed), ext);
    let path = PathBuf::from(data()).join("media").join(&file);
    tokio::fs::write(path, &body).await.map_err(internal)?;
    Ok(Json(Uploaded { url: format!("/media/{}", file) }))
}

#[tokio::main]
async fn main() {
    tokio::fs::create_dir_all(format!("{}/media", data())).await.expect("no se pudo crear data/media");

    let app = Router::new()
        .route("/api/health", get(|| async { Json(json!({ "ok": true, "name": "CR Automatizador" })) }))
        .route("/api/state", get(get_state).put(put_state))
        .route("/api/upload", post(upload))
        .route("/api/stream/ws", get(icecast::ws_handler))
        .nest_service("/media", ServeDir::new(format!("{}/media", data())))
        .fallback_service(ServeDir::new(web_dir()))
        .layer(DefaultBodyLimit::max(512 * 1024 * 1024));

    let port = std::env::var("PORT").unwrap_or_else(|_| "8080".into());
    let addr = format!("127.0.0.1:{}", port);
    let listener = tokio::net::TcpListener::bind(&addr).await.expect("no se pudo abrir el puerto");
    println!("CR Automatizador en http://{}", addr);
    axum::serve(listener, app).await.expect("error del servidor");
}
