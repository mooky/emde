// Bridge to the native Rust shell (wry IPC).
let nid = 1;
const pending = new Map();
const handlers = [];

window.__host = {
  resolve(id, result) {
    const p = pending.get(id);
    pending.delete(id);
    if (p) p(result);
  },
  recv(msg) {
    for (const h of handlers) h(msg);
  },
};

export function call(cmd, args = {}) {
  return new Promise((res) => {
    const id = nid++;
    pending.set(id, res);
    window.ipc.postMessage(JSON.stringify({ id, cmd, ...args }));
  });
}
export function send(cmd, args = {}) {
  window.ipc.postMessage(JSON.stringify({ cmd, ...args }));
}
export function onHost(h) {
  handlers.push(h);
}
