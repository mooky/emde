import { connect, sleep } from './cdp.mjs';
const c = await connect(); await sleep(1500);
const f = (fn) => c.eval('(' + fn.toString() + ')()');
console.log(await f(() => JSON.stringify({
  tabs: __mdit.S.tabs.map((t) => [t.path ? t.path.slice(-12) : null, t.dirty, t.state.doc.toString().slice(0, 25)]),
  active: __mdit.S.tabs.indexOf(__mdit.S.active), sidebar: __mdit.S.sidebar, folder: __mdit.S.folder })));
c.close();
