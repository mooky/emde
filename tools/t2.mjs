import { connect, sleep } from './cdp.mjs';
const c = await connect(); await sleep(2500);
await c.eval(`(()=>{const v=__emde.view; v.dispatch({selection:{anchor:v.state.doc.length}}); v.scrollDOM.scrollTop=0;})()`);
await sleep(300); await c.shot('s_a.png');
for (const [i,y] of [[1,700],[2,1500]]) { await c.eval(`__emde.view.scrollDOM.scrollTop=${y}`); await sleep(500); await c.shot('s_'+i+'.png'); }
c.close();
