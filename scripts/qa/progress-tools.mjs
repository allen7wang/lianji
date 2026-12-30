import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve, extname, join, sep } from 'node:path';

const root = resolve('dist');
const qa = resolve('.expo/qa');
const profile = join(qa, 'synthetic-profile-' + Date.now());
mkdirSync(profile, { recursive: true });
const pause = ms => new Promise(r => setTimeout(r, ms));
const types = { '.html':'text/html; charset=utf-8','.js':'text/javascript','.json':'application/json','.wasm':'application/wasm','.ttf':'font/ttf','.gif':'image/gif','.png':'image/png','.ico':'image/x-icon','.css':'text/css' };
const base = '/lianji-web/';
const server = createServer((req, res) => {
  try {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (!path.startsWith(base)) { res.writeHead(404); return res.end(); }
    let file = resolve(root, decodeURIComponent(path.slice(base.length)));
    if (file !== root && !file.startsWith(root + sep)) { res.writeHead(404); return res.end(); }
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, 'index.html');
    res.writeHead(200, {
      'Content-Type': types[extname(file)] || 'application/octet-stream',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'no-store',
    });
    res.end(readFileSync(file));
  } catch(e) { res.writeHead(500); res.end(String(e)); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = 'http://127.0.0.1:' + server.address().port + base;
let chromeLog = '';
const chrome = spawn('/usr/bin/google-chrome', [
  '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
  '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--disable-sync', '--disable-component-update', '--disable-features=OptimizationGuideModelDownloading',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', '--no-proxy-server',
  '--window-size=430,932', 'about:blank',
], { stdio: ['ignore','ignore','pipe'] });
chrome.stderr.on('data', b => { chromeLog += b.toString(); });
let socket;
const log = [];
const errors = [];
let id = 0;
const pending = new Map();
const until = async (fn, label, timeout = 18000) => {
  const end = Date.now() + timeout;
  let value;
  while (Date.now() < end) { value = await fn(); if (value) return value; await pause(150); }
  throw Error('Timed out: ' + label + ', last=' + JSON.stringify(value));
};
let send;
let evaluate;
try {
  const portFile = join(profile, 'DevToolsActivePort');
  await until(() => { if(chrome.exitCode !== null) throw Error('Chrome exited: ' + chromeLog); return existsSync(portFile); }, 'local browser start');
  const [debugPort] = readFileSync(portFile, 'utf8').split('\n');
  const page = (await (await fetch('http://127.0.0.1:' + debugPort + '/json/list')).json()).find(x => x.type === 'page');
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, reject) => { socket.addEventListener('open', r, {once:true}); socket.addEventListener('error', reject, {once:true}); });
  socket.addEventListener('message', e => {
    const data = JSON.parse(e.data);
    if (data.id) {
      const p = pending.get(data.id);
      if (p) {
        pending.delete(data.id);
        if (data.error) p.reject(Error(JSON.stringify(data.error)));
        else p.resolve(data.result);
      }
    } else if (data.method === 'Runtime.exceptionThrown') errors.push(data.params.exceptionDetails.text + ': ' + (data.params.exceptionDetails.exception?.description || ''));
  });
  send = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++id; pending.set(n, {resolve,reject}); socket.send(JSON.stringify({id:n, method, params}));
  });
  evaluate = async expression => {
    const r = await send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:430,height:932,deviceScaleFactor:1,mobile:false});
  await send('Emulation.setTimezoneOverride', {timezoneId:'Asia/Shanghai'});
  await send('Page.addScriptToEvaluateOnNewDocument', {source: `
    if (location.protocol === 'http:' && location.hostname === '127.0.0.1') {
      const RealDate = Date;
      const day = localStorage.getItem('syntheticTestDay') || '2026-11-23';
      let offset = new RealDate(day + 'T10:00:00').getTime() - RealDate.now();
      window.setSyntheticDay = day => {
        localStorage.setItem('syntheticTestDay', day);
        offset = new RealDate(day + 'T10:00:00').getTime() - RealDate.now();
        document.dispatchEvent(new Event('visibilitychange'));
      };
      window.Date = new Proxy(RealDate, {
        get(target, key) { return key === 'now' ? () => RealDate.now() + offset : Reflect.get(target, key); },
        construct(target, args) { return Reflect.construct(target, args.length ? args : [RealDate.now()+offset]); },
        apply() { return new RealDate(RealDate.now()+offset).toString(); }
      });
    }
  `});
  await send('Page.navigate',{url});
  const visible = "e => e.getClientRects().length && !e.closest('[aria-hidden=true]') && getComputedStyle(e).visibility !== 'hidden'";
  const body = () => evaluate("document.body?.innerText ?? ''");
  const waitText = (text) => until(async () => (await body()).includes(text), text);
  const click = async (selector, opts = {}) => {
    const { text, label, includes, index = 0 } = opts;
    const expr = `[...document.querySelectorAll(${JSON.stringify(selector)})].filter(${visible}).filter(e => ${JSON.stringify(text)} === undefined || e.innerText?.trim() === ${JSON.stringify(text)}).filter(e => ${JSON.stringify(label)} === undefined || e.getAttribute('aria-label') === ${JSON.stringify(label)}).filter(e => ${JSON.stringify(includes)} === undefined || (e.innerText || e.getAttribute('aria-label') || '').includes(${JSON.stringify(includes)}))[${index}]`;
    await until(() => evaluate(`!!(${expr})`), 'click ' + JSON.stringify({selector, ...opts}));
    await evaluate(`(${expr}).scrollIntoView({block:'center',inline:'center'})`);
    await pause(300);
    const point = await evaluate(`(() => {const el = ${expr}; el.scrollIntoView({block:'center',inline:'center'}); const r = el.getBoundingClientRect(); return {x:(r.left+r.right)/2,y:(r.top+r.bottom)/2};})()`);
    await pause(140);
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
    await send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
    await send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});
    await pause(200);
  };
  const button = label => click('[role="button"],button',{label});
  const namedTab = label => click('[role="tab"],[role="link"],a',{label});
  const textTab = text => click('[role="tab"]',{text});
  const type = async (label,text) => {
    await click('input,textarea',{label});
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});
    await send('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});
    await send('Input.insertText',{text});
    await pause(300);
    assert.ok(await evaluate(`[...document.querySelectorAll('[aria-label=${JSON.stringify(label)}]')].filter(${visible}).some(e=>e.value===${JSON.stringify(text)})`),'typed visible input value: '+text);
  };

  const scenario=process.argv[2];
  const snap=async name=>{ const shot=await send('Page.captureScreenshot',{format:'png'}); writeFileSync(join(qa,name+'.png'),Buffer.from(shot.data,'base64')); };
  const finish=async()=>{await button('结束训练'); await click('dialog button',{text:'完成'}); await waitText('生成训练卡');};
  const tick=async (group,position,tally)=>{await click('[role=checkbox]',{label:'完成第 '+group+' 组',index:position}); await waitText(tally); await pause(500);};
  if (scenario === 'training') {
    const plan = '推日 · 胸肩三头';
    const record = async (weight, note) => {
      await button('开始「' + plan + '」训练');
      await waitText('训练进行中');
      await type('训练笔记', note);
      for (const [index, load, reps] of [[1, weight, 8], [2, 45, 5]]) {
        await type('第 ' + index + ' 组重量，千克', String(load));
        await type('第 ' + index + ' 组次数', String(reps));
        await tick(index, 0, index + '/15');
      }
      await finish();
    };
    await record(40, '周一合成训练');
    await button('查看训练进度');
    await namedTab('今天');
    await evaluate("window.setSyntheticDay('2026-11-24')");
    await send('Page.reload');
    await record(42.5, '周二合成训练');
    await button('查看训练进度');
    await textTab('动作进步');
    await waitText('8 次 · 42.5 kg');
    await waitText('5 次 · 45 kg');
    await waitText('共 2 组达到');
    await evaluate("document.querySelector('[aria-label=\"5 次 · 45 kg\"]').scrollIntoView({block:'center'})");
    await snap('v37-records');
    await button('5 次 · 45 kg');
    await waitText('周二合成训练');
    await button('返回');
    await namedTab('我的');
    await textTab('lb');
    await namedTab('进度');
    await waitText('8 次 · 93.5 lb');
    await namedTab('我的');
    await button('训练明细 CSV');
    await waitText('2 场训练 · 4 行明细');
    await type('开始日期', '2026-02-30');
    await waitText('请输入有效日期');
    await type('开始日期', '2026-11-25');
    await waitText('开始日期须早于或等于结束日期');
    await type('开始日期', '2026-11-24');
    await waitText('1 场训练 · 2 行明细');
    await textTab('含热身组');
    await waitText('42.5 kg · 8 次');
    await snap('v37-export');
    const folder = join(profile, 'downloads');
    mkdirSync(folder);
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: folder });
    await button('保存 CSV 文件');
    const path = join(folder, '练迹-训练明细-2026-11-24-2026-11-24.csv');
    await until(() => existsSync(path) && statSync(path).size > 0, 'saved CSV');
    const contents = readFileSync(path, 'utf8');
    assert.equal(contents.charCodeAt(0), 0xfeff);
    const lines = contents.trim().split('\r\n');
    assert.equal(lines.length, 3);
    assert.ok(lines[1].includes('"杠铃卧推",1,"正式组",42.5,8,""'));
    assert.ok(lines[2].includes('"杠铃卧推",2,"正式组",45,5,""'));
    assert.ok(!contents.includes('合成训练'));
    // JSON backups share the file writer. Verify their original output remains readable.
    await button('返回');
    await button('导出备份');
    const backup = join(folder, 'lianji-backup-2026-11-24.json');
    await until(() => existsSync(backup), 'JSON backup on disk');
    assert.equal(JSON.parse(readFileSync(backup, 'utf8')).tables.workouts.length, 2);
    log.push('Recorded four bench sets through Today. Five-rep tie opened latest session; eight-rep best 42.5 kg / 93.5 lb. Downloaded the two selected Nov 24 set rows in kg; verified actual CSV bytes and separate two-session JSON backup.');
  } else if (scenario === 'nutrition') {
    await waitText('自由训练');
    await button('今日饮食 0 千卡');
    const day = async value => {
      await evaluate('window.setSyntheticDay(' + JSON.stringify(value) + ')');
      await send('Page.reload');
      await waitText('饮食记录');
    };
    const addFood = async (name, calories, protein) => {
      await button('添加食物');
      await type('食物名称', name);
      await type('热量 · 千卡', String(calories));
      await type('蛋白质 · g', String(protein));
      await button('保存食物');
      await waitText(name);
    };
    await day('2026-11-22');
    await addFood('合成周日餐', 210, 7);
    await day('2026-11-23');
    await addFood('合成周一餐', 300, 10);
    await day('2026-11-25');
    await addFood('合成零值饮品', 0, 0);
    await day('2026-11-26');
    await button('设置目标');
    await type('热量 · 千卡', '300');
    await type('蛋白质 · g', '20');
    await button('保存目标');
    await button('饮食周报');
    for (const text of ['已记录 2 / 4 天', '热量日均 · 150 千卡', '蛋白质日均 · 5 g',
      '目标 300 千卡 · 低于 1 天 · 持平 1 天 · 高于 0 天', '目标 20 g · 低于 2 天', '未记录', '尚未到来']) await waitText(text);
    await snap('v37-week');
    await button('周三 · 11-25');
    await waitText('合成零值饮品');
    await button('关闭');
    await button('上一周');
    await waitText('已记录 1 / 7 天');
    await waitText('热量日均 · 210 千卡');
    await button('周日 · 11-22');
    await waitText('合成周日餐');
    await button('关闭');
    await button('回到本周');
    await send('Page.reload');
    await waitText('已记录 2 / 4 天');
    log.push('Logged three synthetic days including a zero-value drink. Thursday shows 2 / 4 days, 150 kcal and 5 g daily means; goal comparisons, no-record and future days, previous Sunday food detail, return and reload passed.');
  } else throw Error('Expected training or nutrition');
  assert.deepEqual(errors, []);
  console.log(log.join('\n') + '\nPASS');
} catch(error) {
  console.error(log.join('\n'));
  console.error(error.stack);
  if (evaluate) {
    console.error('Visible page:', await evaluate("document.body?.innerText ?? ''").catch(()=> 'unavailable'));
    console.error('Page labels:', await evaluate("[...document.querySelectorAll('[aria-label]')].map(e=>[e.getAttribute('role'),e.getAttribute('aria-label')]).slice(0,100)").catch(()=>[]));
    console.error('Browser exceptions:',errors);
  }
  console.error('Chromium stderr:', chromeLog.slice(-3500));
  process.exitCode = 1;
} finally {
  socket?.close();
  chrome.kill();
  await new Promise(r=>server.close(r));
}
