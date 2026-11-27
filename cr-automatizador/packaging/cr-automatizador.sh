#!/bin/bash
# Lanzador de CR Automatizador: arranca el servidor en segundo plano y abre el navegador.
# Uso: cr-automatizador          abre la aplicación
#      cr-automatizador --stop   detiene el servidor
PORT="${PORT:-8080}"
URL="http://localhost:$PORT"
BIN=/usr/lib/cr-automatizador/cr-server
export PORT
export CR_WEB_DIR=/usr/share/cr-automatizador/web
export CR_DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/cr-automatizador"
mkdir -p "$CR_DATA_DIR"

if [ "$1" = "--stop" ]; then
  pkill -f "$BIN" && echo "Servidor detenido." || echo "El servidor no estaba en marcha."
  exit 0
fi

open_browser() {
  if command -v garcon-url-handler >/dev/null 2>&1; then garcon-url-handler "$URL"
  else xdg-open "$URL"; fi >/dev/null 2>&1 &
}

# Si ya está en marcha, solo se abre el navegador
if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
  open_browser
  exit 0
fi

nohup "$BIN" >"$CR_DATA_DIR/server.log" 2>&1 &
# Espera hasta 10 s a que el servidor acepte conexiones antes de abrir el navegador
for _ in $(seq 1 50); do
  (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null && break
  sleep 0.2
done
open_browser
