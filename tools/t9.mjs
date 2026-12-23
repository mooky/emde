import { connect, sleep } from './cdp.mjs';
const c = await connect(); await sleep(2500);
await c.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
await c.eval(`__mdit.view.scrollDOM.scrollTop=1100`); await sleep(1200);
await c.shot('t_dark.png');
console.log('mermaid dark theme svg:', await c.eval(`(document.querySelector('.cm-mmd svg')?.outerHTML||'').includes('#1f2020')||document.querySelector('.cm-mmd svg')?.outerHTML.slice(0,0)`));
c.close();
