// Minimal CDP client (Node >= 22 built-in WebSocket) for driving the WebView2 surface in tests.
export async function connect(port = 9333, tries = 60) {
  let list;
  for (let i = 0; i < tries; i++) {
    try {
      list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((t) => t.type === 'page' && t.url.includes('emde.localhost'));
      if (page) return open(page.webSocketDebuggerUrl);
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('no CDP page');
}
function open(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pend = new Map();
    const events = [];
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && pend.has(d.id)) {
        const { res, rej } = pend.get(d.id);
        pend.delete(d.id);
        d.error ? rej(new Error(JSON.stringify(d.error))) : res(d.result);
      } else if (d.method) events.push(d);
    };
    ws.onopen = () =>
      resolve({
        events,
        send: (method, params = {}) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); }),
        eval: async function (expr) {
          const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
          if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
          return r.result.value;
        },
        shot: async function (file) {
          const r = await this.send('Page.captureScreenshot', { format: 'png' });
          (await import('node:fs')).writeFileSync(file, Buffer.from(r.data, 'base64'));
        },
        close: () => ws.close(),
      });
    ws.onerror = reject;
  });
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
