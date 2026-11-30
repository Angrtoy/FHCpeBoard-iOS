/*
 * Real Chromium Dual-WebView E2E UI Acceptance Test (zero npm deps; Node 26 + Chrome CDP)
 * Mounts exact core.html (runtime iframe) + fhcpeweb.html (page iframe) and drives real UI
 * flows against the LIVE QWRT router (http://192.168.1.1) verifying DOM rendering & 0 JS errors.
 *
 * Run: node test/ui.e2e.chrome.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const ASSETS_DIR = path.join(ROOT, 'FHCpeBoard', 'assets');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const TARGET_HOST = process.env.AIR6_TEST_HOST || 'http://192.168.1.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${detail ? ' -> ' + detail : ''}`);
  }
}

function forwardHttp(urlStr, opts = {}) {
  return new Promise((resolve) => {
    let parsed;
    try { parsed = new URL(urlStr); } catch (_) { return resolve({ status: 0, text: 'DEVICE_ADDRESS_REJECTED' }); }
    const headers = Object.assign({}, opts.headers || {});
    const bodyBuf = opts.body !== undefined && opts.body !== null ? Buffer.from(String(opts.body), 'utf8') : null;
    if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(bodyBuf.length);
    }
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port || 80,
      path: parsed.pathname + parsed.search,
      method: opts.method || 'GET',
      headers,
      timeout: opts.timeoutMs || 15000
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, text: 'NETWORK_ERROR' }); });
    req.on('error', () => resolve({ status: 0, text: 'CONNECT_FAILED' }));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function startHarnessServer() {
  const assetTexts = {};
  for (const name of fs.readdirSync(ASSETS_DIR)) {
    if (name.startsWith('.')) continue;
    const fp = path.join(ASSETS_DIR, name);
    if (fs.statSync(fp).isFile()) assetTexts[name] = fs.readFileSync(fp, 'utf8');
  }
  const smsPduSrc = fs.readFileSync(path.join(ROOT, 'FHCpeBoard/Web/SmsPdu.js'), 'utf8');

  const harnessHtml = `<!doctype html><html><head><meta charset="utf-8"><title>FHCpeBoard E2E</title>
<style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;}#runtime{position:fixed;width:1px;height:1px;opacity:0.01;pointer-events:none;}</style>
</head><body>
<iframe id="runtime"></iframe>
<iframe id="page"></iframe>
<script>
window.__E2E_ERRORS = [];
window.__E2E_KV = {};
window.__E2E_WIFI = {};
window.__E2E_ASSETS = ${JSON.stringify(assetTexts).replace(/</g, '\\u003c')};
${smsPduSrc}

const rtFrame = document.getElementById('runtime');
const pgFrame = document.getElementById('page');

window.__E2E_AndroidBoard = {
  uiFlavor: () => 'coui',
  postMessage: (json) => {
    const rw = rtFrame.contentWindow;
    if (rw && typeof rw.__onPageMessage === 'function') rw.__onPageMessage(String(json || '{}'));
  },
  wifiCacheGet: (scope) => window.__E2E_WIFI[scope] || 'null',
  wifiCacheSet: (scope, json) => { window.__E2E_WIFI[scope] = String(json); }
};

window.__E2E_AndroidCore = {
  fetch: (id, url, optsJson) => {
    fetch('/__proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, options: optsJson ? JSON.parse(optsJson) : {} })
    }).then(r => r.json()).then(res => {
      rtFrame.contentWindow.__fetchText(id, res.status, res.text);
    }).catch(() => {
      rtFrame.contentWindow.__fetchText(id, 0, 'CONNECT_FAILED');
    });
  },
  evalJS: (id, code) => {
    try {
      const pw = pgFrame.contentWindow;
      const val = pw.eval('(function(){' + code + '})()');
      rtFrame.contentWindow.__nativeDone(JSON.stringify({ id, result: JSON.stringify(val === undefined ? null : val) }));
    } catch (e) {
      window.__E2E_ERRORS.push('evalJS: ' + e.message);
      rtFrame.contentWindow.__nativeDone(JSON.stringify({ id, result: 'null' }));
    }
  },
  loadHTML: (id, html) => {
    const inject = '<script>window.AndroidBoard=parent.__E2E_AndroidBoard;window.AndroidCore={kcGet:()=>"",kcSet:()=>{},kcRemove:()=>{},assetRead:()=>"",log:()=>{}};window.addEventListener("error",e=>parent.__E2E_ERRORS.push("page:"+e.message));window.addEventListener("unhandledrejection",e=>parent.__E2E_ERRORS.push("page-rej:"+(e.reason?.message||e.reason)));<\\/script>';
    pgFrame.onload = () => {
      window.__E2E_PAGE_LOADED = true;
      rtFrame.contentWindow.__nativeDone(JSON.stringify({ id, result: 'true' }));
    };
    pgFrame.srcdoc = html.replace(/<head[^>]*>/i, (m) => m + inject);
  },
  assetRead: (name) => window.__E2E_ASSETS[name] || '',
  kcGet: (k) => window.__E2E_KV[k] || '',
  kcSet: (k, v) => { window.__E2E_KV[k] = String(v); },
  kcRemove: (k) => { delete window.__E2E_KV[k]; },
  fileRead: () => '',
  fileRemove: () => {},
  clearCaches: () => 0,
  clearHttpSession: () => {},
  nativePing: () => JSON.stringify({ ver: '1.4.3-local-57', nativeCore: true, platform: 'ios', gateway: new URL(${JSON.stringify(TARGET_HOST)}).hostname, subnet: new URL(${JSON.stringify(TARGET_HOST)}).hostname.split('.').slice(0, 3).join('.') }),
  log: (t) => console.log('[RT]', t),
  decodeSmsPdu: (pdu) => window.__SmsPdu ? window.__SmsPdu(String(pdu || '')) : 'null'
};

rtFrame.src = '/assets/core.html';
</script></body></html>`;

  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(harnessHtml);
      }
      if (u.pathname === '/__proxy' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const result = await forwardHttp(payload.url, payload.options);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(result));
        });
        return;
      }
      if (u.pathname.startsWith('/assets/')) {
        const name = u.pathname.slice('/assets/'.length);
        const fp = path.join(ASSETS_DIR, name);
        if (fs.existsSync(fp)) {
          let body = fs.readFileSync(fp, 'utf8');
          if (name === 'core.html') {
            body = body.replace('<head>', '<head><script>window.AndroidCore=parent.__E2E_AndroidCore;window.AndroidBoard=parent.__E2E_AndroidBoard;window.addEventListener("error",e=>parent.__E2E_ERRORS.push("rt:"+e.message));window.addEventListener("unhandledrejection",e=>parent.__E2E_ERRORS.push("rt-rej:"+(e.reason?.message||e.reason)));</script>');
          }
          res.writeHead(200, { 'Content-Type': MIME[path.extname(name)] || 'text/plain; charset=utf-8' });
          return res.end(body);
        }
      }
      res.writeHead(404);
      res.end('Not found');
    });
    srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port }));
  });
}

async function launchChrome(url) {
  const userDataDir = `/tmp/fhcpe_e2e_chrome_${process.pid}`;
  const proc = spawn(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    url
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(Error('Chrome launch timeout: ' + stderr)), 15000);
    proc.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on('exit', (code) => { clearTimeout(timer); reject(Error('Chrome exited ' + code + ': ' + stderr)); });
  });

  const baseHttp = wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
  let pageWsUrl = '';
  for (let i = 0; i < 30; i++) {
    const targets = await (await fetch(baseHttp + '/json/list')).json();
    const t = targets.find((x) => x.type === 'page' && x.url.includes('127.0.0.1'));
    if (t && t.webSocketDebuggerUrl) { pageWsUrl = t.webSocketDebuggerUrl; break; }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!pageWsUrl) throw Error('Could not find Chrome page target');

  const ws = new WebSocket(pageWsUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

  let seq = 0;
  const inflight = new Map();
  const cdpExceptions = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.exceptionThrown') {
      cdpExceptions.push(msg.params?.exceptionDetails?.text || 'exception');
    }
    if (msg.id && inflight.has(msg.id)) {
      const { resolve, reject } = inflight.get(msg.id);
      inflight.delete(msg.id);
      if (msg.error) reject(Error(msg.error.message));
      else resolve(msg.result);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    inflight.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await send('Runtime.enable');

  const evalPage = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };
  const close = () => {
    try { ws.close(); } catch (_) {}
    try { proc.kill('SIGKILL'); } catch (_) {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
  };
  return { evalPage, cdpExceptions, close };
}

(async () => {
  console.log('\n[真实 Chromium 双 WebView UI 端到端验收 — 目标实机 ' + TARGET_HOST + ']');
  const { server, port } = await startHarnessServer();
  const chrome = await launchChrome(`http://127.0.0.1:${port}/`);
  try {
    const waitFor = async (expr, timeoutMs = 15000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const v = await chrome.evalPage(expr);
        if (v) return v;
        await new Promise((r) => setTimeout(r, 150));
      }
      return false;
    };

    const booted = await waitFor(`Boolean(window.__E2E_PAGE_LOADED && document.getElementById('page').contentWindow?.loginLocalAccount)`);
    check('双 WebView 启动完成并挂载完整 fhcpeweb.html UI', booted);

    // Zero-config auto-discovery on first launch (no manual IP typing!)
    const loggedIn = await waitFor(`(() => {
      const doc = document.getElementById('page').contentWindow.document;
      return doc.body.dataset.lanDevice === 'air6' && (doc.getElementById('operator')?.textContent || '').length > 1 && doc.getElementById('operator').textContent !== '--';
    })()`, 20000);
    check('开局免输入自动发现并直连实机 QWRT，成功渲染运营商', loggedIn);

    // Wait briefly for background AT/ubus enrichment (QCI/AMBR/baseband/MAC) pushed right after instant initial render
    await waitFor(`(() => {
      const doc = document.getElementById('page').contentWindow.document;
      return !/^--/.test(doc.getElementById('dlAmbr')?.textContent || '--') &&
             (doc.getElementById('air6Baseband')?.textContent || '--') !== '--' &&
             doc.getElementById('setMac')?.closest('.ios-row')?.style.display !== 'none';
    })()`, 8000);

    const overview = await chrome.evalPage(`(() => {
      const doc = document.getElementById('page').contentWindow.document;
      return {
        operator: doc.getElementById('operator')?.textContent,
        dlAmbr: doc.getElementById('dlAmbr')?.textContent,
        ulAmbr: doc.getElementById('ulAmbr')?.textContent,
        qci: doc.getElementById('qciVal')?.textContent,
        cpu: doc.getElementById('lanRuntimeCpu')?.textContent,
        ram: doc.getElementById('lanRuntimeRam')?.textContent,
        uptime: doc.getElementById('lanRuntimeUptime')?.textContent,
        sw: doc.getElementById('setSwVersion')?.textContent,
        kernel: doc.getElementById('air6Kernel')?.textContent,
        baseband: doc.getElementById('air6Baseband')?.textContent,
        imei: doc.getElementById('setImei')?.textContent,
        imsiVisible: doc.getElementById('setImsi')?.closest('.ios-row')?.style.display !== 'none',
        iccidTitle: doc.getElementById('setSn')?.closest('.ios-row')?.querySelector('.row-main-title')?.textContent,
        macVisible: doc.getElementById('setMac')?.closest('.ios-row')?.style.display !== 'none',
        ledVisible: doc.getElementById('ledToggleSwitch')?.closest('.ios-row')?.style.display !== 'none',
        smsTabVisible: doc.getElementById('smsTabBtn')?.style.display !== 'none',
        wan: doc.getElementById('setWanIp')?.textContent,
        loginModalOpen: doc.getElementById('localLoginModal')?.classList.contains('active'),
        rows: {
          cfun: doc.getElementById('air6AdvancedRow_cfun')?.style.display,
          usb: doc.getElementById('air6AdvancedRow_usb')?.style.display,
          imei: doc.getElementById('air6AdvancedRow_imei')?.style.display,
          netmaint: doc.getElementById('air6AdvancedRow_netmaint')?.style.display,
          scheduler: doc.getElementById('air6AdvancedRow_scheduler')?.style.display,
          failover: doc.getElementById('air6AdvancedRow_failover')?.style.display,
          rf: doc.getElementById('air6AdvancedRow_rf')?.style.display,
          smsconfig: doc.getElementById('air6AdvancedRow_smsconfig')?.style.display
        },
        multiCellDisplay: doc.getElementById('air6MultiCellBox')?.style.display
      };
    })()`);
    check('首页免弹登录框并渲染签约速率/QCI/CPU/内存/时长/内核/基带',
      !overview.loginModalOpen && !String(overview.dlAmbr).startsWith('--') && !String(overview.ulAmbr).startsWith('--') && overview.qci !== '--' && /%$/.test(overview.cpu) && /%$/.test(overview.ram) && /6\.18/.test(overview.kernel) && /V86\.P56/.test(overview.baseband),
      JSON.stringify(overview));
    check('能力裁剪与补全项生效：cfun/usb/imei/netmaint/LED/短信Tab/IMSI/ICCID/MAC 全显，cmodem 专属项隐藏',
      overview.rows.cfun !== 'none' && overview.rows.usb !== 'none' && overview.rows.imei !== 'none' && overview.rows.netmaint !== 'none' &&
      overview.ledVisible && overview.smsTabVisible && overview.imsiVisible && overview.iccidTitle === 'SIM ICCID' && overview.macVisible &&
      overview.rows.scheduler === 'none' && overview.rows.failover === 'none' && overview.rows.rf === 'none' && overview.rows.smsconfig === 'none' &&
      overview.multiCellDisplay === 'none',
      JSON.stringify(overview.rows));

    // Switch to Neighbor page
    await chrome.evalPage(`document.getElementById('page').contentWindow.switchPage('neighbor')`);
    const neighborOk = await waitFor(`(() => {
      const doc = document.getElementById('page').contentWindow.document;
      return (doc.getElementById('servingCellsContainer')?.children?.length || 0) >= 1 && (doc.getElementById('servingCellsContainer')?.textContent || '').includes('锁定此小区');
    })()`, 12000);
    check('邻区页渲染真实服务小区与一键「锁定此小区」按钮', neighborOk);

    // Open NetMaint modal (QWRT Wi-Fi TX power + WAN/Modem/APN)
    await chrome.evalPage(`document.getElementById('page').contentWindow.document.getElementById('air6AdvancedRow_netmaint').click()`);
    const netMaintOk = await waitFor(`(() => {
      const doc = document.getElementById('page').contentWindow.document;
      const box = doc.getElementById('air6WifiPowerWrap');
      return box && box.style.display !== 'none' && Number(doc.getElementById('air6WifiPowerLevel')?.value) >= 1;
    })()`, 10000);
    check('基带与网络维护弹窗渲染重拨/APN 与 QWRT Wi-Fi 发射功率档位', netMaintOk);
    await chrome.evalPage(`document.getElementById('page').contentWindow.closeAir6Control()`);

    // Open Band Lock modal
    await chrome.evalPage(`document.getElementById('page').contentWindow.openLockBandModalSafe()`);
    const bandUi = await waitFor(`(() => {
      const doc = document.getElementById('page').contentWindow.document;
      const nrBtns = doc.querySelectorAll('#air6NrChips button');
      const lteBtns = doc.querySelectorAll('#air6LteChips button');
      if (!nrBtns.length) return false;
      return { nrCount: nrBtns.length, lteCount: lteBtns.length, lteAllDisabled: [...lteBtns].every(b => b.disabled) };
    })()`, 10000);
    check('频段锁定弹窗渲染 5G 可选芯片 + 4G 只读提示', bandUi && bandUi.nrCount >= 6 && bandUi.lteAllDisabled, JSON.stringify(bandUi));

    // Open Wi-Fi modal (verify MTK_MLO renders!)
    await chrome.evalPage(`(() => { const pw = document.getElementById('page').contentWindow; pw.closeAir6Control(); pw.openWifiModal(); })()`);
    const wifiUi = await waitFor(`(() => {
      const doc = document.getElementById('page').contentWindow.document;
      const text = doc.getElementById('air6WifiNetworks')?.textContent || '';
      return text.includes('MTK_MLO') ? text.slice(0, 120) : false;
    })()`, 10000);
    check('Wi-Fi 弹窗正确渲染 QWRT Air6 MLO (MTK_MLO) 卡片', !!wifiUi, String(wifiUi));

    // Open Clients & WAN modals
    await chrome.evalPage(`(() => { const pw = document.getElementById('page').contentWindow; pw.closeAir6Control(); pw.openClientsModal(); })()`);
    const clientsUi = await waitFor(`(() => {
      const doc = document.getElementById('page').contentWindow.document;
      return doc.querySelectorAll('#air6Clients .air6-client-row').length;
    })()`, 10000);
    check('接入设备弹窗渲染在线终端卡片', clientsUi >= 1, `rows=${clientsUi}`);

    await chrome.evalPage(`(() => { const pw = document.getElementById('page').contentWindow; pw.closeAir6Control(); pw.openWanModal(); })()`);
    const wanUi = await waitFor(`(() => {
      const doc = document.getElementById('page').contentWindow.document;
      return (doc.getElementById('air6Wan')?.textContent || '').includes('IPv4');
    })()`, 10000);
    check('WAN 信息弹窗渲染 IPv4/IPv6', wanUi);

    // Open OTA modal
    await chrome.evalPage(`(() => { const pw = document.getElementById('page').contentWindow; pw.closeAir6Control(); pw.openAir6Ota(); })()`);
    const otaUi = await waitFor(`(() => {
      const doc = document.getElementById('page').contentWindow.document;
      return (doc.getElementById('air6OtaCurrent')?.textContent || '').includes('QWRT');
    })()`, 10000);
    check('OTA 弹窗正确展示 QWRT 版本且无报错', otaUi);

    const jsErrors = await chrome.evalPage(`window.__E2E_ERRORS`);
    check('全程双 WebView 零未捕获 JS 异常', jsErrors.length === 0 && chrome.cdpExceptions.length === 0, JSON.stringify({ jsErrors, cdp: chrome.cdpExceptions }));
  } finally {
    chrome.close();
    server.close();
  }
  console.log(`\nChrome UI 验收结果: ${passed} 项通过, ${failed} 项失败\n`);
  process.exit(failed === 0 ? 0 : 1);
})();
