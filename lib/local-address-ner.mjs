import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const python = fileURLToPath(new URL('../.work/ner/venv/' +
  (process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'), import.meta.url));
const script = fileURLToPath(new URL('../scripts/local-address-ner.py', import.meta.url));
let worker;

function unavailable() {
  return Object.assign(new Error('로컬 배송지 인식기를 사용할 수 없습니다. scripts/local-address-ner.py --prepare 준비 상태를 확인해 주세요.'),
    { code: 'address_ner_unavailable' });
}

function startWorker() {
  if (!existsSync(python) || !existsSync(script)) throw unavailable();
  const child = spawn(python, ['-I', '-B', '-X', 'utf8', '-u', script], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
      OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1', TOKENIZERS_PARALLELISM: 'false',
    },
  });
  // Only in-memory pipes carry text. Request timers keep Node alive while inference is in flight.
  child.unref();
  child.stdin.unref();
  child.stdout.unref();
  const pending = [];
  function stop() {
    if (worker?.stop === stop) worker = undefined;
    child.kill();
    for (const entry of pending.splice(0)) {
      clearTimeout(entry.timer);
      entry.reject(unavailable());
    }
  }
  child.once('error', stop);
  child.once('close', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  const lines = createInterface({ input: child.stdout });
  lines.on('error', stop);
  lines.on('line', line => {
    const entry = pending[0];
    if (!entry) return stop();
    try {
      let previous = 0;
      const spans = JSON.parse(line).map(([start, end]) => {
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
            start < previous || end <= start || end > entry.length) throw unavailable();
        previous = end;
        return { start, end };
      });
      pending.shift();
      clearTimeout(entry.timer);
      entry.resolve(spans);
    } catch {
      stop();
    }
  });
  function request(text) {
    return new Promise((resolve, reject) => {
      pending.push({ length: text.length, resolve, reject, timer: setTimeout(stop, 15000) });
      child.stdin.write(JSON.stringify(text) + '\n');
    });
  }
  return { request, stop };
}

export async function detectAddressSpans(text) {
  if (typeof text !== 'string' || !text.isWellFormed()) throw unavailable();
  if (!text.trim()) return [];
  worker ??= startWorker();
  return worker.request(text);
}

export function closeAddressNer() {
  worker?.stop();
}
