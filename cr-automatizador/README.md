# CR Automatizador

Automatizador de radio por internet: biblioteca de música, cola, mezcla automática
con crossfade entre dos platos (A/B), eventos programados por hora y medidor de nivel.

## Arquitectura

| Capa | Tecnología | Qué hace |
|------|------------|----------|
| Motor de audio | **Rust → WebAssembly** (`crates/cr-audio`, symphonia) | Decodifica MP3/OGG/FLAC/WAV/AAC y analiza: duración, silencios, punto de mezcla, ganancia y forma de onda |
| Frontend | **TypeScript** (`web/src`) compilado a **JavaScript** | Interfaz, cola, programador, reproducción con Web Audio |
| Backend | **Rust** (`crates/cr-server`, Axum) | Sirve la web, guarda biblioteca/cola/eventos y los audios subidos, y reenvía la emisión a Icecast |
| Herramientas | **JavaScript** (`scripts/build.mjs`) | Compila WASM y TypeScript con un comando |

## Requisitos

- Rust (https://rustup.rs) y `wasm-pack` (`cargo install wasm-pack`)
- Node.js 18 o superior

## Uso

```bash
npm install
npm run build      # compila Rust -> WASM y TypeScript -> JavaScript
npm start          # servidor en http://127.0.0.1:8080
```

Abre `http://127.0.0.1:8080`, pulsa **Subir archivos** (o arrastra audios a la biblioteca),
agrega pistas a la cola y pulsa **Reproducir**. Los audios y el estado se guardan en `data/`.

Los navegadores bloquean el audio hasta que haces clic en la página. Tras recargar,
haz un clic antes de que llegue la hora de un evento programado.

## Transmisión a Icecast

En el panel **Emisión**, completa servidor, puerto, punto de montaje, usuario y contraseña
de fuente, y pulsa **Conectar**. El navegador codifica el programa en Opus (WebM u Ogg) y el
servidor Rust lo envía a Icecast 2.4 o superior. Los oyentes se conectan al montaje de Icecast
como siempre.

Conexión reforzada:
- Si Icecast cae, rechaza o el montaje sigue ocupado, el servidor reintenta con espera creciente (1, 2, 4... hasta 30 s).
- Si se cae el enlace entre el navegador y el servidor, el navegador reconecta solo con la misma espera.
- Tras cada reconexión se reinicia el codificador, así Icecast siempre recibe un stream completo.
- Una conexión que no acepta datos durante 10 s se da por muerta y se reabre.
- Con usuario o contraseña incorrectos no se reintenta: se muestra el error.
- Cuando cambia la pista, se actualiza el título en Icecast.
- El volumen de escucha local no afecta a lo que sale al aire.

Notas: el montaje debe aceptar `audio/webm` o `audio/ogg`. La contraseña no se guarda en disco.
La conexión a Icecast es sin TLS. El servidor solo escucha en `127.0.0.1`: no lo expongas a
internet tal cual, porque abre conexiones a los servidores que se le indiquen.

## Instalar en Chromebook (.deb)

Requiere Linux activado en el Chromebook (Configuración > Desarrolladores > Entorno de desarrollo de Linux).

1. Descarga el `.deb` desde la página de Releases del repositorio. Comprueba tu arquitectura en la terminal de Linux con `dpkg --print-architecture` (`amd64` para Intel y AMD, `arm64` para ARM).
2. En la app Archivos, haz doble clic en el `.deb` y elige Instalar. O en la terminal: `sudo apt install ./cr-automatizador_VERSIÓN_ARQUITECTURA.deb`.
3. Abre **CR Automatizador** desde el lanzador de aplicaciones de Linux, o ejecuta `cr-automatizador`.
4. Para detener el servidor: `cr-automatizador --stop`. Para desinstalar: `sudo apt remove cr-automatizador`.

**Abrir como aplicación.** La primera vez, al abrirse en Chrome, pulsa el icono **Instalar** de la barra de direcciones (o el menú ⋮ > Transmitir, guardar y compartir > Instalar página como aplicación). Así CR Automatizador tiene su propia ventana e icono en el lanzador de ChromeOS. El servidor sigue arrancándose con el icono de Linux, que debe ejecutarse primero.

Los datos (biblioteca y audios) se guardan en `~/.local/share/cr-automatizador`.

Para construir el paquete tú mismo: `bash packaging/build-deb.sh`. Para publicar una versión: `git tag v0.1.0 && git push origin v0.1.0`; GitHub Actions compila amd64 y arm64 y los adjunta al Release.

## Fuera de esta primera versión

Cartwall (botonera de efectos), editor de puntos de mezcla por pista, Shoutcast,
TLS hacia Icecast, locuciones de hora y eliminar pistas de la biblioteca.

## Licencia

Este proyecto es original y no copia código de LF Automatizador (GPL-3.0). Si alguna vez
incorporas código de ese proyecto, tu trabajo derivado también deberá ser GPL-3.0.
