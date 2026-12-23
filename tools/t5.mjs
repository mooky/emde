import { connect, sleep } from './cdp.mjs';
import path from 'node:path';
const c = await connect(); await sleep(800);
const p = path.join(process.cwd(), 'tools','sample','second.md');
await c.eval(`__mdit.openPath(${JSON.stringify(p)}).then(()=>1)`); await sleep(600);
console.log(await c.eval(`__mdit.S.tabs.length+' tabs; bar hidden='+document.getElementById('tabs').hidden`));
await c.shot('t_tabs.png');
// dirty untitled tab for recovery
await c.eval(`__mdit.newTab(); __mdit.view.dispatch({changes:{from:0,insert:'unsaved scratch text'}})`);
await sleep(2500);
console.log('session', await c.eval(`__mdit.sessionJson()`));
c.close();
