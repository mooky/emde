import { connect, sleep } from './cdp.mjs';
import fs from 'node:fs';
const c = await connect(); await sleep(1500);
const ev = (e) => c.eval(e);
const key = async (k, mods = 0, text) => { for (const type of ['keyDown','keyUp']) await c.send('Input.dispatchKeyEvent', { type: type==='keyDown'&&text?'keyDown':type, key: k, modifiers: mods, text: type==='keyDown'?text:undefined, windowsVirtualKeyCode: k.length===1?k.toUpperCase().charCodeAt(0):0, code: k.length===1?'Key'+k.toUpperCase():k }); };
// table shot
await ev(`__mdit.view.scrollDOM.scrollTop=420`); await sleep(400); await c.shot('t_table.png');
// typing
await ev(`__mdit.view.focus(); __mdit.view.dispatch({selection:{anchor:__mdit.view.state.doc.length}})`);
for (const ch of '\n# Typed **bold**') await c.send('Input.dispatchKeyEvent',{type:'char',text:ch});
await sleep(200);
console.log('doc tail:', JSON.stringify(await ev(`__mdit.view.state.doc.sliceString(__mdit.view.state.doc.length-20)`)), 'dirty', await ev(`__mdit.S.active.dirty`));
// Ctrl+Z
await key('z', 2); await sleep(100);
console.log('after undo tail:', JSON.stringify(await ev(`__mdit.view.state.doc.sliceString(__mdit.view.state.doc.length-20)`)));
// autosave -> file content
await sleep(2200);
const f = 'tools/sample/sample.md';
console.log('autosaved file tail:', JSON.stringify(fs.readFileSync(f,'utf8').slice(-30)), 'dirty', await ev(`__mdit.S.active.dirty`));
// source mode
await key('/', 2); await sleep(300); console.log('source', await ev(`__mdit.S.source+' '+document.querySelector('.cm-editor').className`)); await c.shot('t_source.png');
await key('/', 2); await sleep(200);
// find
await ev(`__mdit.view.focus()`); await key('f', 2); await sleep(300);
console.log('search panel', await ev(`!!document.querySelector('.cm-search')`)); await c.shot('t_find.png');
await key('Escape'); 
// sidebar outline
await ev(`__mdit.setSidebar(true,'outline')`); await sleep(500); await c.shot('t_outline.png');
await ev(`__mdit.setFolder(${JSON.stringify(process.cwd()+'\tools')})`); await sleep(800); await c.shot('t_files.png');
c.close();
