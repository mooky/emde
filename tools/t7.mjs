import { connect, sleep } from './cdp.mjs';
const c = await connect();
await c.send('Runtime.enable'); await c.send('Page.enable');
await c.send('Page.reload'); await sleep(3000);
for (const e of c.events) if (e.method==='Runtime.exceptionThrown') console.log('EXC', JSON.stringify(e.params.exceptionDetails).slice(0,600));
c.close();
