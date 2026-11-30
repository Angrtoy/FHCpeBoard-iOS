/*
 * Comprehensive Acceptance Test Suite for FHCpeBoard Air6 EG & QWRT Adaptation
 * Covers:
 *   1) Full E2E Mock Air6 EG (/cgi-bin/air6-api) — passwordless & password auth, telemetry, CA,
 *      speed delta, cell_scan, RAT/band/cell lock & unlock, Wi-Fi/MLO, clients, WAN, SMS CRUD,
 *      CFUN/IMEI, AT commands, OTA check/upgrade, reboot, session expiry
 *   2) Full E2E Mock Air6 QWRT (/cgi-bin/air6-modem-api + /ubus) — ubus session auth, Air6 MLO
 *      configure/disable, standard AP uci save, USB host/device mode, clients + DHCPv6 merge,
 *      WAN merge, graceful OTA unsupported, AT string output
 *   3) Upstream cmodem Air6 detection regression check
 *   4) iOS Swift & Android Kotlin native shell contract parity checks
 *   5) LIVE real QWRT router (http://192.168.1.1) non-destructive read-only verification
 *      (pass --offline to skip live router probe in CI)
 *
 * Run:
 *   node test/air6_eg_qwrt.acceptance.test.js
 *   node test/air6_eg_qwrt.acceptance.test.js --offline
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const root = path.join(__dirname, '..');
const { LanApi } = require(path.join(root, 'FHCpeBoard/assets/lan_api.js'));
const Air6EgQwrt = require(path.join(root, 'FHCpeBoard/assets/air6_eg_qwrt_api.js'));

const OFFLINE = process.argv.includes('--offline');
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

function nodeFetch(url, opts = {}) {
  return new Promise((resolve) => {
    const parsed = new URL(url);
    const headers = Object.assign({}, opts.headers || {});
    const bodyBuf = opts.body !== undefined && opts.body !== null ? Buffer.from(String(opts.body), 'utf8') : null;
    if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(bodyBuf.length);
    }
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: parsed.pathname + parsed.search,
        method: opts.method || 'GET',
        headers,
        timeout: opts.timeoutMs || 15000
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode,
            ok: res.statusCode >= 200 && res.statusCode < 300,
            text: async () => text
          });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, ok: false, text: async () => 'NETWORK_ERROR' });
    });
    req.on('error', () => {
      resolve({ status: 0, ok: false, text: async () => 'CONNECT_FAILED' });
    });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function createEvalRecorder() {
  const events = [];
  const evalJS = async (code) => {
    const m = /^window\.([A-Za-z0-9_]+)\s*&&\s*window\.\1\(([\s\S]*)\);?$/.exec(code.trim());
    if (m) {
      events.push({ fn: m[1], data: JSON.parse(m[2]) });
    } else {
      events.push({ fn: 'raw', code });
    }
    return null;
  };
  const last = (fn) => [...events].reverse().find((e) => e.fn === fn)?.data;
  const clear = () => { events.length = 0; };
  return { events, evalJS, last, clear };
}

function makeMockFetch(mockHost, realPort) {
  return (url, opts = {}) => {
    const parsed = new URL(url);
    if (parsed.hostname === mockHost && Number(parsed.port) === realPort) {
      parsed.hostname = '127.0.0.1';
    }
    return nodeFetch(parsed.toString(), opts);
  };
}

function startServer(handler, mockHost = '192.168.1.100') {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let body = {};
        try { body = rawBody ? JSON.parse(rawBody) : {}; } catch (_) {}
        const u = new URL(req.url, 'http://127.0.0.1');
        const send = (status, obj, extraHeaders = {}) => {
          res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, extraHeaders));
          res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
        };
        handler({ req, res, url: u, body, rawBody, send });
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        server: srv,
        host: `http://${mockHost}:${port}`,
        mockFetch: makeMockFetch(mockHost, port)
      });
    });
  });
}

// ============================================================================
// Suite 1: Mock Air6 EG (/cgi-bin/air6-api)
// ============================================================================
async function runMockEgSuite() {
  console.log('\n[1/5] Mock Air6 EG (/cgi-bin/air6-api) 全功能验收');
  const state = {
    passwordConfigured: false,
    validPassword: 'eg-secret-123',
    sessionToken: 'a'.repeat(64),
    ratCode: 21,
    radioOn: true,
    nrBandsLocked: ['N1', 'N3', 'N28', 'N41', 'N78', 'N79'],
    cellLocked: false,
    cellLockArfcn: '504990',
    cellLockPci: '454',
    imei: '864409080202094',
    wanRxBytes: 10_000_000_000,
    wanTxBytes: 2_000_000_000,
    mloEnabled: true,
    mloSsid: 'Air6_EG_5G',
    wifi5gSsid: 'Air6_EG_5G',
    sms: [
      { id: 101, type: 'received', phone: '10086', timestamp: 1796001000, read: false, text: '欢迎使用中国移动 5G-A' },
      { id: 102, type: 'sent', phone: '10086', timestamp: 1796002000, read: true, text: 'CXLL' }
    ],
    otaChecked: false,
    otaUpgraded: false,
    rebooted: false,
    ledEnabled: true,
    dataRoaming: true,
    apn: 'ctnet',
    wanRestarted: false,
    modemRebooted: false,
    lastPosts: []
  };

  const { server, host, mockFetch } = await startServer(({ req, url, body, send }) => {
    if (url.pathname !== '/cgi-bin/air6-api') return send(404, { ok: false, error: 'Not found' });
    const authed = () => {
      if (!state.passwordConfigured) return true;
      const hdr = String(req.headers['x-air6-session'] || '');
      const auth = String(req.headers['authorization'] || '');
      const ck = String(req.headers['cookie'] || '');
      return hdr === state.sessionToken || auth === 'Bearer ' + state.sessionToken || ck.includes('air6_sid=' + state.sessionToken);
    };

    if (req.method === 'GET') {
      const act = url.searchParams.get('action') || 'telemetry';
      if (act === 'auth_status') {
        return send(200, { ok: true, passwordConfigured: state.passwordConfigured, authenticated: authed() });
      }
      if (!authed()) return send(401, { ok: false, authRequired: true, error: '请先登录' });
      if (act === 'telemetry') {
        state.wanRxBytes += 2_500_000;
        state.wanTxBytes += 500_000;
        return send(200, {
          ok: true,
          modem: {
            operator: '中国电信 5G-A',
            operatorShort: '中国电信',
            mccmnc: '46011',
            badge: '5G-A',
            signalBars: 5,
            simReady: true,
            radioOn: state.radioOn,
            registered: state.radioOn,
            ratCode: state.ratCode,
            ratCur: '3/4/5G',
            imei: state.imei,
            origImei: '864409080202094',
            imsi: '460110001112223',
            iccid: '89861124001234567890',
            apn: state.apn,
            dataRoaming: state.dataRoaming,
            pdpType: 'IPV4V6',
            rsrp: -72,
            rsrq: -9.5,
            sinr: 26.5,
            band: 'n78',
            bwMhz: 100,
            caTotalBwMhz: 160,
            caCount: 2,
            arfcn: 633984,
            pci: 120,
            wanIface: 'ccmni1',
            wanIpv4: '10.9.7.95/29',
            wanIpv6: '240e:390::1/128',
            dlMbps: 120.5,
            ulMbps: 24.2,
            rxGb: 10.0,
            txGb: 2.0,
            // Real air6-api.lua emits nrBandsLocked only (no nrBandsHardware/nrBandsSupported/lteBandsSupported)
            nrBandsLocked: state.nrBandsLocked,
            cellLocked: state.cellLocked,
            cellLockArfcn: state.cellLockArfcn,
            cellLockPci: state.cellLockPci,
            carriers: [
              { role: 'PCC', band: 'n78', pci: 120, arfcn: 633984, bwMhz: 100, rsrp: -72, sinr: 26.5 },
              { role: 'SCC', band: 'n41', pci: 120, arfcn: 504990, bwMhz: 60, rsrp: -76, sinr: 21.0 }
            ]
          },
          system: {
            distro: 'SoftBank AirOS Pro 2.6.11 (Commercial)',
            kernel: 'Linux 5.4.213',
            soc: 'MediaTek T830 (MT6990 四核 A55)',
            uptimeStr: '2天 4小时 15分',
            cpuPct: 8.4,
            ramPct: 24.6,
            ramTotalMb: 1704,
            unreadSms: state.sms.filter((m) => m.type === 'received' && !m.read).length,
            temps: { socC: 54.2, cpuC: 53.0, modemC: 51.0, wifiC: 56.0 }
          },
          traffic: {
            dlMbps: 120.5,
            ulMbps: 24.2,
            totalRxBytes: 85_000_000_000,
            totalTxBytes: 15_000_000_000,
            todayRxBytes: 3_500_000_000,
            todayTxBytes: 500_000_000,
            interfaces: { wan: { rxBytes: state.wanRxBytes, txBytes: state.wanTxBytes } }
          },
          wifi: {
            mloEnabled: state.mloEnabled,
            mloSsid: state.mloSsid,
            bands: {
              b24g: { enabled: true, ssid: 'Air6_EG_2.4G', encryption: 'sae-mixed', htmode: 'EHT40' },
              b5g: { enabled: true, ssid: state.wifi5gSsid, encryption: 'sae-mixed', htmode: 'EHT160' },
              b6g: { enabled: false, ssid: 'Air6_EG_6G', encryption: 'sae', htmode: 'EHT320' }
            }
          },
          clients: [
            { name: 'MacBookPro', ip: '192.168.1.110', mac: 'AA:BB:CC:DD:EE:01', isWireless: true, badge: 'Wi-Fi 7 MLO', rssi: '-42 dBm', phyTxMbps: 2882 }
          ],
          // Real air6-api.lua returns lan.switchInfo.ledEnabled (NOT lan.switch.ledEnabled)
          lan: { ipaddr: '192.168.1.100', switchInfo: { present: true, ledEnabled: state.ledEnabled } },
          clientCounts: { total: 1, wireless: 1, wired: 0 }
        });
      }
      if (act === 'cell_scan') {
        return send(200, {
          ok: true,
          scan: {
            antennas: [{ id: 'RX0', rssi: -58, rsrp: -72, sinr: 26 }],
            cells: [
              { act: 11, band: 'n78', arfcn: 633984, pci: 120, rsrp: -72, rsrq: -9.5, sinr: 26.5, isServing: true, isScc: false },
              { act: 11, band: 'n41', arfcn: 504990, pci: 120, rsrp: -76, rsrq: -10.5, sinr: 21.0, isServing: false, isScc: true },
              { act: 11, band: 'n78', arfcn: 633984, pci: 333, rsrp: -86, rsrq: -12.0, sinr: 10.0, isServing: false, isScc: false }
            ]
          }
        });
      }
      if (act === 'sms_list') return send(200, { ok: true, messages: state.sms });
      if (act === 'ota_status') {
        return send(200, {
          ok: true,
          current: { version: '2.6.11', buildCode: 2026112906 },
          lastCheck: state.otaChecked ? {
            reachable: true,
            hasUpdate: true,
            latestVersion: '2.6.12',
            latestBuildCode: 2026113001,
            packageSize: 12582912,
            cipherSha256: 'b'.repeat(64),
            changelog: ['优化 5G-A CA 聚合', '修复 LAN 诊断展示']
          } : null
        });
      }
      return send(400, { ok: false, error: 'Unknown GET ' + act });
    }

    // POST
    state.lastPosts.push(body);
    if (body.action === 'auth_login') {
      if (body.password === state.validPassword) {
        return send(200, { ok: true, authenticated: true, passwordConfigured: true, sessionToken: state.sessionToken });
      }
      return send(401, { ok: false, authRequired: true, error: '管理员密码错误' });
    }
    if (!authed()) return send(401, { ok: false, authRequired: true, error: '会话过期' });

    if (body.action === 'run_at') {
      if (body.cmd === 'AT+CGMR') return send(200, { ok: true, output: ['+CGMR: MOLY.NR16.R2.MD800.MP.V109.P23', 'OK'] });
      if (body.cmd === 'AT+CFUN?') return send(200, { ok: true, output: ['+CFUN: ' + (state.radioOn ? '1' : '0'), 'OK'] });
      if (body.cmd === 'AT+CGDCONT?') return send(200, { ok: true, output: ['+CGDCONT: 1,"IPV4V6","ctnet","",0,0', 'OK'] });
      if (body.cmd === 'AT+C5GQOSRDP=1') return send(200, { ok: true, output: ['+C5GQOSRDP: 1,8,,,,,1000000,100000', 'OK'] });
      if (body.cmd === 'AT+CGCONTRDP=1') return send(200, { ok: true, output: ['+CGCONTRDP: 1,,"ctnet","","","202.96.128.86","202.96.134.133"', 'OK'] });
      if (body.cmd === 'AT+CSQ') return send(200, { ok: true, output: ['+CSQ: 28,99', 'OK'] });
      return send(200, { ok: true, output: ['OK'] });
    }
    if (body.action === 'set_mobile') {
      if (body.subAction === 'rat') { state.ratCode = Number(body.ratCode); return send(200, { ok: true, message: '制式已切换' }); }
      if (body.subAction === 'radio') { state.radioOn = !!body.radioOn; return send(200, { ok: true, message: '射频状态已更新' }); }
      if (body.subAction === 'roaming') { state.dataRoaming = !!body.dataRoaming; return send(200, { ok: true, message: '漫游已更新' }); }
      if (body.subAction === 'apn') { state.apn = body.auto ? 'ctnet' : String(body.apn); return send(200, { ok: true, message: 'APN 已更新' }); }
      if (body.subAction === 'imei') { state.imei = body.mode === 'restore' ? '864409080202094' : String(body.imei); return send(200, { ok: true, imei: state.imei, origImei: '864409080202094', message: 'IMEI 已更新' }); }
    }
    if (body.action === 'save_lan' && body.subAction === 'set_lan_led') {
      state.ledEnabled = !!body.ledEnabled;
      return send(200, { ok: true, message: 'LED 已切换' });
    }
    if (body.action === 'set_bandlock') {
      state.nrBandsLocked = body.reset ? ['N1', 'N3', 'N8', 'N28', 'N41', 'N78', 'N79'] : body.bands;
      return send(200, { ok: true, message: '频段已更新' });
    }
    if (body.action === 'set_celllock') {
      if (body.unlock) { state.cellLocked = false; return send(200, { ok: true, message: '已解除小区锁定' }); }
      state.cellLocked = true; state.cellLockArfcn = String(body.arfcn); state.cellLockPci = String(body.pci ?? '');
      return send(200, { ok: true, message: '小区已锁定' });
    }
    if (body.action === 'optimize_cellular') {
      state.lastOptimizePreset = body.preset;
      if (body.preset === 'prefer_100m') {
        state.cellLocked = true; state.cellLockArfcn = '504990'; state.cellLockPci = '';
        return send(200, { ok: true, message: '百兆主载波优选成功（聚合兼容 Mode 2）' });
      }
      if (body.preset === 'auto_max_ca') {
        state.cellLocked = false; state.cellLockArfcn = ''; state.cellLockPci = '';
        return send(200, { ok: true, message: '智能满血多载波已启用：已解除频点锁定' });
      }
      return send(200, { ok: true, message: '蜂窝优化已生效' });
    }
    if (body.action === 'save_wifi') {
      if (body.bands?.b5g?.ssid) state.wifi5gSsid = body.bands.b5g.ssid;
      if (body.mloEnabled !== undefined) {
        state.mloEnabled = !!body.mloEnabled;
        if (body.mloEnabled && body.bands?.b5g?.ssid) state.mloSsid = body.bands.b5g.ssid;
      }
      return send(200, { ok: true, message: 'Wi-Fi 7 已保存' });
    }
    if (body.action === 'sms_action') {
      if (body.subAction === 'mark_read') {
        const m = state.sms.find((x) => x.id === body.id);
        if (m) m.read = true;
        return send(200, { ok: true });
      }
      if (body.subAction === 'send') {
        state.sms.push({ id: 103, type: 'sent', phone: body.phone, timestamp: 1796003000, read: true, text: body.text });
        return send(200, { ok: true, message: '发送成功' });
      }
      if (body.subAction === 'delete') {
        state.sms = state.sms.filter((x) => x.id !== body.id);
        return send(200, { ok: true, message: '已删除' });
      }
    }
    if (body.action === 'ota_action') {
      if (body.subAction === 'check') {
        state.otaChecked = true;
        return send(200, {
          ok: true,
          current: { version: '2.6.11', buildCode: 2026112906 },
          lastCheck: { reachable: true, hasUpdate: true, latestVersion: '2.6.12', latestBuildCode: 2026113001, packageSize: 12582912, cipherSha256: 'b'.repeat(64), changelog: ['测试热更新'] }
        });
      }
      if (body.subAction === 'upgrade') {
        state.otaUpgraded = true;
        return send(200, { ok: true, message: '升级已启动', current: { version: '2.6.11', buildCode: 2026112906 } });
      }
    }
    if (body.action === 'system_action' && body.subAction === 'reboot_router') {
      state.rebooted = true;
      return send(200, { ok: true, message: '整机重启已下发' });
    }
    if (body.action === 'system_action' && body.subAction === 'restart_wan') {
      state.wanRestarted = true;
      return send(200, { ok: true, message: 'WAN 重拨成功' });
    }
    if (body.action === 'system_action' && body.subAction === 'reboot_modem') {
      state.modemRebooted = true;
      return send(200, { ok: true, message: '基带软重启成功' });
    }
    return send(400, { ok: false, error: 'Unsupported POST' });
  });

  try {
    const rec = createEvalRecorder();
    const api = new LanApi({ host, fetch: mockFetch, evalJS: rec.evalJS });

    // 1. Passwordless auto-detect & login
    const loginRes = await api.login('root', '');
    check('EG 免密自动识别为 air6-eg', loginRes.line.fhLine === 'air6-eg' && loginRes.line.mode === 'air6', JSON.stringify(loginRes.line));
    check('EG 能力标记正确 (ota=true, usb=false, multiCell=false)', loginRes.line.capabilities.ota === true && loginRes.line.capabilities.usb === false && loginRes.line.capabilities.multiCell === false);

    // 2. Sample telemetry + CA + baseband + traffic
    const sample = await api.sample({ fresh: true, global: true, smsBadge: true });
    check('EG 5G-A 2CC 识别与总带宽', sample.mode === '5G-A' && sample.carriers.length === 2 && sample.bandTag === 'N78+N41' && /160MHz/.test(sample.caSummary), `${sample.mode} ${sample.bandTag} ${sample.caSummary}`);
    check('EG 版本与基带解析', sample.swVersion === 'AirOS Pro 2.6.11' && /V109\.P23/.test(sample.air6Baseband), `${sample.swVersion} / ${sample.air6Baseband}`);
    check('EG 实时网速与流量映射', Number(sample.downSpeed) > 10000 && sample.air6Traffic.total_rx === 85_000_000_000 && sample.air6Daily[0].rx === 3_500_000_000);
    check('EG 温度/CPU/内存/在线终端', sample.modemTemp === '54.2°' && sample.cpuUsage === '8.4' && sample.ramUsage === '24.6' && sample.onlineNum === '1');
    check('EG 签约速率与 QCI 解析 (1000/100 Mbps, QCI 8) + 首屏 RSSI', sample.dlAmbrMbps === '1000' && sample.ulAmbrMbps === '100' && sample.qci === '8' && sample.rssi === '-57', JSON.stringify({ dl: sample.dlAmbrMbps, ul: sample.ulAmbrMbps, qci: sample.qci, rssi: sample.rssi }));
    check('EG ICCID/IMSI/LED 状态回填', sample.deviceSN === '89861124001234567890' && sample.imsi === '460110001112223' && sample.ledStatus === '1');

    // 3. Speed delta test (wait 300ms then poll speed)
    await new Promise((r) => setTimeout(r, 300));
    const spd = await api.speed();
    check('EG 实时网速增量计算', Number(spd.down) > 0 && Number(spd.up) > 0, JSON.stringify(spd));

    // 4. Neighbor page & controls read
    await api.action({ action: 'switchPage', page: 'neighbor' });
    const nbData = rec.last('updateData');
    check('EG 邻区扫描回填 3 个小区与 RSSI', nbData.allCells.length === 3 && nbData.rssi === '-58', JSON.stringify(nbData?.allCells?.length));

    await api.action({ action: 'air6ReadControls' });
    const ctrl = rec.last('air6ControlData');
    check('EG 频段/制式/小区读取正确', ctrl.rat === '21' && ctrl.bands.lte_readonly === true && ctrl.bands.support_nr_band.includes('41') && ctrl.bands.support_nr_band.includes('78'));

    // 5. Write controls: RAT, Band lock, Band reset, Cell lock, Cell unlock
    await api.action({ action: 'air6SetRat', rat: '15' });
    check('EG 切换 5G 制式生效', state.ratCode === 15 && rec.last('air6WriteResult').ok === true);

    await api.action({ action: 'air6SetBands', nr: '41/78' });
    check('EG 5G 频段锁定 N41/N78', JSON.stringify(state.nrBandsLocked) === '["N41","N78"]' && rec.last('air6WriteResult').ok === true);

    await api.action({ action: 'air6SetBands', reset: true });
    check('EG 恢复默认频段', state.nrBandsLocked.length >= 6 && rec.last('air6WriteResult').ok === true);

    await api.action({ action: 'air6SetCell', rat: 'nr', arfcn: 504990, pci: 454 });
    check('EG 单小区锁定生效', state.cellLocked === true && state.cellLockArfcn === '504990' && state.cellLockPci === '454');

    await api.action({ action: 'air6UnlockCell' });
    check('EG 解锁小区生效', state.cellLocked === false && rec.last('air6WriteResult').ok === true);

    // 6. Wi-Fi & MLO load/save
    await api.action({ action: 'air6WifiLoad' });
    const wifiData = rec.last('air6WifiData');
    check('EG Wi-Fi 列表含 MLO + 2.4/5/6G', wifiData.ok && wifiData.networks.length === 4 && wifiData.networks[0].section === '__eg_mlo__');
    await api.action({ action: 'air6WifiSave', section: 'b5g', patch: { ssid: 'Air6_EG_New5G', enabled: true } });
    check('EG 修改 5G Wi-Fi SSID 生效', state.wifi5gSsid === 'Air6_EG_New5G' && rec.last('air6WifiResult').ok === true);
    await api.action({ action: 'air6WifiSave', section: '__eg_mlo__', patch: { ssid: 'Air6_EG_MLO_Pro' } });
    check('EG 仅改 MLO SSID 自动带 mloEnabled:true 并同步更新 apmld1', state.mloSsid === 'Air6_EG_MLO_Pro' && state.mloEnabled === true && rec.last('air6WifiResult').ok === true);

    // 7. Clients & WAN
    await api.action({ action: 'air6Clients' });
    check('EG 客户端列表含 Wi-Fi 7 MLO 标签', rec.last('air6ClientsData').rows[0].badge === 'Wi-Fi 7 MLO');
    await api.action({ action: 'wanInfo' });
    check('EG WAN 信息含 IPv4/IPv6 与 CGCONTRDP DNS', rec.last('air6WanData').items[0]['ipv4-address'][0].address === '10.9.7.95' && rec.last('air6WanData').items[0]['dns-server'].includes('202.96.128.86'));

    await api.action({ action: 'toggleLed', switch: '0' });
    check('EG 指示灯开关生效', state.ledEnabled === false);

    await api.action({ action: 'air6NetMaint', op: 'prefer_100m' });
    check('EG 优选 100MHz 5G-A 主载波 (Mode 2) 生效', state.lastOptimizePreset === 'prefer_100m' && state.cellLocked === true && rec.last('air6NetMaintData').ok === true);
    await api.action({ action: 'air6NetMaint', op: 'auto_max_ca' });
    check('EG 全自动多载波驻网解除频点锁定生效', state.lastOptimizePreset === 'auto_max_ca' && state.cellLocked === false && rec.last('air6NetMaintData').ok === true);
    await api.action({ action: 'air6NetMaint', op: 'restart_wan' });
    await api.action({ action: 'air6NetMaint', op: 'reboot_modem' });
    await api.action({ action: 'air6NetMaint', op: 'apn', apn: 'ctnet5g', pdpType: 'IPV4V6' });
    check('EG 网络维护 (重拨 WAN / 软重启基带 / 自定义 APN) 生效', state.wanRestarted && state.modemRebooted && state.apn === 'ctnet5g');

    // 8. SMS full CRUD
    await api.action({ action: 'smsBadgeProbe' });
    check('EG 未读短信角标 = 1', rec.last('smsUpdate').count === 1);
    await api.action({ action: 'smsList' });
    const listEv = rec.last('smsUpdate');
    check('EG 短信列表收发分流正确', listEv.recv_index_list.length === 1 && listEv.send_index_list.length === 1);
    await api.action({ action: 'smsGet', recv: [{ Index: 'r101' }], send: [{ Index: 's102' }] });
    check('EG 短信内容读取正确', rec.last('smsUpdate').recv_msg_list[0].Msg.includes('5G-A'));
    await api.action({ action: 'smsRead', recv: [{ Index: 'r101' }] });
    check('EG 标记已读生效', state.sms[0].read === true && rec.last('air6SmsResult').ok === true);
    await api.action({ action: 'smsSend', receiver: '10086', msg: 'TEST' });
    check('EG 发送短信生效', state.sms.length === 3 && rec.last('air6SmsResult').ok === true);
    await api.action({ action: 'smsDelete', recv: [], send: [{ Index: 's103' }] });
    check('EG 删除短信生效', state.sms.length === 2 && rec.last('air6SmsResult').ok === true);

    // 9. CFUN / IMEI / USB / AT / OTA / Reboot
    await api.action({ action: 'air6AdvancedRead', kind: 'cfun' });
    check('EG CFUN 读取 = 1', rec.last('air6AdvancedData').data.mode === '1');
    await api.action({ action: 'air6AdvancedSave', kind: 'cfun', value: '0' });
    check('EG CFUN 切换飞行模式生效', state.radioOn === false && rec.last('air6AdvancedData').data.mode === '0');
    await api.action({ action: 'air6AdvancedSave', kind: 'cfun', value: '1' });
    check('EG CFUN 恢复全功能生效', state.radioOn === true);

    await api.action({ action: 'air6AdvancedRead', kind: 'usb' });
    check('EG USB 返回 supported=false 隐藏项', rec.last('air6AdvancedData').data.supported === false);

    await api.action({ action: 'air6AdvancedSave', kind: 'imei', value: '864409080202999' });
    check('EG IMEI 写入生效', state.imei === '864409080202999');
    await api.action({ action: 'air6AdvancedSave', kind: 'imei', restore: true });
    check('EG 一键恢复出厂原装 IMEI 生效', state.imei === '864409080202094');

    await api.action({ action: 'sendAtCommand', cmd: 'AT+CGMR' });
    check('EG AT 指令输出数组正确合并', rec.last('atResult').ok === true && rec.last('atResult').output.includes('V109.P23'));

    await api.action({ action: 'air6Ota', kind: 'check' });
    check('EG OTA 检查发现 2.6.12 更新', rec.last('air6OtaData').data.latest_version === '2.6.12' && rec.last('air6OtaData').data.phase === 'ready');
    await api.action({ action: 'air6Ota', kind: 'upgrade' });
    check('EG OTA 一键在线升级调用生效', state.otaUpgraded === true && rec.last('air6OtaData').ok === true);

    await api.action({ action: 'rebootDevice' });
    check('EG 整机重启指令生效', state.rebooted === true && rec.last('air6RebootResult').ok === true);

    // 10. Password-protected EG auth test
    state.passwordConfigured = true;
    const apiPwd = new LanApi({ host, fetch: mockFetch, evalJS: rec.evalJS });
    let rejectedEmpty = false;
    try { await apiPwd.login('root', ''); } catch (e) { rejectedEmpty = e.code === 'AUTH_REJECTED'; }
    check('EG 启用密码后拒绝空密码 (AUTH_REJECTED)', rejectedEmpty);

    let rejectedWrong = false;
    try { await apiPwd.login('root', 'wrong-pwd'); } catch (e) { rejectedWrong = e.code === 'AUTH_REJECTED'; }
    check('EG 启用密码后拒绝错误密码 (AUTH_REJECTED)', rejectedWrong);

    const okPwd = await apiPwd.login('root', state.validPassword);
    check('EG 正确密码登录成功并携带会话令牌', okPwd.result === 0 && (await apiPwd.probe()) === true);

    // 10b. EG session expiry -> transparent reauth() keeps telemetry/probe working
    state.sessionToken = 'c'.repeat(64);
    const afterReauth = await apiPwd.sample({ fresh: true });
    check('EG 会话失效后透明自动重签继续工作', afterReauth.deviceOnline === true && (await apiPwd.probe()) === true);

    // 10c. Stale fhLine="air6" (cmodem) profile automatically recovers to Air6 EG
    const staleApi = new LanApi({ host, fhLine: 'air6', fetch: mockFetch, evalJS: rec.evalJS });
    const staleRes = await staleApi.login('root', state.validPassword);
    check('旧配置缓存 fhLine=air6 自动切换识别为 Air6 EG', staleRes.result === 0 && staleRes.line.fhLine === 'air6-eg');
  } finally {
    server.close();
  }
}

// ============================================================================
// Suite 2: Mock Air6 QWRT (/cgi-bin/air6-modem-api + /ubus)
// ============================================================================
async function runMockQwrtSuite() {
  console.log('\n[2/5] Mock Air6 QWRT (/cgi-bin/air6-modem-api + /ubus) 全功能验收');
  const state = {
    rootPwd: 'qwrtpass',
    validSid: 'deadbeef0123456789abcdef01234567',
    mloEnabled: true,
    mloSsid: 'MTK_MLO',
    usbMode: 'device',
    ap24Ssid: 'QWRT_2.4G',
    uciApplied: false
  };

  const { server, host, mockFetch } = await startServer(({ req, url, body, send }) => {
    if (url.pathname === '/ubus') {
      const [sid, obj, meth, args] = body.params || [];
      if (obj === 'session' && meth === 'login') {
        if (args.username === 'root' && args.password === state.rootPwd) {
          return send(200, { jsonrpc: '2.0', id: 1, result: [0, { ubus_rpc_session: state.validSid }] });
        }
        return send(200, { jsonrpc: '2.0', id: 1, result: [6] });
      }
      if (sid !== state.validSid) return send(200, { jsonrpc: '2.0', id: 1, result: [6] });
      if (obj === 'luci.air6mlo' && meth === 'status') {
        return send(200, {
          jsonrpc: '2.0', id: 1, result: [0, {
            ok: true, enabled: state.mloEnabled, ssid: state.mloSsid, encryption: 'sae', hidden: false, exclusive: true,
            devices: ['radio0', 'radio1'],
            radios: [{ id: 'radio0', band: '2g', htmode: 'EHT40' }, { id: 'radio1', band: '5g', htmode: 'EHT80' }]
          }]
        });
      }
      if (obj === 'luci.air6mlo' && meth === 'configure') {
        state.mloEnabled = true; state.mloSsid = args.ssid;
        return send(200, { jsonrpc: '2.0', id: 1, result: [0, { ok: true }] });
      }
      if (obj === 'luci.air6mlo' && meth === 'disable') {
        state.mloEnabled = false;
        return send(200, { jsonrpc: '2.0', id: 1, result: [0, { ok: true }] });
      }
      if (obj === 'uci' && meth === 'get' && args.config === 'wireless') {
        return send(200, {
          jsonrpc: '2.0', id: 1, result: [0, {
            values: {
              air6_mlo: { '.type': 'wifi-iface', mode: 'ap', mlo: '1', ssid: state.mloSsid, encryption: 'sae', device: ['radio0', 'radio1'], disabled: state.mloEnabled ? '0' : '1' },
              radio0: { '.type': 'wifi-device', band: '2g', htmode: 'EHT40', disabled: '0' },
              default_radio0: { '.type': 'wifi-iface', mode: 'ap', device: 'radio0', ssid: state.ap24Ssid, encryption: 'psk2+ccmp', disabled: '1' }
            }
          }]
        });
      }
      if (obj === 'uci' && meth === 'set') {
        if (args.section === 'default_radio0' && args.values?.ssid) state.ap24Ssid = args.values.ssid;
        return send(200, { jsonrpc: '2.0', id: 1, result: [0, {}] });
      }
      if (obj === 'uci' && meth === 'apply') {
        state.uciApplied = true;
        return send(200, { jsonrpc: '2.0', id: 1, result: [0, {}] });
      }
      if (obj === 'luci.usbmode' && meth === 'status') {
        return send(200, { jsonrpc: '2.0', id: 1, result: [0, { supported: true, mode: state.usbMode, role: state.usbMode }] });
      }
      if (obj === 'luci.usbmode' && meth === 'set_mode') {
        state.usbMode = args.mode;
        return send(200, { jsonrpc: '2.0', id: 1, result: [0, { ok: true }] });
      }
      if (obj === 'luci.air6firmware' && meth === 'status') {
        return send(200, { jsonrpc: '2.0', id: 1, result: [0, { release: "DISTRIB_RELEASE='R26.11.27-Max'\n", reason: 'Custom QWRT build' }] });
      }
      if (obj === 'luci-rpc' && meth === 'getDHCPLeases') {
        return send(200, {
          jsonrpc: '2.0', id: 1, result: [0, {
            dhcp_leases: [{ hostname: 'iPhone', macaddr: '2a:80:2e:51:48:8e', ipaddr: '192.168.1.157' }],
            dhcp6_leases: [{ hostname: 'iPhone', macaddr: '2a:80:2e:51:48:8e', ip6addr: '2409:8d5a::157/128' }]
          }]
        });
      }
      if (obj === 'network.interface' && meth === 'dump') {
        return send(200, {
          jsonrpc: '2.0', id: 1, result: [0, {
            interface: [{ interface: 'wan', up: true, proto: 'ql_datacall', 'ipv4-address': [{ address: '10.1.243.86', mask: 29 }], 'dns-server': ['223.5.5.5'] }]
          }]
        });
      }
      return send(200, { jsonrpc: '2.0', id: 1, result: [0, {}] });
    }

    if (url.pathname !== '/cgi-bin/air6-modem-api') return send(404, { ok: false });
    const authed = String(req.headers['cookie'] || '').includes('sysauth_http=' + state.validSid);
    if (req.method === 'GET') {
      const act = url.searchParams.get('action') || 'telemetry';
      if (act === 'auth_status') return send(200, { ok: true, passwordConfigured: true, authenticated: authed });
      if (!authed) return send(401, { ok: false, authRequired: true });
      if (act === 'telemetry') {
        return send(200, {
          ok: true,
          modem: {
            operator: '中国移动 5G SA', operatorShort: '中国移动', badge: '5G SA', simReady: true, radioOn: true, registered: true,
            ratCode: 21, imei: '864409080202094', rsrp: -70, rsrq: -10.5, sinr: 29.5, band: 'n41', bwMhz: 60, caTotalBwMhz: 60,
            arfcn: 533070, pci: 454, wanIface: 'ccmni2', wanIpv4: '10.1.243.86/29',
            nrBandsHardware: ['N1', 'N3', 'N8', 'N28', 'N41', 'N77', 'N78', 'N79'],
            nrBandsLocked: ['N1', 'N3', 'N8', 'N28', 'N41', 'N78', 'N79'],
            lteBandsSupported: ['B1', 'B3', 'B8', 'B28', 'B41'],
            carriers: [{ role: 'PCC', band: 'n41', pci: 454, arfcn: 533070, bwMhz: 60, rsrp: -70, sinr: 27 }]
          },
          system: { distro: 'QWRT R26.11.27 (MediaTek T830 / OpenWrt 23.05.5)', kernel: 'Linux 6.18.65', uptimeStr: '14小时', cpuPct: 3.1, ramPct: 16.7, unreadSms: 0, temps: { socC: 60.9 } },
          traffic: { dlMbps: 12.5, ulMbps: 3.2, totalRxBytes: 126_000_000_000, totalTxBytes: 103_000_000_000, todayRxBytes: 12_000_000_000, todayTxBytes: 1_200_000_000, interfaces: { wan: { rxBytes: 16_000_000_000, txBytes: 4_500_000_000 } } },
          clients: [{ name: 'iPhone', ip: '192.168.1.157', mac: '2A:80:2E:51:48:8E', isWireless: true, badge: 'Wi-Fi 7', rssi: '-30 dBm', phyTxMbps: 1201 }],
          clientCounts: { total: 1, wireless: 1, wired: 0 }
        });
      }
      if (act === 'ota_status') return send(500, { ok: false, error: '热更新服务未就绪' });
      if (act === 'sms_list') return send(200, { ok: true, messages: [] });
      return send(200, { ok: true });
    }
    if (body.action === 'auth_login') {
      if (body.password === state.rootPwd) {
        return send(200, { ok: true, authenticated: true, passwordConfigured: true, sessionToken: state.sessionToken || 'd'.repeat(64), ubusSid: state.validSid });
      }
      return send(401, { ok: false, authRequired: true, error: '管理员密码错误' });
    }
    if (!authed) return send(401, { ok: false, authRequired: true });
    if (body.action === 'run_at') {
      return send(200, { ok: true, output: '+CGMR: MOLY.NR16.R2.MD800.MP.V86.P56\nOK', lines: ['+CGMR: MOLY.NR16.R2.MD800.MP.V86.P56', 'OK'] });
    }
    if (body.action === 'optimize_cellular') {
      state.lastOptimizePreset = body.preset;
      return send(200, { ok: true, message: body.preset === 'prefer_100m' ? '百兆主载波优选成功（Mode 2）' : '全自动多载波驻网已启用' });
    }
    return send(200, { ok: true });
  }, '192.168.99.1');

  try {
    const rec = createEvalRecorder();
    const api = new LanApi({ host, fetch: mockFetch, evalJS: rec.evalJS });

    let blocked = false;
    try { await api.login('root', 'bad'); } catch (e) { blocked = e.code === 'AUTH_REJECTED'; }
    check('QWRT 密码错误拒绝登录', blocked);

    const loginRes = await api.login('root', state.rootPwd);
    check('QWRT 识别为 air6-qwrt 并拿到 ubus 会话', loginRes.line.fhLine === 'air6-qwrt' && loginRes.line.capabilities.usb === true && loginRes.line.capabilities.ota === false);

    const sample = await api.sample({ fresh: true, global: true });
    check('QWRT 遥测与基带 V86.P56 正常', sample.mode === '5G SA' && sample.bandTag === 'N41' && /V86\.P56/.test(sample.air6Baseband));

    await api.action({ action: 'air6WifiLoad' });
    const w = rec.last('air6WifiData');
    check('QWRT Wi-Fi 列表优先展示 Air6 MLO + 普通 AP', w.ok && w.networks[0].section === 'air6_mlo' && w.networks[0].ssid === 'MTK_MLO' && w.networks[1].section === 'default_radio0');

    await api.action({ action: 'air6WifiSave', section: 'air6_mlo', patch: { ssid: 'MTK_MLO_PRO', enabled: true } });
    check('QWRT 通过 luci.air6mlo.configure 修改 MLO SSID', state.mloSsid === 'MTK_MLO_PRO' && rec.last('air6WifiResult').ok === true);

    await api.action({ action: 'air6WifiSave', section: 'air6_mlo', patch: { enabled: false } });
    check('QWRT 通过 luci.air6mlo.disable 关闭 MLO', state.mloEnabled === false);

    await api.action({ action: 'air6WifiSave', section: 'default_radio0', patch: { ssid: 'QWRT_24_NEW', enabled: true } });
    check('QWRT 普通 AP 通过 uci.set + uci.apply 生效', state.ap24Ssid === 'QWRT_24_NEW' && state.uciApplied === true);

    await api.action({ action: 'air6AdvancedRead', kind: 'usb' });
    check('QWRT USB 模式通过 luci.usbmode 读取为 ep', rec.last('air6AdvancedData').data.current_mode === 'ep');
    await api.action({ action: 'air6AdvancedSave', kind: 'usb', value: 'rc' });
    check('QWRT USB 切换为 RC (host) 模式生效', state.usbMode === 'host' && rec.last('air6AdvancedData').data.current_mode === 'rc');

    await api.action({ action: 'air6Clients' });
    const clients = rec.last('air6ClientsData').rows;
    check('QWRT 客户端合并 DHCPv6 地址', clients[0].ipv4.includes('192.168.1.157') && clients[0].ipv6.includes('2409:8d5a::157'));

    await api.action({ action: 'air6NetMaint', op: 'prefer_100m' });
    check('QWRT 优选 100MHz 5G-A 主载波生效', state.lastOptimizePreset === 'prefer_100m' && rec.last('air6NetMaintData').ok === true);
    await api.action({ action: 'air6NetMaint', op: 'auto_max_ca' });
    check('QWRT 全自动驻网生效', state.lastOptimizePreset === 'auto_max_ca' && rec.last('air6NetMaintData').ok === true);

    await api.action({ action: 'wanInfo' });
    check('QWRT WAN 信息走 ubus 含 DNS', rec.last('air6WanData').items[0]['dns-server'][0] === '223.5.5.5');

    await api.action({ action: 'air6Ota', kind: 'status' });
    check('QWRT OTA 优雅降级不报 500 错', rec.last('air6OtaData').ok === true && rec.last('air6OtaData').data.supported === false && /R26\.11\.27/.test(rec.last('air6OtaData').data.current_version));

    await api.action({ action: 'sendAtCommand', cmd: 'AT+CGMR' });
    check('QWRT AT 字符串输出解析正常', rec.last('atResult').ok === true && rec.last('atResult').output.includes('V86.P56'));

    // Simulate 300s rpcd ubus session expiration -> transparent reauth() must renew seamlessly!
    state.validSid = 'cafebabe9876543210fedcba98765432';
    await api.action({ action: 'air6WifiLoad' });
    const wAfter = rec.last('air6WifiData');
    const sAfter = await api.sample({ fresh: true });
    check('QWRT 300s ubus 会话过期后自动无感续签，Wi-Fi/遥测不中断', wAfter?.ok === true && sAfter.deviceOnline === true && (await api.probe()) === true);

    // Accidental "admin" username with valid root password on custom gateway 192.168.99.1
    const apiAdmin = new LanApi({ host, fetch: mockFetch, evalJS: rec.evalJS });
    const adminLogin = await apiAdmin.login('admin', state.rootPwd);
    check('QWRT 自定义网关 192.168.99.1 + 误填 admin 账号自动回退 root 登录成功', adminLogin.result === 0 && adminLogin.line.fhLine === 'air6-qwrt');
  } finally {
    server.close();
  }
}

// ============================================================================
// Suite 3: Upstream cmodem regression check
// ============================================================================
async function runCmodemRegressionSuite() {
  console.log('\n[3/5] 原版 cmodem Air6 兼容回归检查');
  const { server, host, mockFetch } = await startServer(({ url, send }) => {
    if (url.pathname === '/luci-static/resources/view/modem/cmodem-home.js') {
      return send(200, 'get_device_info admin/modem/cmodem/api get_bandinfo');
    }
    if (url.pathname === '/cgi-bin/luci/') return send(302, '', { 'Set-Cookie': 'sysauth=123456' });
    if (url.pathname === '/cgi-bin/luci/admin/modem/cmodem/api' && url.searchParams.get('method') === 'get_device_info') {
      return send(200, { code: 200, device_info: { modem_model: 'RG620T', imei: '123456789012345' } });
    }
    return send(404, 'Not found');
  });
  try {
    const api = new LanApi({ host, fetch: mockFetch });
    const detectedEgQwrt = await Air6EgQwrt.detect({ host, fetch: mockFetch });
    check('非 EG/QWRT 设备不误命中 Air6EgQwrt', detectedEgQwrt === null);
    const loginRes = await api.login('root', 'password');
    check('原版 cmodem Air6 路由仍正常登录', loginRes.line.mode === 'air6' && /OpenWrt \/ LuCI/.test(loginRes.line.label));
  } finally {
    server.close();
  }
}

// ============================================================================
// Suite 4: iOS Swift & Android Kotlin Native Shell Contract Checks
// ============================================================================
function runNativeShellContractSuite() {
  console.log('\n[4/5] iOS (Swift) & Android (Kotlin) 原生壳契约校验');
  const bridgeSwift = fs.readFileSync(path.join(root, 'FHCpeBoard/Web/BridgeHost.swift'), 'utf8');
  const webHostSwift = fs.readFileSync(path.join(root, 'FHCpeBoard/App/WebHostViewController.swift'), 'utf8');
  const httpSwift = fs.readFileSync(path.join(root, 'FHCpeBoard/Core/HttpEngine.swift'), 'utf8');

  check('iOS BridgeHost.swift 修复 __onPageMessage 字符串传递', bridgeSwift.includes('callRuntime("window.__onPageMessage", args: [json])'));
  check('iOS WebHostViewController.swift 实现 WKUIDelegate (confirm/alert)', webHostSwift.includes('WKUIDelegate') && webHostSwift.includes('runJavaScriptConfirmPanelWithMessage'));
  check('iOS WebHostViewController.swift 修复 jsLiteral(String) 版本注入', webHostSwift.includes('if let text = object as? String'));
  check('iOS WebHostViewController.swift 接入前后台 __lanActive', webHostSwift.includes('didBecomeActiveNotification') && webHostSwift.includes('__lanActive'));
  check('iOS HttpEngine.swift 保留显式 Cookie 请求头并区分 CONNECT_FAILED', httpSwift.includes('httpShouldHandleCookies = false') && httpSwift.includes('CONNECT_FAILED'));
  const plistIos = fs.readFileSync(path.join(root, 'FHCpeBoard/Info.plist'), 'utf8');
  const sceneSwift = fs.readFileSync(path.join(root, 'FHCpeBoard/App/SceneDelegate.swift'), 'utf8');
  check('iOS 已接入 UIScene 生命周期 (防 iOS 27 SDK 闪退)', plistIos.includes('UIApplicationSceneManifest') && sceneSwift.includes('UIWindowSceneDelegate'));
  check('iOS 已配置 AppIcon 资源目录 (1024px)', fs.existsSync(path.join(root, 'FHCpeBoard/Assets.xcassets/AppIcon.appiconset/icon-1024.png')));
  const schemeSwift = fs.readFileSync(path.join(root, 'FHCpeBoard/Web/AssetSchemeHandler.swift'), 'utf8');
  check('iOS AssetSchemeHandler 使用 HTTPURLResponse + 纯 mimeType (防 WKWebView 纯文本解析)', schemeSwift.includes('HTTPURLResponse(') && !schemeSwift.includes('return "text/html; charset=utf-8"'));

  const bridgeKt = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/fhcpeboard/android/BridgeHost.kt'), 'utf8');
  const mainKt = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/fhcpeboard/android/MainActivity.kt'), 'utf8');
  const httpKt = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/fhcpeboard/android/HttpEngine.kt'), 'utf8');
  const gradleApp = fs.readFileSync(path.join(root, 'android/app/build.gradle.kts'), 'utf8');
  const manifest = fs.readFileSync(path.join(root, 'android/app/src/main/AndroidManifest.xml'), 'utf8');

  const coreMethods = ['fetch', 'evalJS', 'loadHTML', 'assetRead', 'kcGet', 'kcSet', 'kcRemove', 'fileRead', 'fileRemove', 'clearCaches', 'clearHttpSession', 'nativePing', 'log', 'decodeSmsPdu'];
  const boardMethods = ['uiFlavor', 'postMessage', 'wifiCacheGet', 'wifiCacheSet'];
  check('Android BridgeHost.kt 完整实现 14 个 AndroidCore 方法', coreMethods.every((m) => bridgeKt.includes(`fun ${m}(`)));
  check('Android BridgeHost.kt 完整实现 4 个 AndroidBoard 方法', boardMethods.every((m) => bridgeKt.includes(`fun ${m}(`)));
  check('Android MainActivity.kt 支持双 WebView、返回键、confirm 弹窗、壁纸选择', mainKt.includes('WebViewAssetLoader') && mainKt.includes('lanHandleBack') && mainKt.includes('onJsConfirm') && mainKt.includes('onShowFileChooser'));
  check('Android HttpEngine.kt 支持显式 Cookie 与 CONNECT_FAILED', httpKt.includes('hasExplicitCookie') && httpKt.includes('CONNECT_FAILED'));
  check('Android Gradle 共享 FHCpeBoard/assets 单一源码树', gradleApp.includes('../../FHCpeBoard/assets'));
  check('Android Manifest 允许局域网 HTTP 明文访问', manifest.includes('network_security_config') && manifest.includes('usesCleartextTraffic="true"'));
}

// ============================================================================
// Suite 5: LIVE Real QWRT Router Hardware Verification (http://192.168.1.1)
// ============================================================================
async function runLiveQwrtSuite() {
  if (OFFLINE) {
    console.log('\n[5/5] 已启用 --offline，跳过实机 QWRT 192.168.1.1 联调');
    return;
  }
  console.log('\n[5/5] 实机 Air6 QWRT (http://192.168.1.1) 只读真机联调验收');
  const host = 'http://192.168.1.1';
  const rec = createEvalRecorder();
  const api = new LanApi({ host, fetch: nodeFetch, evalJS: rec.evalJS });

  const loginRes = await api.login('root', '');
  check('实机 QWRT 免密自动识别并登录成功', loginRes.line.fhLine === 'air6-qwrt' && loginRes.result === 0, JSON.stringify(loginRes.line));

  const sample = await api.sample({ fresh: true, global: true, smsBadge: true });
  check('实机 QWRT 信号/载波/运营商读取正常', sample.deviceOnline && sample.operator !== '--' && sample.carriers.length >= 1 && sample.rsrp !== '--', `${sample.operator} ${sample.mode} ${sample.bandTag} RSRP=${sample.rsrp} SINR=${sample.sinr}`);
  check('实机 QWRT 签约下行/上行/QCI 与首屏 RSSI 正常显示', /^\d+(\.\d+)?$/.test(sample.dlAmbrMbps) && /^\d+(\.\d+)?$/.test(sample.ulAmbrMbps) && /^\d+$/.test(sample.qci) && sample.rssi !== '--', `DL=${sample.dlAmbrMbps}M UL=${sample.ulAmbrMbps}M QCI=${sample.qci} RSSI=${sample.rssi}`);
  check('实机 QWRT IMSI/ICCID/MAC/LED 状态正常读取', sample.imsi !== '--' && sample.deviceSN !== '--' && sample.deviceMac !== '--' && ['0', '1'].includes(sample.ledStatus), `imsi=${sample.imsi} iccid=${sample.deviceSN} mac=${sample.deviceMac} led=${sample.ledStatus}`);
  check('实机 QWRT 系统信息/内核 6.18/基带 V86.P56', /6\.18/.test(sample.air6Kernel) && /V86\.P56/.test(sample.air6Baseband) && sample.modemTemp.endsWith('°'), `${sample.swVersion} | ${sample.air6Kernel} | ${sample.air6Baseband} | ${sample.modemTemp}`);

  await new Promise((r) => setTimeout(r, 350));
  const spd = await api.speed();
  check('实机 QWRT 实时速率接口正常返回', spd && spd.down !== null && spd.up !== null, JSON.stringify(spd));

  await api.action({ action: 'switchPage', page: 'neighbor' });
  const nb = rec.last('updateData');
  check('实机 QWRT 邻区扫描读取成功', Array.isArray(nb?.allCells) && nb.allCells.length >= 1, `cells=${nb?.allCells?.length}`);

  await api.action({ action: 'air6ReadControls' });
  const ctrl = rec.last('air6ControlData');
  check('实机 QWRT 频段/制式/小区读取成功', !!ctrl?.bands?.support_nr_band && !!ctrl?.rat, `rat=${ctrl?.rat} nr=${ctrl?.bands?.current_nr_band}`);

  await api.action({ action: 'air6WifiLoad' });
  const wifi = rec.last('air6WifiData');
  check('实机 QWRT Wi-Fi 列表正确读取 Air6 MLO (MTK_MLO)', wifi?.ok === true && wifi.networks.some((n) => n.section === 'air6_mlo' && n.enabled === true), JSON.stringify(wifi?.networks?.map((n) => `${n.section}:${n.ssid}:${n.enabled}`)));

  await api.action({ action: 'air6Clients' });
  const clients = rec.last('air6ClientsData');
  check('实机 QWRT 在线终端读取成功', clients?.ok === true && clients.rows.length >= 1, `clients=${clients?.rows?.length}`);

  await api.action({ action: 'wanInfo' });
  const wan = rec.last('air6WanData');
  check('实机 QWRT WAN 信息读取成功', wan?.ok === true && wan.items.length >= 1, `ifaces=${wan?.items?.map((i) => i.interface).join(',')}`);

  await api.action({ action: 'air6AdvancedRead', kind: 'cfun' });
  check('实机 QWRT CFUN 状态 = 1', rec.last('air6AdvancedData')?.data?.mode === '1');

  await api.action({ action: 'air6AdvancedRead', kind: 'usb' });
  const usb = rec.last('air6AdvancedData')?.data;
  check('实机 QWRT USB 模式通过 luci.usbmode 读取成功', usb?.supported === true && ['rc', 'ep'].includes(usb.current_mode), JSON.stringify(usb));

  await api.action({ action: 'air6AdvancedRead', kind: 'imei' });
  check('实机 QWRT IMEI 15位读取成功', /^\d{15}$/.test(rec.last('air6AdvancedData')?.data?.imei || ''));

  await api.action({ action: 'sendAtCommand', cmd: 'AT+CGMR' });
  check('实机 QWRT AT 终端实测成功', rec.last('atResult')?.ok === true && /V86\.P56/.test(rec.last('atResult')?.output || ''));

  await api.action({ action: 'smsList' });
  check('实机 QWRT 短信列表接口正常', rec.last('smsUpdate')?.type === 'list' && !rec.last('smsUpdate')?.error);

  await api.action({ action: 'air6Ota', kind: 'status' });
  check('实机 QWRT OTA 优雅展示版本无报错', rec.last('air6OtaData')?.ok === true && rec.last('air6OtaData')?.data?.supported === false);

  await api.action({ action: 'air6NetMaint', op: 'read' });
  const nm = rec.last('air6NetMaintData')?.data;
  check('实机 QWRT 网络维护与 Wi-Fi 功率档位读取成功', !!nm && nm.supportsWifiPower === true && [1, 2, 3].includes(nm.wifiPowerLevel), JSON.stringify(nm));
}

(async () => {
  try {
    await runMockEgSuite();
    await runMockQwrtSuite();
    await runCmodemRegressionSuite();
    runNativeShellContractSuite();
    await runLiveQwrtSuite();
  } catch (e) {
    failed++;
    console.error('UNCAUGHT ERROR:', e);
  }
  console.log(`\n========================================`);
  console.log(`验收结果: ${passed} 项通过, ${failed} 项失败`);
  console.log(`========================================\n`);
  process.exit(failed === 0 ? 0 : 1);
})();
