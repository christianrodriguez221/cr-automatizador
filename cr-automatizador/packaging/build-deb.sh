#!/usr/bin/env bash
# Construye el paquete .deb para la arquitectura de esta máquina (amd64 o arm64).
# Uso (desde la raíz del proyecto): bash packaging/build-deb.sh [versión]
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="${1:-$(sed -n 's/^version = "\(.*\)"/\1/p' crates/cr-server/Cargo.toml | head -1)}"
ARCH="$(dpkg --print-architecture)"
PKG="cr-automatizador_${VERSION}_${ARCH}"
OUT="dist-deb/${PKG}"

[ -d node_modules ] || npm install
npm run build
cargo build -p cr-server --release

rm -rf "$OUT"
install -Dm755 target/release/cr-server "$OUT/usr/lib/cr-automatizador/cr-server"
install -Dm755 packaging/cr-automatizador.sh "$OUT/usr/bin/cr-automatizador"
install -Dm644 packaging/cr-automatizador.desktop "$OUT/usr/share/applications/cr-automatizador.desktop"
install -Dm644 packaging/cr-automatizador.svg "$OUT/usr/share/icons/hicolor/scalable/apps/cr-automatizador.svg"

WEB="$OUT/usr/share/cr-automatizador/web"
install -Dm644 web/index.html "$WEB/index.html"
install -Dm644 web/styles.css "$WEB/styles.css"
install -Dm644 web/manifest.webmanifest "$WEB/manifest.webmanifest"
install -Dm644 web/sw.js "$WEB/sw.js"
for f in web/icons/*; do install -Dm644 "$f" "$WEB/icons/$(basename "$f")"; done
for f in web/dist/*.js; do install -Dm644 "$f" "$WEB/dist/$(basename "$f")"; done
install -Dm644 web/pkg/cr_audio.js "$WEB/pkg/cr_audio.js"
install -Dm644 web/pkg/cr_audio_bg.wasm "$WEB/pkg/cr_audio_bg.wasm"

mkdir -p "$OUT/DEBIAN"
cat > "$OUT/DEBIAN/control" <<CONTROL
Package: cr-automatizador
Version: ${VERSION}
Section: sound
Priority: optional
Architecture: ${ARCH}
Depends: libc6, bash
Maintainer: christianrodriguez221 <christianrodriguez221@users.noreply.github.com>
Description: Automatizador de radio por internet
 Biblioteca de música, cola, mezcla automática con crossfade,
 eventos programados y transmisión a servidores Icecast.
CONTROL

chmod -R go-w "$OUT"
dpkg-deb --build --root-owner-group "$OUT" "dist-deb/${PKG}.deb"
echo "Paquete creado: dist-deb/${PKG}.deb"
