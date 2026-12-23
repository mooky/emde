import { connect, sleep } from './cdp.mjs';
const c = await connect();
const f = (fn) => c.eval('(' + fn.toString() + ')()');
console.log(await f(() => new Promise((res) => {
  window.__host.resolve = (id, r) => res(JSON.stringify(r).slice(0, 300));
  window.ipc.postMessage(JSON.stringify({ id: 1, cmd: 'recovery_read', id2: 1 , }));
})));
console.log(await f(() => new Promise((res) => {
  window.__host.resolve = (id, r) => res(JSON.stringify(r).slice(0, 300));
  window.ipc.postMessage(JSON.stringify({ id: 2, cmd: 'recovery_read' }));
})));
c.close();
