//! Motor de audio de CR Automatizador (Rust -> WebAssembly).
//! Decodifica con symphonia y analiza cada pista: duración, silencios,
//! punto de mezcla, ganancia de normalización y forma de onda.
use symphonia::core::{
    audio::SampleBuffer, codecs::DecoderOptions, errors::Error, formats::FormatOptions,
    io::MediaSourceStream, meta::MetadataOptions, probe::Hint,
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(start)]
pub fn main_start() {
    console_error_panic_hook::set_once();
}

struct Raw {
    samples: Vec<f32>, // intercaladas
    rate: u32,
    channels: usize,
}

fn decode(bytes: &[u8], ext: &str) -> Result<Raw, String> {
    let mss = MediaSourceStream::new(Box::new(std::io::Cursor::new(bytes.to_vec())), Default::default());
    let mut hint = Hint::new();
    if !ext.is_empty() {
        hint.with_extension(ext);
    }
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| format!("formato no reconocido: {e}"))?;
    let mut format = probed.format;
    let track = format.default_track().ok_or("el archivo no tiene pista de audio")?;
    let id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("códec no soportado: {e}"))?;

    let (mut samples, mut rate, mut channels) = (Vec::new(), 0u32, 1usize);
    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(Error::IoError(_)) | Err(Error::ResetRequired) => break, // fin del archivo
            Err(e) => return Err(e.to_string()),
        };
        if packet.track_id() != id {
            continue;
        }
        match decoder.decode(&packet) {
            Ok(buf) => {
                let spec = *buf.spec();
                rate = spec.rate;
                channels = spec.channels.count().max(1);
                let mut sb = SampleBuffer::<f32>::new(buf.capacity() as u64, spec);
                sb.copy_interleaved_ref(buf);
                samples.extend_from_slice(sb.samples());
            }
            Err(Error::DecodeError(_)) => continue, // paquete corrupto: se omite
            Err(e) => return Err(e.to_string()),
        }
    }
    if samples.is_empty() || rate == 0 {
        return Err("no se pudo decodificar audio".into());
    }
    Ok(Raw { samples, rate, channels })
}

fn db(x: f32) -> f32 {
    20.0 * x.max(1e-9).log10()
}

const WIN_S: f64 = 0.05; // ventana de análisis: 50 ms

fn analyze(raw: &Raw) -> Analysis {
    let m: Vec<f32> = raw
        .samples
        .chunks(raw.channels)
        .map(|f| f.iter().sum::<f32>() / raw.channels as f32)
        .collect();
    let rate = raw.rate as f64;
    let duration = m.len() as f64 / rate;
    let win = ((rate * WIN_S) as usize).max(1);
    let levels: Vec<f32> = m
        .chunks(win)
        .map(|w| db((w.iter().map(|s| s * s).sum::<f32>() / w.len() as f32).sqrt()))
        .collect();
    let peak = m.iter().fold(0f32, |a, s| a.max(s.abs()));
    let t = |i: usize| i as f64 * WIN_S;

    // Inicio y fin reales: primera y última ventana por encima de -50 dBFS
    let audible: Vec<usize> = levels.iter().enumerate().filter(|(_, l)| **l > -50.0).map(|(i, _)| i).collect();
    let first = audible.first().copied().unwrap_or(0);
    let last = audible.last().copied().unwrap_or(levels.len() - 1);
    let start = t(first).min(duration);
    let end = t(last + 1).min(duration);

    // Punto de mezcla: último instante con nivel mayor a (nivel medio - 20 dB)
    let loudness = if audible.is_empty() {
        -50.0
    } else {
        audible.iter().map(|&i| levels[i]).sum::<f32>() / audible.len() as f32
    };
    let mix_idx = (first..=last).rev().find(|&i| levels[i] > loudness - 20.0).unwrap_or(last);
    let mix = t(mix_idx + 1).clamp(start, end);

    // Ganancia hacia -18 dBFS, limitada a ±12 dB y sin pasar de -0.5 dBFS de pico
    let mut gain_db = (-18.0 - loudness).clamp(-12.0, 12.0);
    if peak > 1e-6 {
        gain_db = gain_db.min(-0.5 - db(peak));
    }

    // Forma de onda normalizada (160 barras)
    let n = 160;
    let per = (m.len() / n).max(1);
    let waveform = (0..n)
        .map(|i| {
            let a = (i * per).min(m.len());
            let b = ((i + 1) * per).min(m.len());
            m[a..b].iter().fold(0f32, |x, s| x.max(s.abs())) / peak.max(1e-6)
        })
        .collect();

    Analysis { duration, start, end, mix, gain: 10f32.powf(gain_db / 20.0), peak, loudness_db: loudness, waveform }
}

#[wasm_bindgen(getter_with_clone)]
pub struct Analysis {
    pub duration: f64,
    pub start: f64,
    pub end: f64,
    pub mix: f64,
    pub gain: f32,
    pub peak: f32,
    pub loudness_db: f32,
    pub waveform: Vec<f32>,
}

/// Audio decodificado, listo para convertirse en AudioBuffer en JavaScript.
#[wasm_bindgen]
pub struct Pcm {
    samples: Vec<f32>,
    rate: u32,
    channels: u32,
}

#[wasm_bindgen]
impl Pcm {
    #[wasm_bindgen(getter)]
    pub fn samples(&self) -> Vec<f32> {
        self.samples.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn sample_rate(&self) -> u32 {
        self.rate
    }
    #[wasm_bindgen(getter)]
    pub fn channels(&self) -> u32 {
        self.channels
    }
}

#[wasm_bindgen]
pub fn analyze_file(bytes: &[u8], ext: &str) -> Result<Analysis, JsValue> {
    decode(bytes, ext).map(|r| analyze(&r)).map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn decode_file(bytes: &[u8], ext: &str) -> Result<Pcm, JsValue> {
    decode(bytes, ext)
        .map(|r| Pcm { samples: r.samples, rate: r.rate, channels: r.channels as u32 })
        .map_err(|e| JsValue::from_str(&e))
}
