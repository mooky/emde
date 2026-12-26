import { connect, sleep } from './cdp.mjs';
const c = await connect();
await sleep(2500);
console.log(await c.eval(`JSON.stringify({tabs:__emde.S.tabs.map(t=>t.path), lines:__emde.view.state.doc.lines, imgs:document.querySelectorAll('.cm-img').length, tables:document.querySelectorAll('.cm-tblw').length, mmd:[...document.querySelectorAll('.cm-mmd')].map(e=>e.className+':'+e.textContent.slice(0,80)+':'+(e.querySelector('svg')?1:0))})`));
await c.shot(process.argv[2]||'shot1.png');
c.close();
