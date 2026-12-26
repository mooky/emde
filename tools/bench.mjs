// Usage: node tools/bench.mjs <exe> <md file> [runs]
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect, sleep } from './cdp.mjs';

const [exe, file, runsArg] = process.argv.slice(2);
const runs = +(runsArg || 5);
const out = [];
for (let i = 1; i <= runs; i++) {
  const data = path.join(os.tmpdir(), 'emde-bench-' + i);
  fs.rmSync(data, { recursive: true, force: true });
  const flag = path.join(os.tmpdir(), 'emde-ready-' + i + '.txt');
  fs.rmSync(flag, { force: true });
  const p = spawn(exe, [file], {
    env: { ...process.env, EMDE_DATA_DIR: data, EMDE_BENCH_OUT: flag, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9333' },
    stdio: 'ignore',
  });
  const t0 = Date.now();
  while (!fs.existsSync(flag) && Date.now() - t0 < 30000) await sleep(25);
  const ready = +fs.readFileSync(flag, 'utf8').split('=')[1];
  await sleep(4000);
  const ps = `$all=Get-CimInstance Win32_Process|select ProcessId,ParentProcessId;$ids=@(${p.pid});$g=$true;while($g){$g=$false;foreach($a in $all){if($ids -contains $a.ParentProcessId -and $ids -notcontains $a.ProcessId){$ids+=$a.ProcessId;$g=$true}}};$q=Get-Process -Id $ids -EA SilentlyContinue;"$($ids.Count) $([math]::Round(($q|Measure WorkingSet64 -Sum).Sum/1MB,1)) $([math]::Round(($q|Measure PrivateMemorySize64 -Sum).Sum/1MB,1))"`;
  const [procs, ws, priv] = execFileSync('pwsh', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim().split(' ');
  // typing latency: real key events through CDP into the focused editor
  const c = await connect();
  await c.eval(`__emde.view.focus(); __emde.view.dispatch({selection:{anchor:__emde.view.state.doc.length}})`);
  const lat = [];
  for (let k = 0; k < 300; k++) {
    const t = performance.now();
    await c.send('Input.dispatchKeyEvent', { type: 'char', text: 'a' });
    lat.push(performance.now() - t);
  }
  const n = await c.eval(`__emde.view.state.doc.length`);
  lat.sort((a, b) => a - b);
  const med = lat[150], p95 = lat[285];
  c.close();
  out.push({ run: i, readyMs: ready, procs: +procs, wsMB: +ws, privMB: +priv, typeMedMs: +med.toFixed(2), typeP95Ms: +p95.toFixed(2), docLen: n });
  try { execFileSync('taskkill', ['/F', '/T', '/PID', String(p.pid)], { stdio: 'ignore' }); } catch {}
  await sleep(1500);
}
console.table(out);
const avg = (k) => (out.reduce((s, r) => s + r[k], 0) / out.length).toFixed(1);
console.log('avg readyMs', avg('readyMs'), 'wsMB', avg('wsMB'), 'privMB', avg('privMB'), 'typeMed', avg('typeMedMs'), 'p95', avg('typeP95Ms'));
