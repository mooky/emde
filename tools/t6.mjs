import { connect, sleep } from './cdp.mjs';
const c = await connect(); await sleep(1500);
const f = (fn) => c.eval('(' + fn.toString() + ')()');
console.log(await f(() => JSON.stringify({
  tabs: __emde.S.tabs.map((t) => [t.path ? t.path.slice(-12) : null, t.dirty, t.state.doc.toString().slice(0, 25)]),
  active: __emde.S.tabs.indexOf(__emde.S.active), sidebar: __emde.S.sidebar, folder: __emde.S.folder })));
c.close();
