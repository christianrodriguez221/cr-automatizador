// Compila el motor Rust a WebAssembly y el frontend TypeScript a JavaScript.
import { spawnSync } from 'node:child_process';

const run = (cmd, args, hint) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.error || r.status !== 0) {
    console.error(`\nError al ejecutar: ${cmd} ${args.join(' ')}\n${hint}`);
    process.exit(r.status ?? 1);
  }
};

run('rustup', ['target', 'add', 'wasm32-unknown-unknown'], 'Instala Rust desde https://rustup.rs');
run(
  'wasm-pack',
  ['build', 'crates/cr-audio', '--target', 'web', '--release', '--out-dir', '../../web/pkg'],
  'Instala wasm-pack con: cargo install wasm-pack',
);
run('npx', ['tsc', '-p', 'tsconfig.json'], 'Ejecuta primero: npm install');
console.log('\nListo. Inicia el servidor con: npm start');
